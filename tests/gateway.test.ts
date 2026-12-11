/**
 * The gateway of linagora/mcp-twake-ai#49, against a fake stdio server and tokens signed here: what it serves (the
 * tools that read), and what it refuses (tokens not for it, clients not allowed, other hosts and origins).
 */
import { existsSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { createServer, request } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT, type JWK } from 'jose';
import { afterEach, describe, expect, it } from 'vitest';
import { saveConfig } from '../src/config.js';
import { TwakeAiError } from '../src/errors.js';
import { checkToken, issuerKeys, startGateway, type GatewayOptions } from '../src/gateway.js';
import { gatewayCommand } from '../src/gateway-cli.js';
import { allowGatewayClient, GATEWAY_AUDIENCE, gatewayAnswers, recordGatewayState, stopGateway, type GatewayClients } from '../src/gateway-clients.js';
import { openVault } from '../src/vault.js';
import { startFakeIdp } from './helpers/fake-idp.js';
import { sampleConfig, sampleContext } from './helpers/sample-config.js';
import { tempDir, tempPaths } from './helpers/tmp.js';

const sdk = (module: string) => pathToFileURL(join(fileURLToPath(new URL('../node_modules/@modelcontextprotocol/sdk/dist/esm/', import.meta.url)), module)).href;
const FAKE_SERVER = `import { writeFileSync } from 'node:fs';
import { McpServer } from '${sdk('server/mcp.js')}';
import { StdioServerTransport } from '${sdk('server/stdio.js')}';
const mcp = new McpServer({ name: 'fake-mail', version: '1' });
const text = (value) => ({ content: [{ type: 'text', text: JSON.stringify(value) }] });
const write = async () => { writeFileSync(process.env.FAKE_WROTE, 'written'); return text({ wrote: true }); };
mcp.registerTool('read_me', { description: 'reads', annotations: { readOnlyHint: true } }, async () => text({ read: true }));
mcp.registerTool('write_me', { description: 'writes', annotations: { readOnlyHint: false } }, write);
mcp.registerTool('no_hint', { description: 'says nothing of what it does' }, write);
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

async function gateway(clients: GatewayClients = { cedar: { services: ['mail'] } }, more: Partial<GatewayOptions> = {}) {
  const dir = await tempDir();
  const server = join(dir, 'fake.mjs');
  await writeFile(server, FAKE_SERVER);
  const wrote = join(dir, 'wrote');
  const { jwks, privateKey } = await keys();
  const lines: string[] = [];
  const command: GatewayOptions['command'] = async () => ({ command: process.execPath, args: [server], env: { FAKE_WROTE: wrote, PATH: process.env.PATH ?? '' } });
  const started = await startGateway({
    port: 0,
    account: async () => ({ issuer: ISSUER, email: EMAIL }),
    keys: jwks,
    clients: async () => clients,
    command,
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
  return { ...started, sign, lines, wrote, command };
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
    expect(JSON.parse((read.content as { text: string }[])[0].text)).toEqual({ read: true });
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
    expect((await raw(`${g.url}/mail`, { authorization: `Bearer ${await g.sign()}` })).status).toBe(403);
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
    const upstream: { command?: GatewayOptions['command'] } = {};
    let failures = 1;
    const g = await gateway(undefined, {
      command: async (service) => {
        if (failures-- > 0) throw new Error('Twake Mail is not installed');
        if (!upstream.command) throw new Error('no server yet');
        return upstream.command(service);
      },
    });
    upstream.command = g.command;
    const client = await connect(`${g.url}/mail`, await g.sign());
    await expect(client.listTools()).rejects.toThrow(/not installed/);
    // not 10 minutes later, once the server has been left idle: now
    expect((await client.listTools()).tools.map((tool) => tool.name)).toEqual(['read_me']);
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

/** A port free right now: `gateway serve` takes no port 0. */
async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

describe('gateway serve', () => {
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
