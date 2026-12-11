/**
 * The gateway as a service of the user (linagora/mcp-twake-ai#49), with no administrator rights. At login the system
 * starts `gateway supervise`: macOS through a LaunchAgent, Linux through systemd --user, Windows through the Run key of
 * the user, whose `gateway start` starts the supervisor detached and without a window. The supervisor starts
 * `gateway serve` again after a crash, and stops with it: `gateway stop` and `logout` stop the gateway by its route.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdir, open, rm, stat, writeFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { pathOf, type Place } from './agents/locations.js';
import { TwakeAiError } from './errors.js';
import { gatewayLog, stopGateway } from './gateway-clients.js';
import type { AppPaths } from './paths.js';
import type { FileRunner } from './run-file.js';

export const LAUNCHD_LABEL = 'ai.twake.mcp-twake-ai.gateway';
export const SYSTEMD_UNIT = 'mcp-twake-ai-gateway.service';
export const RUN_KEY = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run';
export const RUN_VALUE = 'mcp-twake-ai gateway';
/** what the service carries over from the environment of `gateway install`: where mcp-twake-ai keeps its files */
const KEPT_ENV = ['TWAKE_AI_HOME', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_STATE_HOME', 'XDG_CACHE_HOME'];

/** How the service starts mcp-twake-ai: node, its options (tests: --import tsx), then mcp-twake-ai's command. */
export interface Launch {
  nodePath: string;
  nodeArgs: string[];
  cliPath: string;
}

/** What finds the service and removes it. */
export interface ServicePlace extends Place {
  paths: AppPaths;
  /** launchctl, systemctl, reg: replaceable in tests */
  run: FileRunner;
  /** the user's id, for launchd's gui domain */
  uid: number;
  fetch: typeof fetch;
}

/** What installs the service and starts the gateway. */
export interface ServiceDeps extends ServicePlace {
  launch: Launch;
  /** starts a process detached and without a window, its output appended to the log */
  detach(command: string, args: string[], log: string): Promise<void>;
}

const gatewayArgs = (launch: Launch, ...args: string[]) => [...launch.nodeArgs, launch.cliPath, 'gateway', ...args];
const superviseArgs = (launch: Launch, port: number) => gatewayArgs(launch, 'supervise', '--port', String(port));

/** The LaunchAgent, or the systemd unit; none on Windows, where the service is a value of the Run key. */
export function serviceFile(place: Place): string | undefined {
  const p = pathOf(place);
  if (place.platform === 'darwin') return p.join(place.home, 'Library', 'LaunchAgents', `${LAUNCHD_LABEL}.plist`);
  if (place.platform === 'linux') return p.join(place.env.XDG_CONFIG_HOME || p.join(place.home, '.config'), 'systemd', 'user', SYSTEMD_UNIT);
  return undefined;
}

function keptEnv(env: NodeJS.ProcessEnv): [string, string][] {
  return KEPT_ENV.flatMap((key) => (env[key] ? [[key, env[key]] as [string, string]] : []));
}

const xml = (text: string) => text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

/** KeepAlive starts the supervisor again only when it fails: a gateway asked to stop stays stopped until the next login. */
export function launchAgent(launch: Launch, port: number, env: NodeJS.ProcessEnv, log: string): string {
  const vars = keptEnv(env);
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${LAUNCHD_LABEL}</string>
  <key>ProgramArguments</key>
  <array>
${[launch.nodePath, ...superviseArgs(launch, port)].map((arg) => `    <string>${xml(arg)}</string>`).join('\n')}
  </array>
${vars.length ? `  <key>EnvironmentVariables</key>\n  <dict>\n${vars.map(([key, value]) => `    <key>${key}</key>\n    <string>${xml(value)}</string>`).join('\n')}\n  </dict>\n` : ''}  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <dict>
    <key>SuccessfulExit</key>
    <false/>
  </dict>
  <key>StandardOutPath</key>
  <string>${xml(log)}</string>
  <key>StandardErrorPath</key>
  <string>${xml(log)}</string>
</dict>
</plist>
`;
}

/** A quoted word of a unit file, its specifiers (%) kept literal; in a command line, its variables ($) too. */
const unitWord = (text: string, command: boolean) => {
  const escaped = text.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/%/g, '%%');
  return `"${command ? escaped.replace(/\$/g, '$$$$') : escaped}"`;
};

/** Restart=on-failure, as KeepAlive on macOS. */
export function systemdUnit(launch: Launch, port: number, env: NodeJS.ProcessEnv): string {
  return `[Unit]
Description=mcp-twake-ai gateway: Twake.ai, read-only, for the MCP clients that speak HTTP

[Service]
ExecStart=${[launch.nodePath, ...superviseArgs(launch, port)].map((arg) => unitWord(arg, true)).join(' ')}
${keptEnv(env).map(([key, value]) => `Environment=${unitWord(`${key}=${value}`, false)}\n`).join('')}Restart=on-failure
RestartSec=10

[Install]
WantedBy=default.target
`;
}

/** The value of the Run key: `gateway start --no-wait`, which starts the supervisor detached and returns at once. */
export function runCommand(launch: Launch, port: number): string {
  const quote = (arg: string) => (/[\s"]/.test(arg) ? `"${arg.replace(/"/g, '\\"')}"` : arg);
  return [launch.nodePath, ...gatewayArgs(launch, 'start', '--port', String(port), '--no-wait')].map(quote).join(' ');
}

function supported(platform: NodeJS.Platform): void {
  if (!['darwin', 'linux', 'win32'].includes(platform)) {
    throw new TwakeAiError('unsupported', 'The gateway service is for macOS, Linux and Windows: start `mcp-twake-ai gateway serve` with your session instead.');
  }
}

const ignore = async (step: Promise<unknown>) => {
  await step.catch(() => undefined);
};

/** Whether the service is installed: its file, or its value of the Run key. */
export async function serviceInstalled(d: ServicePlace): Promise<boolean> {
  if (d.platform === 'win32') return d.run('reg', ['query', RUN_KEY, '/v', RUN_VALUE]).then(() => true, () => false);
  const file = serviceFile(d);
  return file !== undefined && (await stat(file).then(() => true, () => false));
}

/**
 * Writes the service and starts it now, then at each login. A gateway that runs is stopped first, by its route: the
 * service's own takes its port.
 */
export async function installService(d: ServiceDeps, port: number): Promise<void> {
  supported(d.platform);
  const log = gatewayLog(d.paths);
  await mkdir(d.paths.stateDir, { recursive: true, mode: 0o700 });
  await stopGateway(d.paths, d.fetch);
  if (d.platform === 'darwin') {
    const file = serviceFile(d)!;
    await mkdir(pathOf(d).dirname(file), { recursive: true });
    await writeFile(file, launchAgent(d.launch, port, d.env, log));
    // a loaded agent keeps its old definition: out first, then in, which starts it (RunAtLoad); launchd may take a
    // moment to let the old one go, and refuses the new one meanwhile
    await ignore(d.run('launchctl', ['bootout', `gui/${d.uid}/${LAUNCHD_LABEL}`]));
    for (let attempt = 1; ; attempt++) {
      try {
        await d.run('launchctl', ['bootstrap', `gui/${d.uid}`, file]);
        return;
      } catch (error) {
        if (attempt === 3) throw error;
        await delay(500);
      }
    }
  }
  if (d.platform === 'linux') {
    const file = serviceFile(d)!;
    await mkdir(pathOf(d).dirname(file), { recursive: true });
    await writeFile(file, systemdUnit(d.launch, port, d.env));
    try {
      await d.run('systemctl', ['--user', 'daemon-reload']);
    } catch (error) {
      await rm(file, { force: true });
      throw new TwakeAiError('unsupported', `systemd --user does not answer here (${(error as Error).message.split('\n')[0]}): start \`mcp-twake-ai gateway serve\` with your session instead.`);
    }
    await d.run('systemctl', ['--user', 'enable', SYSTEMD_UNIT]);
    await d.run('systemctl', ['--user', 'restart', SYSTEMD_UNIT]);
    return;
  }
  await d.run('reg', ['add', RUN_KEY, '/v', RUN_VALUE, '/t', 'REG_SZ', '/d', runCommand(d.launch, port), '/f']);
  await d.detach(d.launch.nodePath, superviseArgs(d.launch, port), log);
}

/**
 * Removes the service, whose manager stops what it started, then stops by its route a gateway started otherwise (by
 * `gateway start`, by hand, or on Windows). False when no service was installed.
 */
export async function uninstallService(d: ServicePlace): Promise<boolean> {
  const installed = await serviceInstalled(d);
  if (installed && d.platform === 'darwin') {
    await ignore(d.run('launchctl', ['bootout', `gui/${d.uid}/${LAUNCHD_LABEL}`]));
    await rm(serviceFile(d)!, { force: true });
  } else if (installed && d.platform === 'linux') {
    await ignore(d.run('systemctl', ['--user', 'disable', '--now', SYSTEMD_UNIT]));
    await rm(serviceFile(d)!, { force: true });
    await ignore(d.run('systemctl', ['--user', 'daemon-reload']));
  } else if (installed) {
    await d.run('reg', ['delete', RUN_KEY, '/v', RUN_VALUE, '/f']);
  }
  await stopGateway(d.paths, d.fetch);
  return installed;
}

/**
 * Starts the gateway now: through its service on macOS and Linux ('service'), else its supervisor, detached and without
 * a window ('supervisor').
 */
export async function startService(d: ServiceDeps, port: number): Promise<'service' | 'supervisor'> {
  if (d.platform !== 'win32' && (await serviceInstalled(d))) {
    if (d.platform === 'linux') {
      await d.run('systemctl', ['--user', 'start', SYSTEMD_UNIT]);
      return 'service';
    }
    // loaded, kickstart starts it; unloaded (someone booted it out), bootstrap loads it, which starts it
    const started = await d.run('launchctl', ['kickstart', `gui/${d.uid}/${LAUNCHD_LABEL}`]).then(() => true, () => false);
    if (!started) await d.run('launchctl', ['bootstrap', `gui/${d.uid}`, serviceFile(d)!]);
    return 'service';
  }
  await mkdir(d.paths.stateDir, { recursive: true, mode: 0o700 });
  await d.detach(d.launch.nodePath, superviseArgs(d.launch, port), gatewayLog(d.paths));
  return 'supervisor';
}

/** Where the supervisor and the gateway write: the journal of systemd for the service on Linux, else the log. */
export function whereItSays(place: Place & { paths: AppPaths }, service: boolean): string {
  return place.platform === 'linux' && service ? `see journalctl --user -u ${SYSTEMD_UNIT}` : `see ${gatewayLog(place.paths)}`;
}

/** The real `detach`: none of our stdio, the output appended to the log, no window on Windows. */
export async function detachProcess(command: string, args: string[], log: string, env: NodeJS.ProcessEnv): Promise<void> {
  const out = await open(log, 'a', 0o600);
  try {
    spawn(command, args, { env, stdio: ['ignore', out.fd, out.fd], detached: true, windowsHide: true }).unref();
  } finally {
    await out.close();
  }
}

// --- the supervisor ---

export interface SuperviseDeps {
  /** starts `gateway serve` */
  start(): ChildProcess;
  /** resolves after ms, or at once when the signal aborts */
  wait(ms: number, signal: AbortSignal): Promise<void>;
  /** resolves when the supervisor is asked to stop (a signal) */
  stopping: Promise<void>;
  /** whether `gateway stop`, `logout` or `uninstall` asked the gateway to stop since the supervisor started */
  stopAsked(): Promise<boolean>;
  log(line: string): void;
  /** milliseconds */
  now(): number;
}

const FIRST_DELAY_MS = 1_000;
const MAX_DELAY_MS = 60_000;
/** a gateway that ran this long starts the delays over */
const STEADY_MS = 300_000;

/**
 * Runs `gateway serve`, and starts it again each time it fails, after a delay that doubles up to a minute. Returns 0
 * when the gateway stops on its own with 0 (asked to by its route), or when the supervisor is asked to stop.
 */
export async function supervise(d: SuperviseDeps): Promise<number> {
  const stop = new AbortController();
  void d.stopping.then(() => stop.abort());
  let wait = FIRST_DELAY_MS;
  for (;;) {
    const started = d.now();
    let child: ChildProcess | undefined;
    const exited = new Promise<number>((resolve) => {
      try {
        child = d.start();
        child.once('exit', (code, signal) => resolve(code ?? (signal ? 1 : 0)));
        child.once('error', () => resolve(1));
      } catch {
        resolve(1);
      }
    });
    const first = await Promise.race([exited, d.stopping.then(() => 'stop' as const)]);
    if (first === 'stop') {
      child?.kill('SIGTERM');
      await exited;
      return 0;
    }
    if (first === 0 || stop.signal.aborted) return 0;
    if (d.now() - started > STEADY_MS) wait = FIRST_DELAY_MS;
    d.log(`mcp-twake-ai gateway: stopped with ${first}, started again in ${wait / 1000} s`);
    await d.wait(wait, stop.signal);
    if (stop.signal.aborted) return 0;
    // asked while it waited, when nothing answered the one who asked
    if (await d.stopAsked()) {
      d.log('mcp-twake-ai gateway: asked to stop, not started again');
      return 0;
    }
    wait = Math.min(wait * 2, MAX_DELAY_MS);
  }
}
