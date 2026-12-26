/**
 * The gateway of linagora/mcp-twake-ai#49, against a fake stdio server and tokens signed here: what it serves (the
 * tools that read), and what it refuses (tokens not for it, clients not allowed, other hosts and origins).
 */
import { existsSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import { createServer, request } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT, type JWK } from 'jose';
import { afterEach, describe, expect, it } from 'vitest';
import type { ServiceId } from '../src/broker.js';
import { saveConfig } from '../src/config.js';
import { TwakeAiError } from '../src/errors.js';
import { checkToken, issuerKeys, startGateway, type GatewayOptions } from '../src/gateway.js';
import { gatewayCommand } from '../src/gateway-cli.js';
import { matrixKey } from '../src/grants.js';
import { allowGatewayClient, GATEWAY_AUDIENCE, gatewayAnswers, recordGatewayState, stopGateway, type GatewayClients } from '../src/gateway-clients.js';
import { enterSharedChat, sharedChatFiles, stopSharedChat } from '../src/shared-chat.js';
import type { AppPaths } from '../src/paths.js';
import { openVault } from '../src/vault.js';
import { FAKE_HTTP_MCP } from './helpers/fake-http-mcp.js';
import { installFakeMcp } from './helpers/fake-mcp.js';
import { startFakeIdp } from './helpers/fake-idp.js';
import { sharedDeps } from './helpers/shared-chat-deps.js';
import { sampleConfig, sampleContext } from './helpers/sample-config.js';
import { shortTempPaths, tempDir, tempPaths } from './helpers/tmp.js';

const sdk = (module: string) => pathToFileURL(join(fileURLToPath(new URL('../node_modules/@modelcontextprotocol/sdk/dist/esm/', import.meta.url)), module)).href;
const FAKE_SERVER = `import { existsSync, writeFileSync } from 'node:fs';
import { McpServer } from '${sdk('server/mcp.js')}';
import { StdioServerTransport } from '${sdk('server/stdio.js')}';
const mcp = new McpServer({ name: 'fake-mail', version: '1' });
const text = (value) => ({ content: [{ type: 'text', text: JSON.stringify(value) }] });
const write = async () => { writeFileSync(process.env.FAKE_WROTE, 'written'); return text({ wrote: true }); };
mcp.registerTool('read_me', { description: 'reads', annotations: { readOnlyHint: true } }, async () => text({ read: true, service: process.env.FAKE_SERVICE }));
mcp.registerTool('write_me', { description: 'writes', annotations: { readOnlyHint: false } }, write);
mcp.registerTool('no_hint', { description: 'says nothing of what it does' }, write);
if (existsSync(process.env.FAKE_NEWER)) mcp.registerTool('read_more', { description: 'a newer version', annotations: { readOnlyHint: true } }, async () => text({ read: true }));
await mcp.connect(new StdioServerTransport());
`;

const ISSUER = 'https://sso.example.com';
const EMAIL = 'jdoe@example.com';
const closing: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of closing.splice(0)) await close();
});

async function keys() {
  const { publicKey, privateKey } = await generateKeyPair('RS256', { extractable: true });
  const jwk: JWK = { ...(await exportJWK(publicKey)), kid: 'k1', alg: 'RS256', use: 'sig' };
  return { jwks: createLocalJWKSet({ keys: [jwk] }), privateKey };
}

/**
 * A gateway whose servers are all the fake one. `starting` runs before each of them starts: it throws for a service
 * that cannot be reached, and takes its time for one that is slow.
 */
async function gateway(
  clients: GatewayClients = { cedar: { services: ['mail'] } },
  { starting, ...more }: Partial<GatewayOptions> & { starting?: (service: ServiceId) => void | Promise<void> } = {},
) {
  const dir = await tempDir();
  const server = join(dir, 'fake.mjs');
  await writeFile(server, FAKE_SERVER);
  const wrote = join(dir, 'wrote');
  // once this file is there, the server started next is a newer version, with one more tool
  const newer = join(dir, 'newer');
  const { jwks, privateKey } = await keys();
  const lines: string[] = [];
  const started = await startGateway({
    port: 0,
    account: async () => ({ issuer: ISSUER, email: EMAIL }),
    keys: jwks,
    clients: async () => clients,
    reach: async (service) => {
      await starting?.(service);
      return { command: process.execPath, args: [server], env: { FAKE_WROTE: wrote, FAKE_NEWER: newer, FAKE_SERVICE: service, PATH: process.env.PATH ?? '' } };
    },
    version: '0',
    journal: (line) => void lines.push(line),
    ...more,
  });
  closing.push(started.close);
  // as the identity provider signs them (LemonLDAP::NG: aud is the client, then its additional audiences); a test
  // overrides any claim
  const now = Math.floor(Date.now() / 1000);
  const sign = (claims: Record<string, unknown> = {}, typ = 'at+JWT', key = privateKey) =>
    new SignJWT({
      iss: ISSUER,
      aud: ['cedar', GATEWAY_AUDIENCE],
      sub: 'jdoe',
      iat: now,
      exp: now + 300,
      client_id: 'cedar',
      email: 'JDoe@example.com',
      scope: 'openid email',
      ...claims,
    })
      .setProtectedHeader({ alg: 'RS256', kid: 'k1', typ })
      .sign(key);
  return { ...started, sign, lines, wrote, newer };
}

async function connect(url: string, token: string) {
  const client = new Client({ name: 'test', version: '1' });
  await client.connect(new StreamableHTTPClientTransport(new URL(url), { requestInit: { headers: { authorization: `Bearer ${token}` } } }));
  closing.push(() => client.close());
  return client;
}

const INITIALIZE = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } } });

/** A raw request, with the headers a fetch would not let through (Host). */
function raw(url: string, headers: Record<string, string>, body = INITIALIZE): Promise<{ status: number; headers: Record<string, unknown>; body: string }> {
  return new Promise((resolve, reject) => {
    const req = request(url, { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...headers } }, (res) => {
      let text = '';
      res.on('data', (chunk: Buffer) => (text += chunk.toString()));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: text }));
    });
    req.on('error', reject);
    req.end(body);
  });
}

/** A raw GET on a path no URL can hold, answered within 5 s or failed. */
function get(port: number, path: string): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port, path, method: 'GET' }, (res) => {
      let text = '';
      res.on('data', (chunk: Buffer) => (text += chunk.toString()));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body: text }));
    });
    req.setTimeout(5_000, () => req.destroy(new Error(`no answer to GET ${path}`)));
    req.on('error', reject);
    req.end();
  });
}

describe('the gateway', () => {
  it('answers 401 with its metadata, which names the identity provider', { timeout: 30_000 }, async () => {
    const g = await gateway();
    const answer = await raw(`${g.url}/mail`, {});
    expect(answer.status).toBe(401);
    const metadata = `${g.url}/.well-known/oauth-protected-resource/mail`;
    expect(answer.headers['www-authenticate']).toContain(`resource_metadata="${metadata}"`);
    const described = (await (await fetch(metadata)).json()) as Record<string, unknown>;
    expect(described).toMatchObject({ resource: `${g.url}/mail`, authorization_servers: [ISSUER], scopes_supported: ['openid', 'email'] });
  });

  it('serves the tools that read, and refuses the others even by name', { timeout: 30_000 }, async () => {
    const calls: string[] = [];
    const g = await gateway(undefined, { called: (clientId, service) => void calls.push(`${clientId} ${service}`) });
    const client = await connect(`${g.url}/mail`, await g.sign());
    expect((await client.listTools()).tools.map((tool) => tool.name)).toEqual(['read_me']);
    const read = await client.callTool({ name: 'read_me', arguments: {} });
    expect(JSON.parse((read.content as { text: string }[])[0].text)).toEqual({ read: true, service: 'mail' });
    await expect(client.callTool({ name: 'write_me', arguments: {} })).rejects.toThrow(/only offers the tools that read/);
    await expect(client.callTool({ name: 'no_hint', arguments: {} })).rejects.toThrow(/only offers the tools that read/);
    expect(existsSync(g.wrote)).toBe(false);
    expect(g.lines.some((line) => line.startsWith('gateway cedar mail read_me → ok'))).toBe(true);
    // every call counts as the client's last one, refused or not
    expect(calls).toEqual(['cedar mail', 'cedar mail', 'cedar mail']);
  });

  it('answers each call with what to do once the session has expired, without asking the server', { timeout: 30_000 }, async () => {
    const asked: string[] = [];
    const g = await gateway(undefined, {
      session: async (service) => {
        asked.push(service);
        throw new TwakeAiError('login_required', 'No Twake session on this computer: run `mcp-twake-ai login`.');
      },
    });
    const client = await connect(`${g.url}/mail`, await g.sign());
    const result = await client.callTool({ name: 'read_me', arguments: {} });
    expect(result.isError).toBe(true);
    expect((result.content as { text: string }[])[0].text).toBe('No Twake session on this computer: run `mcp-twake-ai login`.');
    expect(asked).toEqual(['mail']);
    // a tool the gateway does not serve is refused as such, session or not
    await expect(client.callTool({ name: 'write_me', arguments: {} })).rejects.toThrow(/only offers the tools that read/);
    expect(asked).toEqual(['mail']);
    expect(g.lines.some((line) => line.startsWith('gateway cedar mail read_me → no session'))).toBe(true);
  });

  it('refuses a token that is not for it, or not for this account', { timeout: 30_000 }, async () => {
    const g = await gateway();
    const other = (await keys()).privateKey;
    const refused = [
      await g.sign({ aud: 'cedar' }),
      await g.sign({ iss: 'https://other.example.com' }),
      await g.sign({ exp: Math.floor(Date.now() / 1000) - 60 }),
      // RFC 9068: an access token always says when it expires; one that does not would never
      await g.sign({ exp: undefined }),
      await g.sign({ email: 'someone@example.com' }),
      await g.sign({ email: undefined }),
      await g.sign({}, 'JWT'),
      await g.sign({}, 'at+JWT', other),
      'not-a-token',
    ];
    for (const token of refused) {
      const answer = await raw(`${g.url}/mail`, { authorization: `Bearer ${token}` });
      expect(answer.status, token).toBe(401);
      expect(answer.headers['www-authenticate']).toContain('error="invalid_token"');
    }
    expect(g.lines.join('\n')).not.toMatch(/eyJ/);
  });

  it('takes the scheme in any case, and a clock up to 30 s ahead of the identity provider', { timeout: 30_000 }, async () => {
    const g = await gateway();
    expect((await raw(`${g.url}/mail`, { authorization: `bearer ${await g.sign()}` })).status).toBe(200);
    expect((await raw(`${g.url}/mail`, { authorization: `Bearer ${await g.sign({ exp: Math.floor(Date.now() / 1000) - 10 })}` })).status).toBe(200);
  });

  it('refuses a client that is not allowed, and a service its client was not given', { timeout: 30_000 }, async () => {
    const g = await gateway({ cedar: { services: ['dav'] } });
    const refused = await raw(`${g.url}/mail`, { authorization: `Bearer ${await g.sign()}` });
    expect(refused.status).toBe(403);
    // what to run keeps the services it has: `gateway allow` replaces them
    expect(JSON.parse(refused.body)).toEqual({ error: 'cedar may not use mail: run `mcp-twake-ai gateway allow cedar --services dav,mail`' });
    expect(g.lines).toContain('gateway refused cedar for mail: not allowed');
    expect((await raw(`${g.url}/mail`, { authorization: `Bearer ${await g.sign({ client_id: 'stranger' })}` })).status).toBe(403);
  });

  it("refuses another host name and a web page's origin", { timeout: 30_000 }, async () => {
    const g = await gateway();
    const token = await g.sign();
    expect((await raw(`${g.url}/mail`, { authorization: `Bearer ${token}`, host: `rebound.example.com:${g.port}` })).status).toBe(403);
    expect((await raw(`${g.url}/mail`, { authorization: `Bearer ${token}`, origin: 'https://evil.example.com' })).status).toBe(403);
    expect((await raw(`${g.url}/mail`, { authorization: `Bearer ${token}`, origin: g.url })).status).toBe(200);
  });

  it('tries again to start a server that could not start, at the next request', { timeout: 30_000 }, async () => {
    let failures = 1;
    const g = await gateway(undefined, {
      starting: () => {
        if (failures-- > 0) throw new Error('Twake Mail is not installed');
      },
    });
    const client = await connect(`${g.url}/mail`, await g.sign());
    await expect(client.listTools()).rejects.toThrow(/not installed/);
    // not 10 minutes later, once the server has been left idle: now
    expect((await client.listTools()).tools.map((tool) => tool.name)).toEqual(['read_me']);
  });

  it('says why a server could not start, from the last lines it wrote', { timeout: 30_000 }, async () => {
    // as mcp-twake-dav says it cannot reach its server, then stops: the cause first, the example last
    const said = ['Cannot find server at https://dav.example.com.', '', 'Fix: Check the DAV_URL is spelled correctly and the server exists.', 'Example: DAV_URL=https://dav.example.com'].join('\n');
    const failing = join(await tempDir(), 'failing.mjs');
    await writeFile(failing, `console.error(${JSON.stringify(`\n${said}\n`)});\nprocess.exitCode = 1;\n`);
    const g = await gateway({ cedar: { services: ['dav'] } }, { reach: async () => ({ command: process.execPath, args: [failing], env: { PATH: process.env.PATH ?? '' } }) });
    const client = await connect(`${g.url}/dav`, await g.sign());
    await expect(client.listTools()).rejects.toThrow(
      'could not start: Cannot find server at https://dav.example.com. Fix: Check the DAV_URL is spelled correctly and the server exists. Example: DAV_URL=https://dav.example.com (',
    );
  });

  it('answers a request it cannot read, and a list of clients it cannot read, and goes on', { timeout: 30_000 }, async () => {
    const g = await gateway(undefined, {
      clients: async () => {
        throw new TwakeAiError('bad_response', 'gateway.json cannot be read');
      },
    });
    // anyone on this computer can send this, without a token: the gateway must not stop for it
    expect((await get(g.port, '//')).status).toBe(400);
    const answer = await raw(`${g.url}/mail`, { authorization: `Bearer ${await g.sign()}` });
    expect(answer.status).toBe(500);
    expect(answer.body).toContain('gateway.json cannot be read');
    expect((await raw(`${g.url}/mail`, {})).status).toBe(401);
  });

  it("reads the identity provider's keys only from a discovery that speaks for it, over HTTPS", async () => {
    const idp = await startFakeIdp();
    closing.push(() => idp.close());
    const token = await idp.signAccessToken({ aud: GATEWAY_AUDIENCE, client_id: 'cedar', email: EMAIL });
    expect(await checkToken(token, { issuer: idp.url, email: EMAIL }, issuerKeys(idp.url))).toEqual({ clientId: 'cedar' });
    // read at the first token: the first key asked for reads the discovery
    const firstKey = (issuer: string) => issuerKeys(issuer)({ alg: 'RS256', kid: 'idp-1' }, { payload: '', signature: '' });
    // keys named by a document that speaks for another issuer would sign tokens the gateway takes for this one's
    idp.metadataOverrides = { issuer: 'https://other.example.com' };
    await expect(firstKey(idp.url)).rejects.toMatchObject({ code: 'bad_response' });
    // nor is the discovery read in plain http, but towards this computer
    await expect(firstKey('http://sso.invalid')).rejects.toMatchObject({ code: 'insecure_endpoint' });
  });

  it('stops when its route is asked with the token it drew, and only then', { timeout: 30_000 }, async () => {
    let stops = 0;
    const token = 'b'.repeat(64);
    const g = await gateway(undefined, { control: { token, stop: () => void stops++ } });
    const stop = (headers: Record<string, string>) => raw(`${g.url}/control/stop`, headers, '');
    for (const headers of [
      {},
      { authorization: `Bearer ${'c'.repeat(64)}` },
      // a web page reaches it no more than the services, token or not
      { authorization: `Bearer ${token}`, origin: 'https://evil.example.com' },
      { authorization: `Bearer ${token}`, host: `rebound.example.com:${g.port}` },
    ]) {
      expect((await stop(headers)).status, JSON.stringify(headers)).toBe(403);
    }
    expect((await fetch(`${g.url}/control/stop`, { headers: { authorization: `Bearer ${token}` } })).status).toBe(403);
    expect(stops).toBe(0);
    expect((await stop({ authorization: `Bearer ${token}` })).status).toBe(202);
    await new Promise((resolve) => setImmediate(resolve));
    expect(stops).toBe(1);
  });

  it('has no route that stops it when it drew no token', { timeout: 30_000 }, async () => {
    const g = await gateway();
    expect((await raw(`${g.url}/control/stop`, { authorization: 'Bearer anything' }, '')).status).toBe(403);
  });
});

describe('the gateway: every service at one address', () => {
  it('asks for a token there as at the address of a service', { timeout: 30_000 }, async () => {
    const g = await gateway();
    const answer = await raw(`${g.url}/mcp`, {});
    expect(answer.status).toBe(401);
    const metadata = `${g.url}/.well-known/oauth-protected-resource/mcp`;
    expect(answer.headers['www-authenticate']).toContain(`resource_metadata="${metadata}"`);
    const described = (await (await fetch(metadata)).json()) as Record<string, unknown>;
    expect(described).toMatchObject({ resource: `${g.url}/mcp`, authorization_servers: [ISSUER], scopes_supported: ['openid', 'email'] });
  });

  it('serves the tools that read of each service its client may use, named after their service', { timeout: 30_000 }, async () => {
    const calls: string[] = [];
    const g = await gateway({ cedar: { services: ['mail', 'dav'] } }, { called: (clientId, service) => void calls.push(`${clientId} ${service}`) });
    const client = await connect(`${g.url}/mcp`, await g.sign());
    expect((await client.listTools()).tools.map((tool) => tool.name)).toEqual(['mail_read_me', 'dav_read_me']);
    const read = await client.callTool({ name: 'dav_read_me', arguments: {} });
    expect(JSON.parse((read.content as { text: string }[])[0].text)).toEqual({ read: true, service: 'dav' });
    // `status` and the journal name the service, as at its own address
    expect(calls).toEqual(['cedar dav']);
    expect(g.lines.some((line) => line.startsWith('gateway cedar dav read_me → ok'))).toBe(true);
  });

  it('refuses the tools that write, and a service its client may not use, or no longer', { timeout: 30_000 }, async () => {
    const clients: GatewayClients = { cedar: { services: ['mail', 'dav'] } };
    const g = await gateway(clients);
    const client = await connect(`${g.url}/mcp`, await g.sign());
    for (const name of ['mail_write_me', 'mail_no_hint']) {
      await expect(client.callTool({ name, arguments: {} }), name).rejects.toThrow(/is not served by the gateway, which only offers the tools that read/);
    }
    expect(existsSync(g.wrote)).toBe(false);
    // a name that says no service: the client learns how they are named, and the journal keeps the refusal
    for (const name of ['read_me', 'notes_read_me']) {
      await expect(client.callTool({ name, arguments: {} }), name).rejects.toThrow(`${name} is not a tool of this address, where each one is named after its service, as in mail_search_emails.`);
      expect(g.lines).toContain(`gateway refused cedar for ${name}: no such tool`);
    }
    // what to run keeps the services it has: `gateway allow` replaces them
    await expect(client.callTool({ name: 'drive_read_me', arguments: {} })).rejects.toThrow('cedar may not use drive: run `mcp-twake-ai gateway allow cedar --services mail,dav,drive`');
    // a service taken back leaves the session that is open
    clients.cedar = { services: ['mail'] };
    expect((await client.listTools()).tools.map((tool) => tool.name)).toEqual(['mail_read_me']);
    await expect(client.callTool({ name: 'dav_read_me', arguments: {} })).rejects.toThrow(/cedar may not use dav/);
    clients.cedar = { services: [] };
    const answer = await raw(`${g.url}/mcp`, { authorization: `Bearer ${await g.sign()}` });
    expect(answer.status).toBe(403);
    expect(JSON.parse(answer.body)).toEqual({
      error: 'cedar may not use the gateway: run `mcp-twake-ai gateway allow cedar` for every service, or add `--services mail,dav` for some of them',
    });
  });

  it('keeps an open session to its address, to its client, and to a client that may still use it', { timeout: 30_000 }, async () => {
    const clients: GatewayClients = { cedar: { services: ['mail'] }, other: { services: ['mail'] } };
    const g = await gateway(clients);
    const opened = await raw(`${g.url}/mcp`, { authorization: `Bearer ${await g.sign()}` });
    const session = { 'mcp-session-id': String(opened.headers['mcp-session-id']), 'mcp-protocol-version': '2025-06-18' };
    const list = async (path: string, clientId: string) => {
      const authorization = `Bearer ${await g.sign({ client_id: clientId })}`;
      return (await raw(`${g.url}/${path}`, { authorization, ...session }, JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }))).status;
    };
    expect(await list('mcp', 'cedar')).toBe(200);
    // the same client at the address of one service, then another client at the same address
    expect(await list('mail', 'cedar')).toBe(404);
    expect(await list('mcp', 'other')).toBe(404);
    // as `gateway remove cedar` leaves the list
    delete clients.cedar;
    expect(await list('mcp', 'cedar')).toBe(403);
  });

  /**
   * A gateway whose client may use Mail and Calendar, where a service named in `down` cannot be reached, for this
   * reason. `reached`: each service it asked to reach, in order.
   */
  async function withDown(down: Partial<Record<ServiceId, string>>, more: Partial<GatewayOptions> = {}) {
    const reached: ServiceId[] = [];
    const starting = (service: ServiceId) => {
      reached.push(service);
      const why = down[service];
      if (why) throw new TwakeAiError('unavailable', why);
    };
    const g = await gateway({ cedar: { services: ['mail', 'dav'] } }, { starting, ...more });
    const client = await connect(`${g.url}/mcp`, await g.sign());
    return { ...g, client, reached, names: async () => (await client.listTools()).tools.map((tool) => tool.name) };
  }

  it('lists the tools it knows without starting their server again: a call does', { timeout: 30_000 }, async () => {
    const g = await withDown({}, { idleMs: 1 });
    expect(await g.names()).toEqual(['mail_read_me', 'dav_read_me']);
    // idle for a moment: both servers are let go
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(await g.names()).toEqual(['mail_read_me', 'dav_read_me']);
    expect(g.reached).toEqual(['mail', 'dav']);
    await g.client.callTool({ name: 'dav_read_me', arguments: {} });
    expect(g.reached).toEqual(['mail', 'dav', 'dav']);
  });

  it('lists the tools of an updated server after the first call to it', { timeout: 30_000 }, async () => {
    const g = await withDown({}, { idleMs: 1 });
    expect(await g.names()).toEqual(['mail_read_me', 'dav_read_me']);
    await new Promise((resolve) => setTimeout(resolve, 50));
    await writeFile(g.newer, '');
    await g.client.callTool({ name: 'mail_read_me', arguments: {} });
    expect(await g.names()).toEqual(['mail_read_me', 'mail_read_more', 'dav_read_me']);
  });

  it('serves the others when a service cannot be reached, and that one as soon as it can', { timeout: 30_000 }, async () => {
    const down: Partial<Record<ServiceId, string>> = { dav: 'Cannot find server at https://dav.example.com.' };
    const g = await withDown(down);
    expect(await g.names()).toEqual(['mail_read_me']);
    expect(g.lines).toContain('gateway cedar dav → tools not listed: Cannot find server at https://dav.example.com.');
    delete down.dav;
    expect(await g.names()).toEqual(['mail_read_me', 'dav_read_me']);
  });

  it('says why when no service can be reached, rather than list no tool', { timeout: 30_000 }, async () => {
    const g = await withDown({ mail: 'Twake Mail is not installed', dav: 'Cannot find server at https://dav.example.com.' });
    await expect(g.names()).rejects.toThrow('mail: Twake Mail is not installed; dav: Cannot find server at https://dav.example.com.');
  });

  it('keeps listing the tools of a service it can no longer reach, so that a call to them says why', { timeout: 30_000 }, async () => {
    const down: Partial<Record<ServiceId, string>> = {};
    const g = await withDown(down, { idleMs: 1 });
    expect(await g.names()).toEqual(['mail_read_me', 'dav_read_me']);
    // idle for a moment: both servers are let go, and the next request has to reach them again
    await new Promise((resolve) => setTimeout(resolve, 50));
    down.dav = 'No Twake session on this computer: run `mcp-twake-ai login`.';
    expect(await g.names()).toEqual(['mail_read_me', 'dav_read_me']);
    await expect(g.client.callTool({ name: 'dav_read_me', arguments: {} })).rejects.toThrow(down.dav);
  });

  it('does not make the others wait for a service that is slow to start', { timeout: 30_000 }, async () => {
    let start = () => {};
    const slow = new Promise<void>((resolve) => (start = resolve));
    // before the gateway closes, which waits for a server that is starting
    closing.push(async () => start());
    const starting = (service: ServiceId) => (service === 'dav' ? slow : undefined);
    const g = await gateway({ cedar: { services: ['mail', 'dav'] } }, { listMs: 100, starting });
    const client = await connect(`${g.url}/mcp`, await g.sign());
    // Mail has started: its tools are known at once, whatever the load of this computer
    await client.callTool({ name: 'mail_read_me', arguments: {} });
    const names = async () => (await client.listTools()).tools.map((tool) => tool.name);
    expect(await names()).toEqual(['mail_read_me']);
    expect(g.lines).toContain('gateway cedar dav → tools not listed: mcp-twake-dav did not list its tools within 0.1 s');
    // it went on starting meanwhile
    start();
    await expect.poll(names, { timeout: 10_000, interval: 100 }).toEqual(['mail_read_me', 'dav_read_me']);
  });
});

describe('the gateway: Twake Chat', () => {
  /**
   * A gateway whose Chat is the fake shared server of the agent `gateway`, as mcp-twake-chat's shared mode runs it: on
   * loopback TCP, or on its Unix socket (`socket`) as mcp-twake-chat 0.8.0 does on Linux and macOS.
   */
  async function withChat(options: { socket?: boolean; idleMs?: number; env?: Record<string, string> } = {}) {
    const { paths } = options.socket ? await shortTempPaths() : await tempPaths();
    await installFakeMcp(paths, 'chat', FAKE_HTTP_MCP, undefined, { twake: { commandLine: 1, sharedHttp: options.socket ? 2 : 1 } });
    const deps = sharedDeps(paths, { agent: 'gateway', socket: options.socket, extra: options.env });
    const g = await gateway({ cedar: { services: ['chat'] } }, { reach: () => enterSharedChat('gateway', deps), idleMs: options.idleMs });
    closing.push(async () => void (await stopSharedChat('gateway', { paths }).catch(() => 'none')));
    return { ...g, paths };
  }

  it('serves the tools of the shared Chat server that read, and refuses the others even by name', { timeout: 30_000 }, async () => {
    const g = await withChat();
    const client = await connect(`${g.url}/chat`, await g.sign());
    expect((await client.listTools()).tools.map((tool) => tool.name)).toEqual(['whoami', 'headers', 'sessions']);
    const who = await client.callTool({ name: 'whoami', arguments: {} });
    expect(JSON.parse((who.content as { text: string }[])[0].text).env.MATRIX_STORE_DIR).toContain(join('chat', 'gateway'));
    await expect(client.callTool({ name: 'forget', arguments: {} })).rejects.toThrow(/only offers the tools that read/);
    expect(g.lines.some((line) => line.startsWith('gateway cedar chat whoami → ok'))).toBe(true);
  });

  it.skipIf(process.platform === 'win32')('reaches the shared Chat server on its Unix socket', { timeout: 30_000 }, async () => {
    const g = await withChat({ socket: true });
    const client = await connect(`${g.url}/chat`, await g.sign());
    const who = await client.callTool({ name: 'whoami', arguments: {} });
    expect(JSON.parse((who.content as { text: string }[])[0].text).env.MCP_HTTP_SOCKET).toBe(sharedChatFiles(g.paths, 'gateway').socket);
  });

  it('joins Chat at the first request that needs it, and lets it go once idle, so the shared server can stop', { timeout: 30_000 }, async () => {
    // the shared server stops once no session has been open for a while, as mcp-twake-chat does after 10 min; the fake
    // counts from its start, so that while must outlast the gateway's first connection, even on a busy machine
    const g = await withChat({ idleMs: 300, env: { MCP_HTTP_EXIT_WHEN_IDLE_MS: '3000' } });
    const state = sharedChatFiles(g.paths, 'gateway').state;
    const client = await connect(`${g.url}/chat`, await g.sign());
    expect(existsSync(state)).toBe(false);
    await client.listTools();
    expect(existsSync(state)).toBe(true);
    await expect.poll(() => existsSync(state), { timeout: 10_000, interval: 100 }).toBe(false);
  });

  it('lets go only once no call has run for a while, never under a call that outlasts that while', { timeout: 30_000 }, async () => {
    // the server takes longer to start than the gateway waits once idle, and the call longer still
    const g = await withChat({ idleMs: 200, env: { FAKE_SYNC_MS: '500', FAKE_WHOAMI_MS: '1000', MCP_HTTP_EXIT_WHEN_IDLE_MS: '3000' } });
    const state = sharedChatFiles(g.paths, 'gateway').state;
    const client = await connect(`${g.url}/chat`, await g.sign());
    const who = await client.callTool({ name: 'whoami', arguments: {} });
    expect(who.isError).toBeFalsy();
    // then, idle, it lets its session go: the server can stop
    await expect.poll(() => existsSync(state), { timeout: 10_000, interval: 100 }).toBe(false);
  });

  it('lets go, once idle, of a session it opened while it was still closing the one before', { timeout: 30_000 }, async () => {
    // the server takes 1 s to close a session, and each call lasts longer than that
    const g = await withChat({ idleMs: 200, env: { FAKE_WHOAMI_MS: '1500', FAKE_DELETE_MS: '1000', MCP_HTTP_EXIT_WHEN_IDLE_MS: '3000' } });
    const state = sharedChatFiles(g.paths, 'gateway').state;
    const client = await connect(`${g.url}/chat`, await g.sign());
    expect((await client.callTool({ name: 'whoami', arguments: {} })).isError).toBeFalsy();
    // 200 ms later the gateway, idle, closes its session; the next call comes while the server still closes it
    await new Promise((resolve) => setTimeout(resolve, 600));
    expect((await client.callTool({ name: 'whoami', arguments: {} })).isError).toBeFalsy();
    await expect.poll(() => existsSync(state), { timeout: 10_000, interval: 100 }).toBe(false);
  });

  it('starts the shared server again when it has gone, and answers the call that found it gone', { timeout: 30_000 }, async () => {
    const g = await withChat();
    const client = await connect(`${g.url}/chat`, await g.sign());
    const pid = async () => JSON.parse(((await client.callTool({ name: 'whoami', arguments: {} })).content as { text: string }[])[0].text).pid as number;
    const first = await pid();
    // as `logout` and `login --chat --agent gateway` stop it
    expect(await stopSharedChat('gateway', { paths: g.paths })).toBe('stopped');
    expect(await pid()).not.toBe(first);
  });

  it('sends the token only to a shared server that proves it holds it, never to what took its port', { timeout: 30_000 }, async () => {
    const g = await withChat();
    const client = await connect(`${g.url}/chat`, await g.sign());
    await client.callTool({ name: 'whoami', arguments: {} });
    const { url } = JSON.parse(await readFile(sharedChatFiles(g.paths, 'gateway').state, 'utf8')) as { url: string };
    expect(await stopSharedChat('gateway', { paths: g.paths })).toBe('stopped');
    // another account of this computer listens on the port the shared server left
    const seen: string[] = [];
    const stranger = createServer((req, res) => {
      if (req.headers.authorization) seen.push(req.headers.authorization);
      res.writeHead(404).end();
    });
    await new Promise<void>((resolve) => stranger.listen(Number(new URL(url).port), '127.0.0.1', resolve));
    closing.push(async () => {
      stranger.closeAllConnections();
      await new Promise<void>((resolve) => stranger.close(() => resolve()));
    });
    await client.callTool({ name: 'whoami', arguments: {} });
    expect(seen).toEqual([]);
  });
});

/** A port free right now: `gateway serve` takes no port 0. */
async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

/** `gateway serve` on a free port, with this environment, until the test ends. */
async function serve(paths: AppPaths, env: NodeJS.ProcessEnv = {}) {
  const port = await freePort();
  let stop = () => {};
  let listening = () => {};
  const ready = new Promise<void>((resolve) => (listening = resolve));
  const served = gatewayCommand(['serve', '--port', String(port)], {
    paths,
    env,
    nodePath: process.execPath,
    version: '0',
    context: (current) => ({ ...sampleContext(paths), config: current }),
    broker: async (current) => ({ paths, config: current, vault: await openVault(current.vault, paths), http: {}, now: () => Math.floor(Date.now() / 1000) }),
    stdout: () => {},
    stderr: (text) => {
      if (text.startsWith('mcp-twake-ai gateway:')) listening();
    },
    stopped: () => new Promise<void>((resolve) => (stop = resolve)),
  });
  closing.push(async () => {
    stop();
    await served.catch(() => {});
    await stopSharedChat('gateway', { paths }).catch(() => 'none');
  });
  await Promise.race([ready, served.then(() => Promise.reject(new Error('gateway serve ended before it listened')))]);
  return { url: `http://127.0.0.1:${port}`, stop: () => stop(), served };
}

/**
 * Signed in to the fake identity provider, with cedar allowed to use Chat and the fake Chat server installed (`chat`:
 * its script and package fields, the shared mode by default). The gateway's Chat device is in the config (`device`),
 * with its token kept (`token`), unless a test says otherwise.
 */
async function chatAccount(options: { device?: boolean; token?: boolean; chat?: { script: string; pkg: Record<string, unknown> } } = {}) {
  const idp = await startFakeIdp();
  closing.push(() => idp.close());
  const { paths } = await tempPaths();
  const config = { ...sampleConfig, chat: {}, environment: { ...sampleConfig.environment, oidc: { ...sampleConfig.environment.oidc, issuer: idp.url } } };
  await saveConfig(paths, options.device === false ? config : { ...config, chat: { gateway: { userId: '@jdoe:example.com', deviceId: 'GATEWAYDEVICE' } } });
  if (options.token !== false) await (await openVault(config.vault, paths)).set(matrixKey('gateway', 'access_token'), 'syt-gateway');
  const chat = options.chat ?? { script: FAKE_HTTP_MCP, pkg: { twake: { commandLine: 1, sharedHttp: 1 } } };
  await installFakeMcp(paths, 'chat', chat.script, undefined, chat.pkg);
  await allowGatewayClient(paths, 'cedar', ['chat']);
  const token = () => idp.signAccessToken({ aud: ['cedar', GATEWAY_AUDIENCE], client_id: 'cedar', email: sampleConfig.email });
  return { paths, config, token };
}

describe('gateway serve', () => {
  it('says to sign the gateway in to Twake Chat again, and starts no Chat server, when its Chat session gives no token', { timeout: 60_000 }, async () => {
    // its device in the config, but no token kept for it (signed out elsewhere, its keychain entry lost)
    const { paths, token } = await chatAccount({ token: false });
    const g = await serve(paths);
    const client = await connect(`${g.url}/chat`, await token());
    await expect(client.listTools()).rejects.toThrow('run `mcp-twake-ai login --chat --agent gateway`');
    expect(existsSync(sharedChatFiles(paths, 'gateway').state)).toBe(false);
  });

  it("gives the gateway's Chat server no Chat setting from the gateway's own environment, as run chat does", { timeout: 60_000 }, async () => {
    const { paths, token } = await chatAccount();
    const g = await serve(paths, { MATRIX_FROM_THE_GATEWAY: 'yes' });
    const client = await connect(`${g.url}/chat`, await token());
    const who = await client.callTool({ name: 'whoami', arguments: {} });
    expect(JSON.parse((who.content as { text: string }[])[0].text).env).not.toHaveProperty('MATRIX_FROM_THE_GATEWAY');
  });

  it('runs Twake Chat as a child of the gateway, as run chat does, when mcp-twake-chat has no shared mode', { timeout: 60_000 }, async () => {
    const { paths, token } = await chatAccount({ chat: { script: FAKE_SERVER, pkg: { twake: { commandLine: 1 } } } });
    const g = await serve(paths);
    const client = await connect(`${g.url}/chat`, await token());
    expect((await client.listTools()).tools.map((tool) => tool.name)).toEqual(['read_me']);
    expect((await client.callTool({ name: 'read_me', arguments: {} })).content).toEqual([{ type: 'text', text: '{"read":true}' }]);
    expect(existsSync(sharedChatFiles(paths, 'gateway').state)).toBe(false);
  });

  it('says how to install a server that is missing: its service was allowed after `gateway install`', { timeout: 30_000 }, async () => {
    const { paths, token } = await chatAccount();
    await allowGatewayClient(paths, 'cedar', ['chat', 'mail']);
    const g = await serve(paths);
    const client = await connect(`${g.url}/mail`, await token());
    await expect(client.listTools()).rejects.toThrow('mcp-twake-mail is not installed for mcp-twake-ai: run `mcp-twake-ai gateway install`');
  });

  it('serves the account mcp-twake-ai is signed in with now, not the one it started with', { timeout: 30_000 }, async () => {
    const idp = await startFakeIdp();
    closing.push(() => idp.close());
    const { paths } = await tempPaths();
    // as `login` writes it: signing in to another account takes no `logout` first
    const signIn = (email: string) =>
      saveConfig(paths, { ...sampleConfig, email, environment: { ...sampleConfig.environment, oidc: { ...sampleConfig.environment.oidc, issuer: idp.url } } });
    await signIn('jdoe@example.com');
    await allowGatewayClient(paths, 'cedar', ['mail']);
    const port = await freePort();
    let stop = () => {};
    let listening = () => {};
    const ready = new Promise<void>((resolve) => (listening = resolve));
    const served = gatewayCommand(['serve', '--port', String(port)], {
      paths,
      env: {},
      nodePath: process.execPath,
      version: '0',
      context: (config) => ({ ...sampleContext(paths), config }),
      broker: async (config) => ({ paths, config, vault: await openVault(config.vault, paths), http: {}, now: () => Math.floor(Date.now() / 1000) }),
      stdout: () => {},
      stderr: (text) => {
        if (text.startsWith('mcp-twake-ai gateway:')) listening();
      },
      stopped: () => new Promise<void>((resolve) => (stop = resolve)),
    });
    closing.push(async () => {
      stop();
      await served.catch(() => {});
    });
    await Promise.race([ready, served.then(() => Promise.reject(new Error('gateway serve ended before it listened')))]);
    const url = `http://127.0.0.1:${port}/mail`;
    const tokenOf = (email: string) => idp.signAccessToken({ aud: ['cedar', GATEWAY_AUDIENCE], client_id: 'cedar', email });
    expect((await raw(url, { authorization: `Bearer ${await tokenOf('jdoe@example.com')}` })).status).toBe(200);
    await signIn('alice@example.com');
    expect((await raw(url, { authorization: `Bearer ${await tokenOf('jdoe@example.com')}` })).status).toBe(401);
    expect((await raw(url, { authorization: `Bearer ${await tokenOf('alice@example.com')}` })).status).toBe(200);
    stop();
    expect(await served).toBe(0);
  });

  it('does not start when it cannot write the token that stops it', { timeout: 30_000 }, async () => {
    const { paths } = await tempPaths();
    await saveConfig(paths, sampleConfig);
    // a file where its state folder goes: without gateway-state.json, neither `gateway stop` nor `logout` could stop it
    await writeFile(paths.stateDir, 'not a folder');
    const port = await freePort();
    let stop = () => {};
    const served = gatewayCommand(['serve', '--port', String(port)], {
      paths,
      env: {},
      nodePath: process.execPath,
      version: '0',
      context: (config) => ({ ...sampleContext(paths), config }),
      broker: async (config) => ({ paths, config, vault: await openVault(config.vault, paths), http: {}, now: () => Math.floor(Date.now() / 1000) }),
      stdout: () => {},
      stderr: () => {},
      stopped: () => new Promise<void>((resolve) => (stop = resolve)),
    });
    closing.push(async () => {
      stop();
      await served.catch(() => {});
    });
    const still = new Promise<string>((resolve) => setTimeout(() => resolve('still serving'), 3_000));
    const outcome = await Promise.race([served.then((code) => `ended with ${code}`, (error: Error) => error.message), still]);
    expect(outcome).toContain('gateway-state.json');
    // nor does it keep its port
    await expect(fetch(`http://127.0.0.1:${port}/.well-known/oauth-protected-resource/mail`)).rejects.toThrow();
  });

  it('serves Twake Chat as the agent gateway, and says how to connect it until it is', { timeout: 60_000 }, async () => {
    const { paths, config, token } = await chatAccount({ device: false, token: false });
    const g = await serve(paths);
    const client = await connect(`${g.url}/chat`, await token());
    await expect(client.listTools()).rejects.toThrow('run `mcp-twake-ai login --chat --agent gateway`');
    // as `login --chat --agent gateway` leaves it, while the gateway runs: its own device, its token in the keychain
    await (await openVault(config.vault, paths)).set(matrixKey('gateway', 'access_token'), 'syt-gateway');
    await saveConfig(paths, { ...config, chat: { gateway: { userId: '@jdoe:example.com', deviceId: 'GATEWAYDEVICE' } } });
    const who = await client.callTool({ name: 'whoami', arguments: {} });
    expect(who.isError).toBeFalsy();
    expect(JSON.parse((who.content as { text: string }[])[0].text).env.MATRIX_STORE_DIR).toBe(join(paths.dataDir, 'chat', 'gateway', 'GATEWAYDEVICE'));
  });
});

describe('issuerKeys', () => {
  it('reads the keys at the first token, and again after a failure: the gateway starts before the network', { timeout: 30_000 }, async () => {
    const { publicKey, privateKey } = await generateKeyPair('RS256', { extractable: true });
    const jwk: JWK = { ...(await exportJWK(publicKey)), kid: 'k1', alg: 'RS256', use: 'sig' };
    let up = false;
    let asked = 0;
    const idp = createServer((req, res) => {
      const url = `http://127.0.0.1:${(idp.address() as AddressInfo).port}`;
      if (req.url === '/.well-known/openid-configuration') {
        asked++;
        if (!up) return void res.writeHead(503).end();
        // the discovery as sign-in reads it: its endpoints too
        const endpoints = { authorization_endpoint: `${url}/authorize`, token_endpoint: `${url}/token`, userinfo_endpoint: `${url}/userinfo` };
        return void res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ issuer: url, ...endpoints, jwks_uri: `${url}/jwks` }));
      }
      if (req.url === '/jwks') return void res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ keys: [jwk] }));
      res.writeHead(404).end();
    });
    await new Promise<void>((resolve) => idp.listen(0, '127.0.0.1', resolve));
    closing.push(() => new Promise((resolve) => idp.close(() => resolve())));
    const issuer = `http://127.0.0.1:${(idp.address() as AddressInfo).port}`;
    const keys = issuerKeys(issuer);
    expect(asked).toBe(0);
    const now = Math.floor(Date.now() / 1000);
    const token = await new SignJWT({ iss: issuer, aud: GATEWAY_AUDIENCE, iat: now, exp: now + 300, client_id: 'cedar', email: EMAIL })
      .setProtectedHeader({ alg: 'RS256', kid: 'k1', typ: 'at+jwt' })
      .sign(privateKey);
    expect(await checkToken(token, { issuer, email: EMAIL }, keys)).toHaveProperty('refused');
    up = true;
    expect(await checkToken(token, { issuer, email: EMAIL }, keys)).toEqual({ clientId: 'cedar' });
    expect(await checkToken(token, { issuer, email: EMAIL }, keys)).toEqual({ clientId: 'cedar' });
    expect(asked).toBe(2);
  });
});

describe('stopGateway', () => {
  async function running() {
    const { paths } = await tempPaths();
    const token = 'd'.repeat(64);
    let g!: Awaited<ReturnType<typeof gateway>>;
    g = await gateway(undefined, { control: { token, stop: () => void g.close() } });
    return { g, paths, token };
  }

  it("stops this account's gateway by its route, with the token it wrote", { timeout: 30_000 }, async () => {
    const { g, paths, token } = await running();
    await (await recordGatewayState(paths, g.port, new Date(), { pid: process.pid, control: token })).written();
    expect(await stopGateway(paths, fetch)).toBe('stopped');
    expect(await gatewayAnswers(g.url, fetch)).toBe(false);
    // nothing to stop any more
    expect(await stopGateway(paths, fetch)).toBe('not running');
  });

  it('refuses to say a gateway stopped when it refused', { timeout: 30_000 }, async () => {
    const { g, paths } = await running();
    await (await recordGatewayState(paths, g.port, new Date(), { control: 'e'.repeat(64) })).written();
    await expect(stopGateway(paths, fetch)).rejects.toThrow(/did not agree to stop \(403\)/);
    expect(await gatewayAnswers(g.url, fetch)).toBe(true);
  });

  it('finds nothing to stop when no gateway ran here', async () => {
    const { paths } = await tempPaths();
    expect(await stopGateway(paths, fetch)).toBe('not running');
  });
});
