/**
 * The clients allowed through the gateway (linagora/mcp-twake-ai#49), and what every command needs to know of it. Light
 * on purpose: `status`, `logout` and `uninstall` read it, while the gateway's server is loaded by `gateway serve` only.
 */
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';
import { SERVICE_IDS, type ServiceId } from './broker.js';
import { TwakeAiError } from './errors.js';
import { readPrivateJson, writePrivateFile } from './files.js';
import { WRITABLE_SERVICES } from './gateway-writes.js';
import type { AppPaths } from './paths.js';

/** The audience a client's tokens carry for the gateway: an "additional audience" of its client at the identity provider. */
export const GATEWAY_AUDIENCE = 'twake-ai-gateway';
export const DEFAULT_GATEWAY_PORT = 8790;
/** The path that serves every service a client may use, at one address; each service also has its own, named after it. */
export const EVERY_SERVICE = 'mcp';
/** The scopes a client asks for: the email claim tells the gateway whose token it is. */
export const GATEWAY_SCOPES = ['openid', 'email'];
/** The agent the gateway is to Twake Chat: its own device, signed in with `login --chat --agent gateway`. */
export const GATEWAY_AGENT = 'gateway';
const CLIENT_ID = /^[A-Za-z0-9._:@-]{1,128}$/;

export function isClientId(value: string): boolean {
  return CLIENT_ID.test(value);
}

// --- the clients the user allowed (gateway.json: no secret, client ids and their services) ---

const ClientSchema = z.object({
  services: z.array(z.enum(SERVICE_IDS)),
  /** where it may write too (#75); an mcp-twake-ai from before that leaves it out, and only lets the client read */
  write: z.array(z.enum(SERVICE_IDS)).optional(),
});
const ClientsFileSchema = z.object({ version: z.literal(1), clients: z.record(z.string(), ClientSchema) });
export type GatewayClient = z.infer<typeof ClientSchema>;
export type GatewayClients = z.infer<typeof ClientsFileSchema>['clients'];

export const gatewayFile = (paths: AppPaths) => join(paths.configDir, 'gateway.json');

export async function loadGatewayClients(paths: AppPaths): Promise<GatewayClients> {
  const raw = await readPrivateJson(gatewayFile(paths));
  if (raw === undefined) return {};
  const parsed = ClientsFileSchema.safeParse(raw);
  if (!parsed.success) throw new TwakeAiError('damaged_file', `${gatewayFile(paths)} is damaged: delete it, then allow each client again with \`mcp-twake-ai gateway allow <client_id>\`.`);
  return parsed.data.clients;
}

async function saveGatewayClients(paths: AppPaths, clients: GatewayClients): Promise<void> {
  await writePrivateFile(gatewayFile(paths), `${JSON.stringify({ version: 1, clients }, null, 2)}\n`);
}

export function checkClientId(clientId: string): string {
  if (!isClientId(clientId)) throw new TwakeAiError('usage', `${JSON.stringify(clientId)} is not a client id (letters, digits and . _ : @ -, 128 at most).`);
  return clientId;
}

/** Among these services, those this client may write to: never one it may not use, nor one where nothing writes. */
export function mayWriteTo(client: GatewayClient | undefined, services: ServiceId[] = client?.services ?? []): ServiceId[] {
  return (client?.write ?? []).filter((service) => services.includes(service) && WRITABLE_SERVICES.includes(service));
}

/** Replaces what this client may use, its right to write included: none unless `write` names services. */
export async function allowGatewayClient(paths: AppPaths, clientId: string, services: ServiceId[], write: ServiceId[] = []): Promise<void> {
  const clients = await loadGatewayClients(paths);
  clients[checkClientId(clientId)] = { services, ...(write.length > 0 ? { write } : {}) };
  await saveGatewayClients(paths, clients);
}

/** False when the client was not allowed. */
export async function removeGatewayClient(paths: AppPaths, clientId: string): Promise<boolean> {
  const clients = await loadGatewayClients(paths);
  if (!(clientId in clients)) return false;
  delete clients[clientId];
  await saveGatewayClients(paths, clients);
  return true;
}

// --- what the gateway says of itself, for `status` and to be stopped (gateway-state.json, in the state folder) ---

const StateFileSchema = z.object({
  version: z.literal(1),
  port: z.number().int(),
  startedAt: z.string(),
  pid: z.number().int().optional(),
  /** drawn at each start: what `gateway stop` and `logout` show the control route */
  control: z.string().optional(),
  calls: z.record(z.string(), z.object({ at: z.string(), service: z.enum(SERVICE_IDS) })),
});
export type GatewayState = z.infer<typeof StateFileSchema>;

export const gatewayStateFile = (paths: AppPaths) => join(paths.stateDir, 'gateway-state.json');

/** What the supervisor and the gateway say, on macOS and Windows (on Linux, the journal of systemd keeps it). */
export const gatewayLog = (paths: AppPaths) => join(paths.stateDir, 'gateway.log');

/** When the gateway was last asked to stop: a supervisor started before then does not start it again. */
export const gatewayStopFile = (paths: AppPaths) => join(paths.stateDir, 'gateway-stop');

/** Whether the gateway was asked to stop after `since` (ms): its supervisor then ends rather than start it again. */
export async function stopAskedSince(paths: AppPaths, since: number): Promise<boolean> {
  const asked = Date.parse((await readFile(gatewayStopFile(paths), 'utf8').catch(() => '')).trim());
  return asked > since;
}

/** Undefined when no gateway ran here, or its file cannot be read: no gateway to show, nor to stop. */
export async function readGatewayState(paths: AppPaths): Promise<GatewayState | undefined> {
  try {
    const parsed = StateFileSchema.safeParse(await readPrivateJson(gatewayStateFile(paths)));
    return parsed.success ? parsed.data : undefined;
  } catch {
    return undefined;
  }
}

export interface GatewayStateRecorder {
  called(clientId: string, service: ServiceId, at: Date): void;
  /** resolves once what was recorded is written */
  written(): Promise<void>;
}

/**
 * Kept by `gateway serve`: where it listens, since when, its control token, then the last call of each client, one
 * write at a time. The file is readable by the account only (0600), for the token in it. Rejects when the first write
 * fails: nothing could stop that gateway.
 */
export async function recordGatewayState(paths: AppPaths, port: number, startedAt: Date, run: { pid?: number; control?: string } = {}): Promise<GatewayStateRecorder> {
  const state: GatewayState = { version: 1, port, startedAt: startedAt.toISOString(), ...run, calls: (await readGatewayState(paths))?.calls ?? {} };
  const text = () => `${JSON.stringify(state, null, 2)}\n`;
  await writePrivateFile(gatewayStateFile(paths), text());
  let writing = Promise.resolve();
  const save = () => {
    const next = text();
    // a later write that fails costs status a line, never a call
    writing = writing.then(() => writePrivateFile(gatewayStateFile(paths), next)).catch(() => undefined);
  };
  return {
    called(clientId, service, at) {
      state.calls[clientId] = { at: at.toISOString(), service };
      save();
    },
    written: () => writing,
  };
}

/** Whether a gateway of mcp-twake-ai answers at this address: its metadata, which needs no token. */
export async function gatewayAnswers(url: string, fetchFn: typeof fetch): Promise<boolean> {
  try {
    const answer = await fetchFn(`${url}/.well-known/oauth-protected-resource/mail`, { signal: AbortSignal.timeout(2_000) });
    if (!answer.ok) return false;
    const body = (await answer.json()) as { resource_name?: unknown };
    return typeof body.resource_name === 'string' && body.resource_name.includes('mcp-twake-ai');
  } catch {
    return false;
  }
}

/**
 * Asks this account's gateway to stop, by its route and the token it drew at start, never by a pid: 'stopped' once it
 * answers no more. A gateway that refuses is another one than this account's, or one that has just started and not yet
 * written its token: asked again once.
 */
export async function stopGateway(paths: AppPaths, fetchFn: typeof fetch, timeoutMs = 10_000): Promise<'stopped' | 'not running'> {
  // first for its supervisor, which may be waiting to start it again after a crash: nothing answers it meanwhile
  await writePrivateFile(gatewayStopFile(paths), `${new Date().toISOString()}\n`);
  const first = await readGatewayState(paths);
  if (!first) return 'not running';
  const url = `http://127.0.0.1:${first.port}`;
  if (!(await gatewayAnswers(url, fetchFn))) return 'not running';
  const ask = async (state: GatewayState | undefined) => {
    if (!state?.control || state.port !== first.port) return undefined;
    return fetchFn(`${url}/control/stop`, { method: 'POST', headers: { authorization: `Bearer ${state.control}` }, signal: AbortSignal.timeout(5_000) }).catch(() => undefined);
  };
  let asked = await ask(first);
  if (asked?.status !== 202) {
    await new Promise((resolve) => setTimeout(resolve, 500));
    // its service manager may be stopping it at this very moment
    if (!(await gatewayAnswers(url, fetchFn))) return 'stopped';
    asked = await ask(await readGatewayState(paths));
  }
  if (asked?.status !== 202) throw new TwakeAiError('unavailable', `The gateway at ${url} did not agree to stop${asked ? ` (${asked.status})` : ''}: it is not this account's, or not of this version.`);
  const until = Date.now() + timeoutMs;
  while (Date.now() < until) {
    if (!(await gatewayAnswers(url, fetchFn))) return 'stopped';
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  throw new TwakeAiError('unavailable', `The gateway at ${url} still answers ${timeoutMs / 1000} s after it agreed to stop.`);
}
