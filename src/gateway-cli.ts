/** `mcp-twake-ai gateway stop|allow|remove|serve` (linagora/mcp-twake-ai#49). */
import { randomBytes } from 'node:crypto';
import { parseArgs } from 'node:util';
import { getToken, type BrokerDeps, type ServiceId } from './broker.js';
import { serviceEnv, type CatalogContext } from './catalog.js';
import { loadConfig, type TwakeAiConfig } from './config.js';
import { TwakeAiError } from './errors.js';
import {
  allowGatewayClient,
  checkClientId,
  DEFAULT_GATEWAY_PORT,
  GATEWAY_AUDIENCE,
  GATEWAY_SERVICES,
  gatewayStateFile,
  isGatewayService,
  loadGatewayClients,
  recordGatewayState,
  removeGatewayClient,
  stopGateway,
  type GatewayStateRecorder,
} from './gateway-clients.js';
import type { GatewayAccount } from './gateway.js';
import { entryPoint } from './installer.js';
import { journal } from './journal.js';
import type { AppPaths } from './paths.js';

export const GATEWAY_USAGE = `  mcp-twake-ai gateway stop
  mcp-twake-ai gateway allow <client_id> [--services <list>] [--port <port>]
  mcp-twake-ai gateway remove <client_id>
  mcp-twake-ai gateway serve [--port <port>]
`;

export interface GatewayCliDeps {
  paths: AppPaths;
  env: NodeJS.ProcessEnv;
  fetch: typeof fetch;
  nodePath: string;
  version: string;
  context: (config: TwakeAiConfig) => CatalogContext;
  /** the broker of the account, which tells whether a service can still get a token */
  broker: (config: TwakeAiConfig) => Promise<BrokerDeps>;
  stdout(text: string): void;
  stderr(text: string): void;
  /** resolves when the gateway must stop (a signal) */
  stopped?: () => Promise<void>;
}

function usage(message: string): TwakeAiError {
  return new TwakeAiError('usage', `${message}\n\nusage:\n${GATEWAY_USAGE}`);
}

function parse(args: string[], options: NonNullable<NonNullable<Parameters<typeof parseArgs>[0]>['options']>) {
  try {
    return parseArgs({ args, options, allowPositionals: true, strict: true });
  } catch (error) {
    throw usage((error as Error).message);
  }
}

/** The options of a subcommand that takes no name. */
function parseAlone(args: string[], options: NonNullable<NonNullable<Parameters<typeof parseArgs>[0]>['options']> = {}) {
  const parsed = parse(args, options);
  if (parsed.positionals.length > 0) throw usage(`Unexpected ${parsed.positionals.join(' ')}.`);
  return parsed.values;
}

function port(value: unknown): number {
  if (value === undefined) return DEFAULT_GATEWAY_PORT;
  const n = Number(value);
  if (!Number.isInteger(n) || n < 1 || n > 65_535) throw usage(`--port takes a port number, not ${JSON.stringify(value)}.`);
  return n;
}

function services(list: string | undefined): ServiceId[] {
  if (list === undefined) return [...GATEWAY_SERVICES];
  const wanted = list.split(',').map((s) => s.trim()).filter(Boolean);
  const unknown = wanted.filter((s) => !isGatewayService(s));
  if (wanted.length === 0 || unknown.length > 0) throw usage(`--services takes some of ${GATEWAY_SERVICES.join(', ')}${unknown.length ? `, not ${unknown.join(', ')}` : ''}.`);
  return [...new Set(wanted)] as ServiceId[];
}

const signalled = () =>
  new Promise<void>((resolve) => {
    for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) process.once(signal, () => resolve());
  });

export async function gatewayCommand(args: string[], d: GatewayCliDeps): Promise<number> {
  const [sub, ...rest] = args;
  switch (sub) {
    case 'stop': {
      parseAlone(rest);
      d.stdout((await stopGateway(d.paths, d.fetch)) === 'stopped' ? 'The gateway is stopped.\n' : 'The gateway was not running.\n');
      return 0;
    }
    case 'allow': {
      const { positionals, values } = parse(rest, { services: { type: 'string' }, port: { type: 'string' } });
      const [clientId, ...extra] = positionals;
      if (!clientId || extra.length > 0) throw usage('Name one client id.');
      // every option is checked before the list changes
      const given = services(values.services as string | undefined);
      const at = port(values.port);
      await allowGatewayClient(d.paths, checkClientId(clientId), given);
      d.stdout(`${clientId} may use ${given.join(', ')} through the gateway:\n${given.map((s) => `  http://127.0.0.1:${at}/${s}\n`).join('')}`);
      d.stderr(`Its tokens must carry the audience ${GATEWAY_AUDIENCE} and the email claim: set both on the client at the identity provider.\n`);
      return 0;
    }
    case 'remove': {
      const { positionals } = parse(rest, {});
      const [clientId, ...extra] = positionals;
      if (!clientId || extra.length > 0) throw usage('Name one client id.');
      d.stdout((await removeGatewayClient(d.paths, clientId)) ? `${clientId} can no longer use the gateway.\n` : `${clientId} was not allowed.\n`);
      return 0;
    }
    case 'serve': {
      const values = parseAlone(rest, { port: { type: 'string' } });
      const config = await loadConfig(d.paths);
      if (!config) throw new TwakeAiError('login_required', 'mcp-twake-ai is not set up on this computer: run `mcp-twake-ai login --email <address>`.');
      // the account signed in now, read at each request: `login` to another account needs no `logout` first
      const account = async (): Promise<GatewayAccount> => {
        const current = await loadConfig(d.paths);
        if (!current) throw new TwakeAiError('login_required', 'mcp-twake-ai is no longer signed in on this computer: run `mcp-twake-ai login`.');
        return { issuer: current.environment.oidc.issuer, email: current.email };
      };
      // the server, the SDK and jose are loaded here only: every other command, `token` first, starts without them
      const { issuerKeys, startGateway } = await import('./gateway.js');
      const own = Object.fromEntries(Object.entries(d.env).filter((entry): entry is [string, string] => entry[1] !== undefined));
      const broker = await d.broker(config);
      // drawn at each start, kept in the state file only: what stops this gateway through its route
      const control = randomBytes(32).toString('hex');
      let stopAsked!: () => void;
      const askedToStop = new Promise<void>((resolve) => (stopAsked = resolve));
      // written once the gateway listens: status must not show one that could not start
      let state: GatewayStateRecorder | undefined;
      const gateway = await startGateway({
        port: port(values.port),
        account,
        keys: issuerKeys(config.environment.oidc.issuer),
        clients: () => loadGatewayClients(d.paths),
        // each server as `run` starts it, for the agent `gateway`; what this process's environment sets wins, as in `run`
        command: async (service) => ({ command: d.nodePath, args: [await entryPoint(d.paths, service)], env: { ...serviceEnv(service, 'gateway', d.context(config)), ...own } }),
        version: d.version,
        journal: (line) => void journal(d.paths, line),
        // the token the server would ask for, from the cache or renewed under the lock it shares with the servers
        session: async (service) => void (await getToken(service, broker)),
        called: (clientId, service) => state?.called(clientId, service, new Date()),
        control: { token: control, stop: () => stopAsked() },
      });
      try {
        state = await recordGatewayState(d.paths, gateway.port, new Date(), { pid: process.pid, control });
      } catch (error) {
        // its token unwritten, neither `gateway stop` nor `logout` could stop it
        await gateway.close();
        throw new TwakeAiError('unavailable', `The gateway cannot write ${gatewayStateFile(d.paths)} (${(error as Error).message}): it does not start, since nothing could stop it.`);
      }
      d.stderr(`mcp-twake-ai gateway: ${GATEWAY_SERVICES.map((s) => `${gateway.url}/${s}`).join(', ')}\n`);
      await Promise.race([(d.stopped ?? signalled)(), askedToStop]);
      await gateway.close();
      await state.written();
      return 0;
    }
    default:
      throw usage(sub === undefined ? 'Say what to do.' : `Unknown ${JSON.stringify(sub)}.`);
  }
}
