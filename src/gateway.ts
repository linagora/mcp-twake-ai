/**
 * `mcp-twake-ai gateway` (linagora/mcp-twake-ai#49): Streamable HTTP endpoints on 127.0.0.1 for the MCP clients that
 * cannot start a process: one for every service, `/mcp`, and one per service. A client reads, and writes only where the
 * user let it (gateway-writes.ts). It comes with an access token from the Twake identity provider: a JWT signed by its
 * keys, for the gateway's audience, of a client the user allowed, for the account mcp-twake-ai is signed in with. The
 * gateway passes no token on: behind it, each server is started as `run` starts it, with the broker's tokens, and Twake
 * Chat is the shared server of the agent `gateway`, joined as `run chat` joins it. Its secrets: the token that stops it
 * through its control route, drawn at start, and, while it uses Twake Chat, the token of that shared server, sent only to
 * a server that proves it holds it.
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
  ElicitRequestSchema,
  ErrorCode,
  isInitializeRequest,
  ListToolsRequestSchema,
  McpError,
  type CallToolResult,
  type Tool,
} from '@modelcontextprotocol/sdk/types.js';
import { createRemoteJWKSet, jwtVerify, type JWTVerifyGetKey } from 'jose';
import { isServiceId, SERVICE_IDS, type ServiceId } from './broker.js';
import { CATALOG } from './catalog.js';
import type { Endpoint } from './endpoint.js';
import { TwakeAiError } from './errors.js';
import { EVERY_SERVICE, GATEWAY_AUDIENCE, GATEWAY_SCOPES, isClientId, mayWriteTo, type GatewayClient, type GatewayClients } from './gateway-clients.js';
import { GATEWAY_WRITES, gatewayApproval, gatewayWrite, isOwnFolder, previewName, previewText, samePreview, servedTools, type Folder, type GatewayWrite } from './gateway-writes.js';
import { requireSecureUrl } from './http.js';
import { fetchOidcMetadata } from './oidc.js';
import { provenFetch } from './proof.js';

const ALGORITHMS = ['RS256', 'RS384', 'RS512', 'PS256', 'PS384', 'PS512', 'ES256', 'ES384', 'ES512', 'EdDSA'];
const MAX_BODY = 4 * 1024 * 1024;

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

const notServed = (tool: string, writes: boolean) =>
  new McpError(ErrorCode.InvalidParams, `${tool} is not served by the gateway, which only offers the tools that read${writes ? ', and a few that write' : ''}.`);

/** A write the gateway did not make, and why; what comes after is for the client to read. */
const notDone = (why: string, ...more: string[]): CallToolResult => ({ content: [`Nothing was done: ${why}`, ...more].map((text) => ({ type: 'text', text })), isError: true });
/** A write that no one can say was made. */
const perhapsDone = (why: string): CallToolResult => ({ content: [{ type: 'text', text: `It may have been done: ${why}. Look before you try again.` }], isError: true });

/** A call of a tool that writes, or of its preview. */
interface WriteCall extends GatewayWrite {
  /** the name the client gave */
  asked: string;
  /** the arguments this tool takes here */
  takes: string[];
  args: Record<string, unknown>;
  /** whether it still stands: it waits for its turn, and its client may cancel it, or lose the right to write, meanwhile */
  stands: () => Promise<boolean>;
}

/** The shared Twake Chat server, where it listens and the token it takes. */
export type ChatServer = Endpoint & { token: string };

/**
 * One server, reached on first use and let go when idle: a child started as `run` starts it, or the shared Twake Chat
 * server, joined as `run chat` joins it.
 */
class Upstream {
  private client: Promise<Client> | undefined;
  /** counts the connections: only the latest one forgets the client as it closes */
  private generation = 0;
  /** every tool it lists, those the gateway does not serve included */
  private tools: Tool[] | undefined;
  /** the tools it said last, kept once it is let go */
  private known: Tool[] | undefined;
  private idle: NodeJS.Timeout | undefined;
  /** the requests running now */
  private running = 0;
  private stderr = '';
  /** the end of the last write asked: the next one waits for it */
  private writing: Promise<unknown> = Promise.resolve();
  /** says yes or no to the question of the write that runs now, once */
  private approve: ((question: string) => Promise<boolean>) | undefined;

  constructor(
    private readonly service: ServiceId,
    private readonly reach: () => Promise<UpstreamCommand | ChatServer>,
    private readonly version: string,
    private readonly idleMs: number,
    private readonly callMs: number,
  ) {}

  private stdio({ command, args, env }: UpstreamCommand): StdioClientTransport {
    const transport = new StdioClientTransport({ command, args, env: { ...env, ...gatewayApproval(this.service) }, stderr: 'pipe' });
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
    const asks = GATEWAY_WRITES[this.service] !== undefined;
    const client = new Client({ name: 'mcp-twake-ai-gateway', version: this.version }, { capabilities: asks ? { elicitation: {} } : {} });
    if (asks) {
      client.setRequestHandler(ElicitRequestSchema, async ({ params }) => {
        const approve = this.approve;
        this.approve = undefined;
        // no write runs, or it was already answered: nobody is there to say yes
        if (!approve) return { action: 'cancel' };
        return (await approve(params.message)) ? { action: 'accept', content: {} } : { action: 'decline' };
      });
    }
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

  /** Every tool it lists: `servedTools` says which ones a client sees. */
  async listedTools(): Promise<Tool[]> {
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
      this.tools = all;
      this.known = all;
      return all;
    });
  }

  /**
   * Its tools, as it said them last: listing them starts nothing, a call to one of them does. A server that has not said
   * them yet is asked, and goes on starting when it takes longer than `limitMs`.
   */
  async knownTools(limitMs: number): Promise<Tool[]> {
    if (this.known) return this.known;
    let limit: NodeJS.Timeout | undefined;
    const late = new Promise<never>((_, reject) => {
      limit = setTimeout(() => reject(new Error(`${CATALOG[this.service].name} did not list its tools within ${limitMs / 1000} s`)), limitMs);
    });
    try {
      return await Promise.race([this.listedTools(), late]);
    } finally {
      clearTimeout(limit);
    }
  }

  /** The gateway checks the name itself: a server is never asked to run a tool its client does not see. */
  async servedTool(name: string, writes: boolean): Promise<Tool> {
    const served = servedTools(this.service, await this.listedTools(), writes).find((tool) => tool.name === name);
    if (!served) throw notServed(name, writes);
    return served;
  }

  private async run(client: Client, name: string, args: Record<string, unknown> | undefined): Promise<CallToolResult> {
    return (await client.callTool({ name, arguments: args }, undefined, { timeout: this.callMs, resetTimeoutOnProgress: true })) as CallToolResult;
  }

  /** A tool that reads. */
  async call(name: string, args: Record<string, unknown> | undefined): Promise<CallToolResult> {
    return this.request(async () => {
      await this.servedTool(name, false);
      const run = async () => this.run(await this.connect(), name, args);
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

  /**
   * A tool that writes, or its preview, for a client that may write here. One at a time: the server does not say which
   * call its question is about. Never made again by itself: the server may have done it before it went away.
   */
  async write(call: WriteCall): Promise<CallToolResult> {
    // passed on, the server could drop them without a word, or do more than the user is shown
    const others = Object.keys(call.args).filter((name) => !call.takes.includes(name));
    if (others.length > 0) return notDone(`through the gateway, ${call.asked} does not take ${others.map((name) => JSON.stringify(name)).join(', ')}. Call it again without.`);
    const { preview, ...args } = call.args;
    if (call.how === 'after-preview' && typeof preview !== 'string') {
      return notDone(`call ${previewName(call.asked, call.tool)} with these same arguments first, then ${call.asked} with its answer as \`preview\`.`);
    }
    const turn = this.writing.then(() => this.request(() => this.writeNow(call, args, preview as string)));
    this.writing = turn.catch(() => undefined);
    return turn;
  }

  private async writeNow({ tool, how, stands }: WriteCall, args: Record<string, unknown>, preview: string): Promise<CallToolResult> {
    const client = await this.connect();
    const server = CATALOG[this.service].name;
    // the server takes any folder as a label, the Trash included
    if (tool === 'add_label') {
      const folders = await this.folders(client);
      if (!folders) return notDone(`${server} did not list the folders. Try again.`);
      if (!folders.some((folder) => folder.id === args.mailboxId && isOwnFolder(folder))) {
        return notDone(`${JSON.stringify(args.mailboxId)} is not the id of a folder the user made, and only those are labels here. Take one that \`list_mailboxes\` gives.`);
      }
    }
    const stopped = () => notDone('while it waited, this call was cancelled, or its client lost the right to write.');
    if (!(await stands())) return stopped();
    let question: string | undefined;
    let accepted = false;
    this.approve = async (message) => {
      question = previewText(message, args);
      return (accepted = how === 'after-preview' && samePreview(question, preview) && (await stands()));
    };
    try {
      const result = await this.run(client, tool, args).finally(() => (this.approve = undefined));
      if (how === 'direct' || accepted) return result;
      // no question: an error the server found first, or a write it did not ask for
      if (question === undefined) return result.isError ? result : perhapsDone(`${server} did not ask first`);
      if (how === 'preview') return { content: [{ type: 'text', text: question }] };
      if (samePreview(question, preview)) return stopped();
      return notDone('`preview` is not what this call would do now, which follows. Show it to the user, and call again with it only if they agree.', question);
    } catch (error) {
      // still at work, it could ask later, and its question be taken for the one of the next write
      if (error instanceof McpError && error.code === Number(ErrorCode.RequestTimeout)) await this.close();
      const why = (error as Error).message;
      return how !== 'direct' && !accepted ? notDone(`${server} did not answer (${why}). Try again.`) : perhapsDone(`${server} did not say so (${why})`);
    }
  }

  /** The folders of the user's email, as its server lists them; undefined when it does not. */
  private async folders(client: Client): Promise<Folder[] | undefined> {
    try {
      const { content, isError } = await this.run(client, 'list_mailboxes', {});
      return isError || content[0]?.type !== 'text' ? undefined : (JSON.parse(content[0].text) as Folder[]);
    } catch {
      return undefined;
    }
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
  /** the list of every service's tools waits this long for each (default 15 s: cedar gives up on a list after 20) */
  listMs?: number;
  /** a call waits this long for its server (default 2 min) */
  callMs?: number;
}

/** What a path of the gateway serves: one service, or every service its client may use. */
type Address = ServiceId | typeof EVERY_SERVICE;

const isAddress = (path: string): path is Address => path === EVERY_SERVICE || isServiceId(path);
const titleOf = (address: Address): string => (address === EVERY_SERVICE ? 'Twake.ai' : CATALOG[address].name);

/** The service and its tool behind a name asked at an address: at the one of every service, `mail_get_email` is Mail's `get_email`. */
function toolBehind(address: Address, asked: string): { service: ServiceId; name: string } | undefined {
  if (address !== EVERY_SERVICE) return { service: address, name: asked };
  const service = SERVICE_IDS.find((id) => asked.startsWith(`${id}_`));
  return service && { service, name: asked.slice(service.length + 1) };
}

interface Session {
  transport: StreamableHTTPServerTransport;
  server: Server;
  address: Address;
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
    if (!found) {
      found = new Upstream(service, () => options.reach(service), options.version, options.idleMs ?? 600_000, options.callMs ?? 120_000);
      upstreams.set(service, found);
    }
    return found;
  };
  const sessions = new Map<string, Session>();
  const log = (line: string) => options.journal?.(line);
  let port = options.port;
  const hosts = () => [`127.0.0.1:${port}`, `localhost:${port}`];
  const json = (res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}) =>
    void res.writeHead(status, { 'content-type': 'application/json', ...headers }).end(JSON.stringify(body));
  const metadataUrl = (host: string, address: Address) => `http://${host}/.well-known/oauth-protected-resource/${address}`;
  const challenge = (host: string, address: Address, error?: string) =>
    `Bearer ${error ? `error="${error}", ` : ''}scope="${GATEWAY_SCOPES.join(' ')}", resource_metadata="${metadataUrl(host, address)}"`;

  /** Read at each request and at each call: `gateway allow` and `remove` apply to a session that is open. */
  const rightsOf = async (clientId: string): Promise<GatewayClient> => (await options.clients())[clientId] ?? { services: [] };
  /**
   * What to tell a client that may not use an address, once the journal has it. What to run names what the client has
   * too: `gateway allow` replaces it.
   */
  const refuse = (clientId: string, address: Address, has: GatewayClient): string => {
    log(`gateway refused ${clientId} for ${address}: not allowed`);
    const write = mayWriteTo(has);
    return address === EVERY_SERVICE
      ? `${clientId} may not use the gateway: run \`mcp-twake-ai gateway allow ${clientId}\` for every service, or add \`--services mail,dav\` for some of them`
      : `${clientId} may not use ${address}: run \`mcp-twake-ai gateway allow ${clientId} --services ${[...has.services, address].join(',')}${write.length > 0 ? ` --write ${write.join(',')}` : ''}\``;
  };

  /**
   * The tools of every service the client may use, each named after its service: Chat and Space both have a `get_unread`.
   * A service that cannot say its tools does not take the others away: the journal says which one is missing, and why.
   */
  const everyTool = async (clientId: string): Promise<Tool[]> => {
    const client = await rightsOf(clientId);
    const { services } = client;
    const lists = await Promise.allSettled(services.map((service) => upstream(service).knownTools(options.listMs ?? 15_000)));
    const tools: Tool[] = [];
    const missing: string[] = [];
    for (const [i, service] of services.entries()) {
      const list = lists[i];
      if (list.status === 'fulfilled') {
        tools.push(...servedTools(service, list.value, mayWriteTo(client).includes(service), `${service}_`));
      } else {
        const why = (list.reason as Error).message;
        log(`gateway ${clientId} ${service} → tools not listed: ${why}`);
        missing.push(`${service}: ${why}`);
      }
    }
    // none at all is a failure: an empty list would only say there is nothing to use
    if (missing.length > 0 && missing.length === services.length) throw new McpError(ErrorCode.InternalError, missing.join('; '));
    return tools;
  };

  /** `writes`: whether its client may write at this address as it opens; its rights are read again at each request. */
  const newSession = (address: Address, clientId: string, writes: boolean): { server: Server; transport: StreamableHTTPServerTransport } => {
    const rules = writes
      ? 'the tools that read, and a few that write. A tool that takes `preview` first needs the answer of its preview tool, for the same arguments: the user approves both together.'
      : 'read-only: the tools that change something are not served here.';
    const server = new Server(
      { name: `mcp-twake-ai gateway: ${titleOf(address)}`, version: options.version },
      { capabilities: { tools: {} }, instructions: `${titleOf(address)}, ${rules}` },
    );
    server.setRequestHandler(ListToolsRequestSchema, async () => {
      if (address === EVERY_SERVICE) return { tools: await everyTool(clientId) };
      return { tools: servedTools(address, await upstream(address).listedTools(), mayWriteTo(await rightsOf(clientId)).includes(address)) };
    });
    server.setRequestHandler(CallToolRequestSchema, async (request, { signal }) => {
      const started = Date.now();
      const asked = request.params.name;
      const behind = toolBehind(address, asked);
      if (!behind) {
        log(`gateway refused ${clientId} for ${asked}: no such tool`);
        throw new McpError(ErrorCode.InvalidParams, `${asked} is not a tool of this address, where each one is named after its service, as in mail_search_emails.`);
      }
      const { service, name } = behind;
      const allowed = await rightsOf(clientId);
      if (!allowed.services.includes(service)) throw new McpError(ErrorCode.InvalidParams, refuse(clientId, service, allowed));
      options.called?.(clientId, service);
      try {
        const writes = mayWriteTo(allowed).includes(service);
        const { inputSchema } = await upstream(service).servedTool(name, writes);
        try {
          await options.session?.(service);
        } catch (error) {
          log(`gateway ${clientId} ${service} ${name} → no session (${Date.now() - started} ms)`);
          return { content: [{ type: 'text', text: (error as Error).message }], isError: true };
        }
        const args = request.params.arguments;
        const write = writes ? gatewayWrite(service, name) : undefined;
        // a session that closes cancels its calls too
        const stands = async () => !signal.aborted && mayWriteTo(await rightsOf(clientId)).includes(service);
        const result = await (write
          ? upstream(service).write({ ...write, asked, takes: Object.keys(inputSchema.properties ?? {}), args: args ?? {}, stands })
          : upstream(service).call(name, args));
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
      onsessioninitialized: (id) => void sessions.set(id, { transport, server, address, clientId, last: Date.now() }),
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
      if (!isAddress(meta[1])) return json(res, 404, { error: 'no such service' });
      if (req.method !== 'GET') return void res.writeHead(405, { allow: 'GET' }).end();
      // RFC 9728: what the client must bring, and from whom
      return json(res, 200, {
        resource: `http://${host}/${meta[1]}`,
        authorization_servers: [(await options.account()).issuer],
        scopes_supported: GATEWAY_SCOPES,
        bearer_methods_supported: ['header'],
        resource_name: `${titleOf(meta[1])}, through mcp-twake-ai`,
      });
    }
    const route = /^\/([a-z]+)$/.exec(path);
    if (!route || !isAddress(route[1])) return json(res, 404, { error: 'no such service' });
    const address = route[1];
    // RFC 6750: the scheme's case does not matter
    const bearer = /^bearer +(\S+)\s*$/i.exec(String(req.headers.authorization ?? ''));
    if (!bearer) {
      return json(res, 401, { error: 'unauthorized' }, { 'www-authenticate': challenge(host, address) });
    }
    const checked = await checkToken(bearer[1], await options.account(), options.keys);
    if ('refused' in checked) {
      log(`gateway refused a token for ${address}: ${checked.refused}`);
      return json(res, 401, { error: 'invalid_token' }, { 'www-authenticate': challenge(host, address, 'invalid_token') });
    }
    const allowed = await rightsOf(checked.clientId);
    if (address === EVERY_SERVICE ? allowed.services.length === 0 : !allowed.services.includes(address)) {
      return json(res, 403, { error: refuse(checked.clientId, address, allowed) });
    }
    const sid = req.headers['mcp-session-id'];
    const sessionId = Array.isArray(sid) ? sid[0] : sid;
    try {
      if (sessionId) {
        const session = sessions.get(sessionId);
        // a session is its client's: another client's token does not open it, nor does another address
        if (!session || session.clientId !== checked.clientId || session.address !== address) {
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
      const writable = mayWriteTo(allowed);
      const { server, transport } = newSession(address, checked.clientId, address === EVERY_SERVICE ? writable.length > 0 : writable.includes(address));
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
