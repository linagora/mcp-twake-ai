/** `mcp-twake-ai gateway` (linagora/mcp-twake-ai#49): its service, the clients it lets in, and the gateway itself. */
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { rm } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { parseArgs } from 'node:util';
import { getToken, SERVICE_IDS, type BrokerDeps, type ServiceId } from './broker.js';
import { serviceEnv, type CatalogContext } from './catalog.js';
import { loadConfig, type TwakeAiConfig } from './config.js';
import { TwakeAiError } from './errors.js';
import { defaultServices } from './exporter.js';
import {
  allowGatewayClient,
  checkClientId,
  DEFAULT_GATEWAY_PORT,
  EVERY_SERVICE,
  GATEWAY_AGENT,
  GATEWAY_AUDIENCE,
  gatewayAnswers,
  gatewayStateFile,
  gatewayStopFile,
  loadGatewayClients,
  mayWriteTo,
  readGatewayState,
  recordGatewayState,
  removeGatewayClient,
  stopAskedSince,
  stopGateway,
  type GatewayStateRecorder,
} from './gateway-clients.js';
import { installService, startService, supervise, uninstallService, whereItSays, type ServiceDeps, type ServicePlace } from './gateway-service.js';
import { WRITABLE_SERVICES, writeTools } from './gateway-writes.js';
import type { ChatServer, GatewayAccount, UpstreamCommand } from './gateway.js';
import { entryPoint } from './installer.js';
import { journal } from './journal.js';
import type { AppPaths } from './paths.js';
import type { FileRunner } from './run-file.js';
import { enterSharedChat, sharedChatDeps, sharedHttpLevel } from './shared-chat.js';

export const GATEWAY_USAGE = `  mcp-twake-ai gateway install [--port <port>]
  mcp-twake-ai gateway uninstall
  mcp-twake-ai gateway start [--port <port>] [--no-wait]
  mcp-twake-ai gateway stop
  mcp-twake-ai gateway allow <client_id> [--services <list>] [--write <list>] [--port <port>]
  mcp-twake-ai gateway remove <client_id>
  mcp-twake-ai gateway serve [--port <port>]
`;

export interface GatewayCliDeps {
  paths: AppPaths;
  env: NodeJS.ProcessEnv;
  platform: NodeJS.Platform;
  home: string;
  fetch: typeof fetch;
  nodePath: string;
  /** node options put before cliPath when the gateway starts mcp-twake-ai again (tests: --import tsx) */
  nodeArgs: string[];
  /** the command running now: the supervisor starts `gateway serve` with it */
  cliPath: string;
  /** mcp-twake-ai's command at a path that lasts, for the service: installed into the private prefix when run through npx */
  serviceCli(): Promise<string>;
  /** installs the servers of these services as `setup` does for the agents: those missing, at another version, or installed by another mcp-twake-ai */
  installServers(services: ServiceId[]): Promise<void>;
  /** launchctl, systemctl, reg */
  run: FileRunner;
  uid: number;
  detach(command: string, args: string[], log: string): Promise<void>;
  version: string;
  context: (config: TwakeAiConfig) => CatalogContext;
  /** the broker of the account, which tells whether a service can still get a token */
  broker: (config: TwakeAiConfig) => Promise<BrokerDeps>;
  /** connects Twake Chat for an agent, as `login --chat --agent` does */
  connectChat(agent: string): Promise<void>;
  stdout(text: string): void;
  stderr(text: string): void;
  /** resolves when the gateway or its supervisor must stop (a signal) */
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

function port(value: unknown, fallback: number): number {
  if (value === undefined) return fallback;
  const n = Number(value);
  if (!Number.isInteger(n) || n < 1 || n > 65_535) throw usage(`--port takes a port number, not ${JSON.stringify(value)}.`);
  return n;
}

/** The port the gateway last listened on here, else the default: a gateway installed on another port keeps it. */
export async function knownPort(paths: AppPaths): Promise<number> {
  return (await readGatewayState(paths))?.port ?? DEFAULT_GATEWAY_PORT;
}

function services(option: '--services' | '--write', list: string, among: readonly ServiceId[]): ServiceId[] {
  const wanted = list.split(',').map((s) => s.trim()).filter(Boolean);
  const unknown = wanted.filter((s) => !among.includes(s as ServiceId));
  if (wanted.length === 0 || unknown.length > 0) throw usage(`${option} takes some of ${among.join(', ')}${unknown.length ? `, not ${unknown.join(', ')}` : ''}.`);
  return [...new Set(wanted)] as ServiceId[];
}

const signalled = () =>
  new Promise<void>((resolve) => {
    for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) process.once(signal, () => resolve());
  });

async function configured(paths: AppPaths): Promise<TwakeAiConfig> {
  const config = await loadConfig(paths);
  if (!config) throw new TwakeAiError('login_required', 'mcp-twake-ai is not set up on this computer: run `mcp-twake-ai login --email <address>`.');
  return config;
}

function servicePlace(d: GatewayCliDeps): ServicePlace {
  return { platform: d.platform, env: d.env, home: d.home, paths: d.paths, run: d.run, uid: d.uid, fetch: d.fetch };
}

/** Its command at a path that lasts: under npx, mcp-twake-ai is installed into the private prefix first. */
async function serviceDeps(d: GatewayCliDeps): Promise<ServiceDeps> {
  return { ...servicePlace(d), launch: { nodePath: d.nodePath, nodeArgs: d.nodeArgs, cliPath: await d.serviceCli() }, detach: d.detach };
}

/** The services whose servers the gateway needs: of those the account has, the ones its clients may use, or all while no client is allowed. */
async function servicesToInstall(paths: AppPaths, config: TwakeAiConfig): Promise<ServiceId[]> {
  const clients = Object.values(await loadGatewayClients(paths));
  return defaultServices(config).filter((service) => clients.length === 0 || clients.some((client) => client.services.includes(service)));
}

/** Asks the metadata until the gateway answers, for 20 s at most. */
async function answering(url: string, fetchFn: typeof fetch, timeoutMs = 20_000): Promise<boolean> {
  const until = Date.now() + timeoutMs;
  for (;;) {
    if (await gatewayAnswers(url, fetchFn)) return true;
    if (Date.now() >= until) return false;
    await delay(250);
  }
}

export async function gatewayCommand(args: string[], d: GatewayCliDeps): Promise<number> {
  const [sub, ...rest] = args;
  switch (sub) {
    case 'install': {
      const values = parseAlone(rest, { port: { type: 'string' } });
      const at = port(values.port, await knownPort(d.paths));
      const config = await configured(d.paths);
      const deps = await serviceDeps(d);
      // before the gateway starts again: this version may pin other versions of the servers than the one before
      await d.installServers(await servicesToInstall(d.paths, config));
      await installService(deps, at);
      const url = `http://127.0.0.1:${at}`;
      d.stdout(
        (await answering(url, d.fetch))
          ? `The gateway answers at ${url}, and starts at each login.\n`
          : `The gateway starts at each login, but does not answer at ${url} yet: ${whereItSays(d, d.platform !== 'win32')}.\n`,
      );
      // the Run key carries no environment: the gateway started at login finds its files where the account's are
      if (d.platform === 'win32' && d.env.TWAKE_AI_HOME) d.stderr('TWAKE_AI_HOME is not seen by the gateway started at login: set it for your account (setx TWAKE_AI_HOME ...).\n');
      // then the gateway's own Twake Chat device, signed in once
      if (!(await configured(d.paths)).chat?.[GATEWAY_AGENT]) await d.connectChat(GATEWAY_AGENT);
      if (Object.keys(await loadGatewayClients(d.paths)).length === 0) d.stderr('No client may use it yet: allow one with `mcp-twake-ai gateway allow <client_id>`.\n');
      return 0;
    }
    case 'uninstall': {
      parseAlone(rest);
      d.stdout((await uninstallService(servicePlace(d))) ? 'The gateway is stopped, and no longer starts at login.\n' : 'The gateway service was not installed.\n');
      return 0;
    }
    case 'start': {
      const values = parseAlone(rest, { port: { type: 'string' }, 'no-wait': { type: 'boolean' } });
      const at = port(values.port, await knownPort(d.paths));
      const url = `http://127.0.0.1:${at}`;
      if (await gatewayAnswers(url, d.fetch)) {
        d.stdout(`The gateway already answers at ${url}.\n`);
        return 0;
      }
      await configured(d.paths);
      // the stop asked before is withdrawn: a supervisor still waiting starts the gateway again, as kickstart would not
      await rm(gatewayStopFile(d.paths), { force: true });
      const how = await startService(await serviceDeps(d), at);
      // at login on Windows: the console of this command closes at once
      if (values['no-wait']) return 0;
      if (!(await answering(url, d.fetch))) throw new TwakeAiError('unavailable', `The gateway does not answer at ${url}: ${whereItSays(d, how === 'service')}.`);
      d.stdout(`The gateway answers at ${url}.\n`);
      return 0;
    }
    case 'stop': {
      parseAlone(rest);
      d.stdout((await stopGateway(d.paths, d.fetch)) === 'stopped' ? 'The gateway is stopped.\n' : 'The gateway was not running.\n');
      return 0;
    }
    case 'supervise': {
      // started by the service: `gateway serve` again after each crash, with the command running now
      const values = parseAlone(rest, { port: { type: 'string' } });
      const at = String(port(values.port, DEFAULT_GATEWAY_PORT));
      const since = Date.now();
      // `uninstall` removes the stop it asked with mcp-twake-ai's files: no configuration is left then
      const uninstalled = () => loadConfig(d.paths).then((config) => config === undefined, () => false);
      return supervise({
        start: () => {
          // its output through pipes: a child that shares none of our stdio opens no console window on Windows
          const child = spawn(d.nodePath, [...d.nodeArgs, d.cliPath, 'gateway', 'serve', '--port', at], { env: d.env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
          child.stdout?.on('data', (chunk: Buffer) => d.stdout(chunk.toString()));
          child.stderr?.on('data', (chunk: Buffer) => d.stderr(chunk.toString()));
          return child;
        },
        wait: (ms, signal) => delay(ms, undefined, { signal }).catch(() => undefined),
        stopping: (d.stopped ?? signalled)(),
        stopAsked: async () => (await stopAskedSince(d.paths, since)) || (await uninstalled()),
        log: (line) => d.stderr(`${new Date().toISOString()} ${line}\n`),
        now: () => Date.now(),
      });
    }
    case 'allow': {
      const { positionals, values } = parse(rest, { services: { type: 'string' }, write: { type: 'string' }, port: { type: 'string' } });
      const [clientId, ...extra] = positionals;
      if (!clientId || extra.length > 0) throw usage('Name one client id.');
      // every option is checked before the list changes
      const given = values.services === undefined ? [...SERVICE_IDS] : services('--services', values.services as string, SERVICE_IDS);
      const write = values.write === undefined ? [] : services('--write', values.write as string, WRITABLE_SERVICES);
      const left = write.filter((service) => !given.includes(service));
      if (left.length > 0) throw usage(`--write names ${left.join(', ')}, which --services leaves out: name it in both.`);
      const at = port(values.port, await knownPort(d.paths));
      const before = mayWriteTo((await loadGatewayClients(d.paths))[checkClientId(clientId)]);
      await allowGatewayClient(d.paths, clientId, given, write);
      const address = (path: string) => `  http://127.0.0.1:${at}/${path}\n`;
      d.stdout(`${clientId} may use ${given.join(', ')} through the gateway, all at one address:\n${address(EVERY_SERVICE)}or each at its own:\n${given.map(address).join('')}`);
      if (write.length > 0) d.stdout(`It may also write:\n${write.map((service) => `  ${service}: ${writeTools(service).join(', ')}\n`).join('')}`);
      const lost = before.filter((service) => !write.includes(service));
      if (lost.length > 0) d.stdout(`It may no longer write to ${lost.join(', ')}.\n`);
      d.stderr(`Its tokens must carry the audience ${GATEWAY_AUDIENCE} and the email claim: set both on the client at the identity provider.\n`);
      if (write.length > 0) d.stderr('Let a client write only if it shows you each of these calls in full and waits for your answer: the gateway cannot check that you approved.\n');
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
      const config = await configured(d.paths);
      // the account signed in now, read at each request: `login` to another account needs no `logout` first
      const account = async (): Promise<GatewayAccount> => {
        const current = await loadConfig(d.paths);
        if (!current) throw new TwakeAiError('login_required', 'mcp-twake-ai is no longer signed in on this computer: run `mcp-twake-ai login`.');
        return { issuer: current.environment.oidc.issuer, email: current.email };
      };
      // the server, the SDK and jose are loaded here only: every other command, `token` first, starts without them
      const { issuerKeys, startGateway } = await import('./gateway.js');
      const own = Object.fromEntries(Object.entries(d.env).filter((entry): entry is [string, string] => entry[1] !== undefined));
      // each server as `run` starts it, for the agent `gateway`; what this process's environment sets wins, as in `run`
      const command = async (service: ServiceId, current: TwakeAiConfig): Promise<UpstreamCommand> => ({
        command: d.nodePath,
        args: [await entryPoint(d.paths, service, 'mcp-twake-ai gateway install')],
        env: { ...serviceEnv(service, GATEWAY_AGENT, d.context(current)), ...own },
      });
      // Twake Chat as `run chat` reaches it, the config read again at each connection: `login --chat --agent gateway`
      // applies without a restart
      const chat = async (): Promise<UpstreamCommand | ChatServer> => {
        const current = await configured(d.paths);
        // mcp-twake-chat signs in before it listens: without a token it would stop, and say less than this
        await getToken('chat', await d.broker(current), GATEWAY_AGENT);
        const level = await sharedHttpLevel(d.paths);
        if (level < 1) return command('chat', current);
        return enterSharedChat(
          GATEWAY_AGENT,
          sharedChatDeps(GATEWAY_AGENT, level, { paths: d.paths, env: d.env, nodePath: d.nodePath, config: () => configured(d.paths), context: (c) => d.context(c), stderr: (text) => d.stderr(text) }),
        );
      };
      // drawn at each start, kept in the state file only: what stops this gateway through its route
      const control = randomBytes(32).toString('hex');
      let stopAsked!: () => void;
      const askedToStop = new Promise<void>((resolve) => (stopAsked = resolve));
      // written once the gateway listens: status must not show one that could not start
      let state: GatewayStateRecorder | undefined;
      const gateway = await startGateway({
        port: port(values.port, DEFAULT_GATEWAY_PORT),
        account,
        keys: issuerKeys(config.environment.oidc.issuer),
        clients: () => loadGatewayClients(d.paths),
        reach: (service) => (service === 'chat' ? chat() : command(service, config)),
        version: d.version,
        journal: (line) => void journal(d.paths, line),
        // the token the server would ask for, from the cache or renewed under the lock it shares with the servers; the
        // config read again at each call, as the servers read it
        session: async (service) => void (await getToken(service, await d.broker(await configured(d.paths)), GATEWAY_AGENT)),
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
      d.stderr(`mcp-twake-ai gateway: ${[EVERY_SERVICE, ...SERVICE_IDS].map((path) => `${gateway.url}/${path}`).join(', ')}\n`);
      await Promise.race([(d.stopped ?? signalled)(), askedToStop]);
      await gateway.close();
      await state.written();
      return 0;
    }
    default:
      throw usage(sub === undefined ? 'Say what to do.' : `Unknown ${JSON.stringify(sub)}.`);
  }
}
