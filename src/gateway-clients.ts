/**
 * The clients allowed through the gateway (linagora/mcp-twake-ai#49), and what every command needs to know of it. Light
 * on purpose: `status`, `logout` and `uninstall` read it, while the gateway's server is loaded by `gateway serve` only.
 */
import { join } from 'node:path';
import { z } from 'zod';
import { SERVICE_IDS, type ServiceId } from './broker.js';
import { TwakeAiError } from './errors.js';
import { readPrivateJson, writePrivateFile } from './files.js';
import type { AppPaths } from './paths.js';

/** The audience a client's tokens carry for the gateway: an "additional audience" of its client at the identity provider. */
export const GATEWAY_AUDIENCE = 'twake-ai-gateway';
export const DEFAULT_GATEWAY_PORT = 8790;
/** The scopes a client asks for: the email claim tells the gateway whose token it is. */
export const GATEWAY_SCOPES = ['openid', 'email'];
/** Twake Chat joins later, as the agent `gateway` of the shared server (#49). */
export const GATEWAY_SERVICES = SERVICE_IDS.filter((service) => service !== 'chat');
const CLIENT_ID = /^[A-Za-z0-9._:@-]{1,128}$/;

export function isGatewayService(value: string): value is ServiceId {
  return (GATEWAY_SERVICES as string[]).includes(value);
}

export function isClientId(value: string): boolean {
  return CLIENT_ID.test(value);
}

// --- the clients the user allowed (gateway.json: no secret, client ids and their services) ---

const ClientsFileSchema = z.object({
  version: z.literal(1),
  clients: z.record(z.string(), z.object({ services: z.array(z.enum(SERVICE_IDS)) })),
});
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

export async function allowGatewayClient(paths: AppPaths, clientId: string, services: ServiceId[]): Promise<void> {
  const clients = await loadGatewayClients(paths);
  clients[checkClientId(clientId)] = { services };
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

// --- what the gateway says of itself, for `status` (gateway-state.json, in the state folder) ---

const StateFileSchema = z.object({
  version: z.literal(1),
  port: z.number().int(),
  startedAt: z.string(),
  calls: z.record(z.string(), z.object({ at: z.string(), service: z.enum(SERVICE_IDS) })),
});
export type GatewayState = z.infer<typeof StateFileSchema>;

export const gatewayStateFile = (paths: AppPaths) => join(paths.stateDir, 'gateway-state.json');

/** Undefined when no gateway ran here, or its file cannot be read: it only informs `status`. */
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

/** Kept by `gateway serve`: where it listens and since when, then the last call of each client, one write at a time. */
export async function recordGatewayState(paths: AppPaths, port: number, startedAt: Date): Promise<GatewayStateRecorder> {
  const state: GatewayState = { version: 1, port, startedAt: startedAt.toISOString(), calls: (await readGatewayState(paths))?.calls ?? {} };
  let writing = Promise.resolve();
  const save = () => {
    const text = `${JSON.stringify(state, null, 2)}\n`;
    // a write that fails costs status a line, never a call
    writing = writing.then(() => writePrivateFile(gatewayStateFile(paths), text)).catch(() => undefined);
  };
  save();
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
