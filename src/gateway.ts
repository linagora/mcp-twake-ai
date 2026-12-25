/**
 * `mcp-twake-ai gateway` (linagora/mcp-twake-ai#49): a Streamable HTTP endpoint per service on 127.0.0.1, read-only,
 * for the MCP clients that cannot start a process. A client comes with an access token from the Twake identity
 * provider: a JWT signed by its keys, for the gateway's audience, of a client the user allowed, for the account
 * mcp-twake-ai is signed in with. The gateway passes no token on: behind it, each server is started as `run` starts
 * it, with the broker's tokens, and Twake Chat is the shared server of the agent `gateway`, joined as `run chat` joins
 * it. Its secrets: the token that stops it through its control route, drawn at start, and, while it uses Twake Chat,
 * the token of that shared server, sent only to a server that proves it holds it.
 */
import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import {
  CallToolRequestSchema,
  ErrorCode,
  isInitializeRequest,
  ListToolsRequestSchema,
  McpError,
  type CallToolResult,
  type Tool,
} from '@modelcontextprotocol/sdk/types.js';
import { createRemoteJWKSet, jwtVerify, type JWTVerifyGetKey } from 'jose';
import { isServiceId, type ServiceId } from './broker.js';
import { CATALOG } from './catalog.js';
import type { Endpoint } from './endpoint.js';
import { TwakeAiError } from './errors.js';
import { GATEWAY_AUDIENCE, GATEWAY_SCOPES, isClientId, type GatewayClients } from './gateway-clients.js';
import { requireSecureUrl } from './http.js';
import { fetchOidcMetadata } from './oidc.js';
import { provenFetch } from './proof.js';

const ALGORITHMS = ['RS256', 'RS384', 'RS512', 'PS256', 'PS384', 'PS512', 'ES256', 'ES384', 'ES512', 'EdDSA'];
const MAX_BODY = 4 * 1024 * 1024;
const CALL_TIMEOUT_MS = 120_000;

// --- the tokens ---

export interface GatewayAccount {
  /** the identity provider of the account mcp-twake-ai is signed in with */
  issuer: string;
  /** the account: the token's email claim must be this one, case ignored */
  email: string;
}

/**
 * The keys of the account's identity provider, from its OpenID configuration: read as at sign-in, over HTTPS and only
 * from a document that speaks for this issuer, at the first token and again after a failure: at login, the gateway may
 * start before the network.
 */
export function issuerKeys(issuer: string): JWTVerifyGetKey {
  let keys: Promise<JWTVerifyGetKey> | undefined;
  const load = async () => {
    const { jwks_uri } = await fetchOidcMetadata(issuer);
    if (!jwks_uri) throw new TwakeAiError('bad_response', `${issuer} publishes no keys (jwks_uri): the gateway cannot check its tokens.`);
    return createRemoteJWKSet(new URL(requireSecureUrl(jwks_uri, 'The identity provider keys')));
  };
  return async (header, token) => {
    keys ??= load().catch((error: unknown) => {
      keys = undefined;
      throw error;
    });
    return (await keys)(header, token);
  };
}

/** Compares two secrets in a time that tells nothing of where they differ. */
function sameSecret(a: string, b: string): boolean {
  return timingSafeEqual(createHash('sha256').update(a).digest(), createHash('sha256').update(b).digest());
}

export type TokenCheck = { clientId: string } | { refused: string };

/** Whether an access token opens the gateway: never logs, never returns the token. */
export async function checkToken(token: string, account: GatewayAccount, keys: JWTVerifyGetKey): Promise<TokenCheck> {
  let payload: Record<string, unknown>;
  try {
    // RFC 9068: an access token says so (typ at+jwt), so an ID token is not taken for one, and always says when it
    // expires (jose checks exp only when it is there); 30 s allow for a clock that is not quite the identity provider's
    ({ payload } = await jwtVerify(token, keys, {
      issuer: account.issuer,
      audience: GATEWAY_AUDIENCE,
      typ: 'at+jwt',
      algorithms: ALGORITHMS,
      requiredClaims: ['exp'],
      clockTolerance: 30,
    }));
  } catch (error) {
    return { refused: (error as Error).message };
  }
  const clientId = payload.client_id;
  if (typeof clientId !== 'string' || !isClientId(clientId)) return { refused: 'the token names no client' };
  const email = payload.email;
  if (typeof email !== 'string') return { refused: 'the token carries no email: its client must release the claims in the access token' };
  if (email.toLowerCase() !== account.email.toLowerCase()) return { refused: 'the token is for another account' };
  return { clientId };
}

// --- the servers behind the gateway ---

export interface UpstreamCommand {
  command: string;
  args: string[];
  env: Record<string, string>;
}

/** The shared Twake Chat server, where it listens and the token it takes. */
export type ChatServer = Endpoint & { token: string };

/**
 * One server, reached on first use and let go when idle: a child started as `run` starts it, or the shared Twake Chat
 * server, joined as `run chat` joins it. Only its tools that read are served.
 */
class Upstream {
  private client: Promise<Client> | undefined;
  /** counts the connections: only the latest one forgets the client as it closes */
  private generation = 0;
  private tools: Tool[] | undefined;
  private idle: NodeJS.Timeout | undefined;
  /** the requests running now */
  private running = 0;
  private stderr = '';

  constructor(
    private readonly service: ServiceId,
    private readonly reach: () => Promise<UpstreamCommand | ChatServer>,
    private readonly version: string,
    private readonly idleMs: number,
  ) {}

  private stdio({ command, args, env }: UpstreamCommand): StdioClientTransport {
    const transport = new StdioClientTransport({ command, args, env, stderr: 'pipe' });
    // keep the end of what the server says, for an error; never let its pipe fill up
    transport.stderr?.on('data', (chunk: Buffer) => (this.stderr = (this.stderr + chunk.toString()).slice(-2_000)));
    return transport;
  }

  private connect(): Promise<Client> {
    if (!this.client) {
      const generation = ++this.generation;
      this.client = this.open(() => generation === this.generation);
    }
    return this.client;
  }

  /** `current`: whether this connection is still the latest one; one that was let go, then replaced, forgets nothing. */
  private async open(current: () => boolean): Promise<Client> {
    let reached: UpstreamCommand | ChatServer;
    try {
      reached = await this.reach();
    } catch (error) {
      // not kept: the next request tries again, rather than fail until the server is left idle
      if (current()) this.forget();
      throw error;
    }
    // the shared Chat server gets its token, as `run chat` sends it: only once it proved it holds it
    const transport =
      'command' in reached
        ? this.stdio(reached)
        : new StreamableHTTPClientTransport(new URL(reached.url), {
            requestInit: { headers: { authorization: `Bearer ${reached.token}` } },
            fetch: provenFetch(reached, reached.token),
          });
    transport.onclose = () => {
      if (current()) this.forget();
    };
    const client = new Client({ name: 'mcp-twake-ai-gateway', version: this.version }, { capabilities: {} });
    try {
      await client.connect(transport);
    } catch (error) {
      if (current()) this.forget();
      // its last lines, not its last one: mcp-twake-dav writes the server it cannot find, then an example
      const said = this.stderr
        .split('\n')
        .map((line) => line.trim())
        .filter(Boolean)
        .slice(-10)
        .join(' ');
      throw new McpError(ErrorCode.InternalError, `${CATALOG[this.service].name} could not start${said ? `: ${said}` : ''} (${(error as Error).message})`);
    }
    return client;
  }

  private forget(): void {
    this.client = undefined;
    this.tools = undefined;
  }

  /**
   * One request to the server. While any runs, the server is not let go: closing would cut it (over HTTP, at once). The
   * idle wait starts once the last one has ended.
   */
  private async request<T>(work: () => Promise<T>): Promise<T> {
    this.running++;
    clearTimeout(this.idle);
    try {
      return await work();
    } finally {
      if (--this.running === 0) {
        this.idle = setTimeout(() => void this.close(), this.idleMs);
        this.idle.unref();
      }
    }
  }

  /** The tools annotated `readOnlyHint: true`; a tool without annotation counts as a write. */
  async readTools(): Promise<Tool[]> {
    return this.request(async () => {
      if (this.tools) return this.tools;
      const client = await this.connect();
      const all: Tool[] = [];
      let cursor: string | undefined;
      do {
        const page = await client.listTools(cursor ? { cursor } : undefined);
        all.push(...page.tools);
        cursor = page.nextCursor;
      } while (cursor);
      this.tools = all.filter((tool) => tool.annotations?.readOnlyHint === true);
      return this.tools;
    });
  }

  /** The gateway checks the name itself: a server is never asked to run a tool it did not list as one that reads. */
  async assertServed(name: string): Promise<void> {
    if (!(await this.readTools()).some((tool) => tool.name === name)) {
      throw new McpError(ErrorCode.InvalidParams, `${name} is not served by the gateway, which only offers the tools that read.`);
    }
  }

  async call(name: string, args: Record<string, unknown> | undefined): Promise<CallToolResult> {
    return this.request(async () => {
      await this.assertServed(name);
      const run = async () => {
        const client = await this.connect();
        return (await client.callTool({ name, arguments: args }, undefined, { timeout: CALL_TIMEOUT_MS, resetTimeoutOnProgress: true })) as CallToolResult;
      };
      try {
        return await run();
      } catch (error) {
        // no answer came, not even an error: the connection is gone (the shared Chat server stopped, or closed our session).
        // A new one, once: only tools that read are ever called here
        if (error instanceof McpError) throw error;
        await this.close();
        return run();
      }
    });
  }

  async close(): Promise<void> {
    clearTimeout(this.idle);
    const client = this.client;
    this.forget();
    const open = await client?.catch(() => undefined);
    // the shared Chat server stops once no session is open: ours goes first, or it would keep it for hours
    if (open?.transport instanceof StreamableHTTPClientTransport) await open.transport.terminateSession().catch(() => {});
    await open?.close().catch(() => {});
  }
}

// --- the HTTP endpoint ---

export interface GatewayOptions {
  port: number;
  /** read at each request: signing in to another account applies at once */
  account: () => Promise<GatewayAccount>;
  keys: JWTVerifyGetKey;
  /** read at each request: `gateway allow` and `remove` apply at once */
  clients: () => Promise<GatewayClients>;
  /**
   * How each service's server is reached, asked again at each connection: the command that starts it, or the shared
   * server it joins (Twake Chat, found or started)
   */
  reach: (service: ServiceId) => Promise<UpstreamCommand | ChatServer>;
  version: string;
  /** one line per call and per refused token: never an argument, a result or a token */
  journal?: (line: string) => void;
  /**
   * Rejects when the account can give no token to this service (signed out, session expired), with what to do: each
   * call then says so itself, whatever the server behind would have answered.
   */
  session?: (service: ServiceId) => Promise<void>;
  /** each call of an allowed client, whatever its outcome: `status` shows the last one */
  called?: (clientId: string, service: ServiceId) => void;
  /** `POST /control/stop` with this token stops the gateway: how `gateway stop` and `logout` stop it, never by a pid */
  control?: { token: string; stop(): void };
  /** a server with no call for this long is stopped (default 10 min) */
  idleMs?: number;
}

interface Session {
  transport: StreamableHTTPServerTransport;
  server: Server;
  service: ServiceId;
  clientId: string;
  last: number;
}

function readJson(req: IncomingMessage): Promise<unknown> {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_BODY) {
        reject(new Error('body too large'));
        req.destroy();
      } else chunks.push(chunk);
    });
    req.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8');
      try {
        resolve(text ? JSON.parse(text) : undefined);
      } catch {
        reject(new Error('invalid JSON'));
      }
    });
    req.on('error', reject);
  });
}

export async function startGateway(options: GatewayOptions): Promise<{ url: string; port: number; close(): Promise<void> }> {
  const upstreams = new Map<ServiceId, Upstream>();
  const upstream = (service: ServiceId) => {
    let found = upstreams.get(service);
    if (!found) upstreams.set(service, (found = new Upstream(service, () => options.reach(service), options.version, options.idleMs ?? 600_000)));
    return found;
  };
  const sessions = new Map<string, Session>();
  const log = (line: string) => options.journal?.(line);
  let port = options.port;
  const hosts = () => [`127.0.0.1:${port}`, `localhost:${port}`];
  const json = (res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}) =>
    void res.writeHead(status, { 'content-type': 'application/json', ...headers }).end(JSON.stringify(body));
  const metadataUrl = (host: string, service: ServiceId) => `http://${host}/.well-known/oauth-protected-resource/${service}`;
  const challenge = (host: string, service: ServiceId, error?: string) =>
    `Bearer ${error ? `error="${error}", ` : ''}scope="${GATEWAY_SCOPES.join(' ')}", resource_metadata="${metadataUrl(host, service)}"`;

  const newSession = (service: ServiceId, clientId: string): { server: Server; transport: StreamableHTTPServerTransport } => {
    const server = new Server(
      { name: `mcp-twake-ai gateway: ${CATALOG[service].name}`, version: options.version },
      { capabilities: { tools: {} }, instructions: `${CATALOG[service].name}, read-only: the tools that change something are not served here.` },
    );
    server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: await upstream(service).readTools() }));
    server.setRequestHandler(CallToolRequestSchema, async (request) => {
      const started = Date.now();
      const name = request.params.name;
      options.called?.(clientId, service);
      try {
        await upstream(service).assertServed(name);
        try {
          await options.session?.(service);
        } catch (error) {
          log(`gateway ${clientId} ${service} ${name} → no session (${Date.now() - started} ms)`);
          return { content: [{ type: 'text', text: (error as Error).message }], isError: true };
        }
        const result = await upstream(service).call(name, request.params.arguments);
        log(`gateway ${clientId} ${service} ${name} → ${result.isError ? 'error' : 'ok'} (${Date.now() - started} ms)`);
        return result;
      } catch (error) {
        log(`gateway ${clientId} ${service} ${name} → refused or failed (${Date.now() - started} ms)`);
        throw error;
      }
    });
    const transport: StreamableHTTPServerTransport = new StreamableHTTPServerTransport({
      sessionIdGenerator: () => randomUUID(),
      enableDnsRebindingProtection: true,
      allowedHosts: hosts(),
      onsessioninitialized: (id) => void sessions.set(id, { transport, server, service, clientId, last: Date.now() }),
    });
    transport.onclose = () => {
      if (transport.sessionId) sessions.delete(transport.sessionId);
    };
    return { server, transport };
  };

  const handle = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const host = String(req.headers.host ?? '');
    // DNS rebinding: another name for this address is refused before any route
    if (!hosts().includes(host)) return json(res, 403, { error: 'forbidden host' });
    // a web page sends an Origin: only one of the gateway's own is taken
    const origin = req.headers.origin;
    if (origin !== undefined && !hosts().some((h) => origin === `http://${h}`)) return json(res, 403, { error: 'forbidden origin' });
    let path: string;
    try {
      path = new URL(req.url ?? '/', 'http://localhost').pathname;
    } catch {
      return json(res, 400, { error: 'bad request: not a path' });
    }
    if (path === '/control/stop') {
      const given = /^bearer +(\S+)\s*$/i.exec(String(req.headers.authorization ?? ''))?.[1];
      if (req.method !== 'POST' || !options.control || !given || !sameSecret(given, options.control.token)) return json(res, 403, { error: 'forbidden' });
      log('gateway asked to stop by its route');
      json(res, 202, { stopping: true });
      return void setImmediate(() => options.control?.stop());
    }
    const meta = /^\/\.well-known\/oauth-protected-resource\/([a-z]+)$/.exec(path);
    if (meta) {
      if (!isServiceId(meta[1])) return json(res, 404, { error: 'no such service' });
      if (req.method !== 'GET') return void res.writeHead(405, { allow: 'GET' }).end();
      // RFC 9728: what the client must bring, and from whom
      return json(res, 200, {
        resource: `http://${host}/${meta[1]}`,
        authorization_servers: [(await options.account()).issuer],
        scopes_supported: GATEWAY_SCOPES,
        bearer_methods_supported: ['header'],
        resource_name: `${CATALOG[meta[1]].name} (read-only), through mcp-twake-ai`,
      });
    }
    const route = /^\/([a-z]+)$/.exec(path);
    if (!route || !isServiceId(route[1])) return json(res, 404, { error: 'no such service' });
    const service = route[1];
    // RFC 6750: the scheme's case does not matter
    const bearer = /^bearer +(\S+)\s*$/i.exec(String(req.headers.authorization ?? ''));
    if (!bearer) {
      return json(res, 401, { error: 'unauthorized' }, { 'www-authenticate': challenge(host, service) });
    }
    const checked = await checkToken(bearer[1], await options.account(), options.keys);
    if ('refused' in checked) {
      log(`gateway refused a token for ${service}: ${checked.refused}`);
      return json(res, 401, { error: 'invalid_token' }, { 'www-authenticate': challenge(host, service, 'invalid_token') });
    }
    const allowed = (await options.clients())[checked.clientId]?.services ?? [];
    if (!allowed.includes(service)) {
      log(`gateway refused ${checked.clientId} for ${service}: not allowed`);
      // what to run names the services the client has too: `gateway allow` replaces them
      return json(res, 403, { error: `${checked.clientId} may not use ${service}: run \`mcp-twake-ai gateway allow ${checked.clientId} --services ${[...allowed, service].join(',')}\`` });
    }
    const sid = req.headers['mcp-session-id'];
    const sessionId = Array.isArray(sid) ? sid[0] : sid;
    try {
      if (sessionId) {
        const session = sessions.get(sessionId);
        // a session is its client's: another client's token does not open it, nor does another service
        if (!session || session.clientId !== checked.clientId || session.service !== service) {
          return json(res, 404, { jsonrpc: '2.0', error: { code: -32001, message: 'Session not found: initialize again' }, id: null });
        }
        session.last = Date.now();
        await session.transport.handleRequest(req, res, req.method === 'POST' ? await readJson(req) : undefined);
        if (req.method === 'DELETE') sessions.delete(sessionId);
        return;
      }
      if (req.method !== 'POST') return void res.writeHead(405, { allow: 'POST' }).end();
      const body = await readJson(req);
      if (!isInitializeRequest(body)) {
        return json(res, 400, { jsonrpc: '2.0', error: { code: -32600, message: 'Initialize first: the gateway serves sessions only' }, id: null });
      }
      const { server, transport } = newSession(service, checked.clientId);
      await server.connect(transport);
      await transport.handleRequest(req, res, body);
    } catch (error) {
      if (!res.headersSent) json(res, 400, { jsonrpc: '2.0', error: { code: -32700, message: (error as Error).message }, id: null });
    }
  };

  // anyone on this computer can send a request: one the routes did not answer is answered here, never left to stop the
  // process (a list of clients that cannot be read, a client gone in the middle)
  const http = createServer(
    (req, res) =>
      void handle(req, res).catch((error: unknown) => {
        if (res.headersSent) res.destroy();
        else json(res, 500, { error: (error as Error).message });
      }),
  );
  await new Promise<void>((resolve, reject) => {
    http.once('error', reject);
    http.listen(options.port, '127.0.0.1', () => {
      http.off('error', reject);
      resolve();
    });
  });
  port = (http.address() as AddressInfo).port;
  // a session idle for an hour is closed: its client initializes again
  const sweep = setInterval(() => {
    for (const [id, session] of sessions) {
      if (Date.now() - session.last > 3_600_000) {
        sessions.delete(id);
        void session.transport.close();
        void session.server.close();
      }
    }
  }, 60_000);
  sweep.unref();
  return {
    url: `http://127.0.0.1:${port}`,
    port,
    close: async () => {
      clearInterval(sweep);
      for (const session of sessions.values()) {
        await session.transport.close().catch(() => {});
        await session.server.close().catch(() => {});
      }
      sessions.clear();
      for (const one of upstreams.values()) await one.close();
      http.closeAllConnections();
      await new Promise<void>((resolve) => http.close(() => resolve()));
    },
  };
}
