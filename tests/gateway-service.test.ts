/**
 * The gateway as a service of the user (linagora/mcp-twake-ai#49): what each system is given, with launchctl, systemctl
 * and reg replaced, and the supervisor that starts the gateway again after a crash.
 */
import { EventEmitter } from 'node:events';
import type { ChildProcess } from 'node:child_process';
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import { dirname, join, posix } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { saveConfig } from '../src/config.js';
import { gatewayCommand } from '../src/gateway-cli.js';
import {
  installService,
  launchAgent,
  LAUNCHD_LABEL,
  RUN_KEY,
  RUN_VALUE,
  runCommand,
  serviceFile,
  startService,
  supervise,
  systemdUnit,
  SYSTEMD_UNIT,
  uninstallService,
  type ServiceDeps,
} from '../src/gateway-service.js';
import { gatewayLog } from '../src/gateway-clients.js';
import { removeFiles } from '../src/uninstall.js';
import { sampleConfig } from './helpers/sample-config.js';
import { tempPaths } from './helpers/tmp.js';

const LAUNCH = { nodePath: '/usr/local/bin/node', nodeArgs: [], cliPath: '/opt/mcp twake/build/bin.js' };
const exists = (path: string) => stat(path).then(() => true, () => false);

/** A desktop of the given system: every command it runs is recorded, the ones in `fails` fail. */
async function desktop(platform: NodeJS.Platform, fails: (command: string) => boolean = () => false) {
  const { root, paths } = await tempPaths();
  const ran: string[] = [];
  const detached: string[][] = [];
  const d: ServiceDeps = {
    platform,
    env: platform === 'linux' ? { XDG_CONFIG_HOME: join(root, 'xdg') } : {},
    home: join(root, 'home'),
    paths,
    launch: LAUNCH,
    uid: 501,
    run: async (file, args) => {
      const command = [file, ...args].join(' ');
      ran.push(command);
      if (fails(command)) throw Object.assign(new Error(`${file} failed`), { stderr: '' });
      return { stdout: '', stderr: '' };
    },
    detach: async (command, args) => void detached.push([command, ...args]),
    // no gateway runs here: nothing to stop first
    fetch: (async () => {
      throw new TypeError('fetch failed');
    }) as unknown as typeof fetch,
  };
  return { d, ran, detached, paths };
}

describe('the service files', () => {
  it('give launchd the supervisor, restarted only when it fails, and where to write', () => {
    const plist = launchAgent(LAUNCH, 8790, { TWAKE_AI_HOME: '/data/a&b', PATH: '/not/kept' }, '/state/gateway.log');
    expect(plist).toContain(`<string>${LAUNCHD_LABEL}</string>`);
    expect(plist).toContain(
      '    <string>/usr/local/bin/node</string>\n    <string>/opt/mcp twake/build/bin.js</string>\n    <string>gateway</string>\n    <string>supervise</string>\n    <string>--port</string>\n    <string>8790</string>\n',
    );
    expect(plist).toContain('<key>TWAKE_AI_HOME</key>\n    <string>/data/a&amp;b</string>');
    expect(plist).not.toContain('/not/kept');
    expect(plist).toContain('<key>RunAtLoad</key>\n  <true/>');
    expect(plist).toContain('<key>SuccessfulExit</key>\n    <false/>');
    expect(plist).toContain('<key>StandardErrorPath</key>\n  <string>/state/gateway.log</string>');
  });

  it('give systemd a command line it reads back word for word', () => {
    const unit = systemdUnit({ ...LAUNCH, cliPath: '/opt/100% "mcp"/$HOME/bin.js' }, 9000, { XDG_STATE_HOME: '/state/50%' });
    expect(unit).toContain('ExecStart="/usr/local/bin/node" "/opt/100%% \\"mcp\\"/$$HOME/bin.js" "gateway" "supervise" "--port" "9000"\n');
    expect(unit).toContain('Environment="XDG_STATE_HOME=/state/50%%"\n');
    expect(unit).toContain('Restart=on-failure\n');
    expect(unit).toContain('WantedBy=default.target\n');
  });

  it('give the Run key a command that starts the supervisor and returns at once', () => {
    expect(runCommand({ nodePath: 'C:\\Program Files\\nodejs\\node.exe', nodeArgs: [], cliPath: 'C:\\Users\\jdoe\\bin.js' }, 8790)).toBe(
      '"C:\\Program Files\\nodejs\\node.exe" C:\\Users\\jdoe\\bin.js gateway start --port 8790 --no-wait',
    );
  });
});

describe('installService and uninstallService', () => {
  it('load a LaunchAgent on macOS, which starts it at once and at each login, then unload it', async () => {
    const { d, ran } = await desktop('darwin');
    await installService(d, 8790);
    // the paths of macOS, whatever system runs the test
    const file = posix.join(d.home, 'Library', 'LaunchAgents', `${LAUNCHD_LABEL}.plist`);
    expect(serviceFile(d)).toBe(file);
    expect(await readFile(file, 'utf8')).toBe(launchAgent(LAUNCH, 8790, {}, gatewayLog(d.paths)));
    // out first: a loaded agent would keep its old definition
    expect(ran).toEqual([`launchctl bootout gui/501/${LAUNCHD_LABEL}`, `launchctl bootstrap gui/501 ${file}`]);
    ran.length = 0;
    expect(await uninstallService(d)).toBe(true);
    expect(ran).toEqual([`launchctl bootout gui/501/${LAUNCHD_LABEL}`]);
    expect(await exists(file)).toBe(false);
  });

  it('try launchd again while it lets the old agent go', async () => {
    let refusals = 1;
    const { d, ran } = await desktop('darwin', (command) => command.startsWith('launchctl bootstrap') && refusals-- > 0);
    await installService(d, 8790);
    expect(ran.filter((command) => command.startsWith('launchctl bootstrap'))).toHaveLength(2);
  });

  it('enable a unit of systemd --user on Linux, started now, then disable it', async () => {
    const { d, ran } = await desktop('linux');
    await installService(d, 8790);
    const file = posix.join(d.env.XDG_CONFIG_HOME!, 'systemd', 'user', SYSTEMD_UNIT);
    expect(await readFile(file, 'utf8')).toBe(systemdUnit(LAUNCH, 8790, d.env));
    expect(ran).toEqual(['systemctl --user daemon-reload', `systemctl --user enable ${SYSTEMD_UNIT}`, `systemctl --user restart ${SYSTEMD_UNIT}`]);
    ran.length = 0;
    expect(await uninstallService(d)).toBe(true);
    expect(ran).toEqual([`systemctl --user disable --now ${SYSTEMD_UNIT}`, 'systemctl --user daemon-reload']);
    expect(await exists(file)).toBe(false);
  });

  it('say so when systemd --user does not answer, and leave no unit behind', async () => {
    const { d } = await desktop('linux', (command) => command === 'systemctl --user daemon-reload');
    await expect(installService(d, 8790)).rejects.toThrow(/systemd --user does not answer here/);
    expect(await exists(serviceFile(d)!)).toBe(false);
  });

  it('add a value to the Run key on Windows, and start the supervisor now, detached', async () => {
    const { d, ran, detached } = await desktop('win32');
    await installService(d, 8790);
    expect(ran).toEqual([`reg add ${RUN_KEY} /v ${RUN_VALUE} /t REG_SZ /d ${runCommand(LAUNCH, 8790)} /f`]);
    expect(detached).toEqual([[LAUNCH.nodePath, LAUNCH.cliPath, 'gateway', 'supervise', '--port', '8790']]);
    ran.length = 0;
    expect(await uninstallService(d)).toBe(true);
    expect(ran).toEqual([`reg query ${RUN_KEY} /v ${RUN_VALUE}`, `reg delete ${RUN_KEY} /v ${RUN_VALUE} /f`]);
  });

  it('touch no service manager when no service is installed', async () => {
    for (const platform of ['darwin', 'linux'] as const) {
      const { d, ran } = await desktop(platform);
      expect(await uninstallService(d)).toBe(false);
      expect(ran).toEqual([]);
    }
    const { d, ran } = await desktop('win32', (command) => command.startsWith('reg query'));
    expect(await uninstallService(d)).toBe(false);
    expect(ran).toEqual([`reg query ${RUN_KEY} /v ${RUN_VALUE}`]);
  });

  it('refuse another system', async () => {
    const { d } = await desktop('freebsd');
    await expect(installService(d, 8790)).rejects.toThrow(/for macOS, Linux and Windows/);
  });
});

describe('startService', () => {
  it('starts the installed service through its manager', async () => {
    const mac = await desktop('darwin');
    await mkdir(dirname(serviceFile(mac.d)!), { recursive: true });
    await writeFile(serviceFile(mac.d)!, launchAgent(LAUNCH, 8790, {}, 'log'));
    expect(await startService(mac.d, 8790)).toBe('service');
    expect(mac.ran).toEqual([`launchctl kickstart gui/501/${LAUNCHD_LABEL}`]);
    const linux = await desktop('linux');
    await mkdir(dirname(serviceFile(linux.d)!), { recursive: true });
    await writeFile(serviceFile(linux.d)!, systemdUnit(LAUNCH, 8790, {}));
    expect(await startService(linux.d, 8790)).toBe('service');
    expect(linux.ran).toEqual([`systemctl --user start ${SYSTEMD_UNIT}`]);
  });

  it('loads a LaunchAgent that was booted out', async () => {
    const { d, ran } = await desktop('darwin', (command) => command.startsWith('launchctl kickstart'));
    await mkdir(dirname(serviceFile(d)!), { recursive: true });
    await writeFile(serviceFile(d)!, launchAgent(LAUNCH, 8790, {}, 'log'));
    await startService(d, 8790);
    expect(ran).toEqual([`launchctl kickstart gui/501/${LAUNCHD_LABEL}`, `launchctl bootstrap gui/501 ${serviceFile(d)}`]);
  });

  it('starts the supervisor detached without a service, and always on Windows', async () => {
    for (const platform of ['darwin', 'linux', 'win32'] as const) {
      const { d, ran, detached } = await desktop(platform);
      expect(await startService(d, 9000)).toBe('supervisor');
      expect(ran.filter((command) => !command.startsWith('reg query'))).toEqual([]);
      expect(detached).toEqual([[LAUNCH.nodePath, LAUNCH.cliPath, 'gateway', 'supervise', '--port', '9000']]);
    }
  });
});

/** A `gateway serve` that exits when told to, or when killed. */
class FakeServe extends EventEmitter {
  readonly signals: string[] = [];
  exit(code: number | null, signal: string | null = null) {
    setImmediate(() => this.emit('exit', code, signal));
  }
  kill(signal: string) {
    this.signals.push(signal);
    this.exit(null, signal);
    return true;
  }
}

/** The supervisor against fake runs: each start takes the next exit code (after `ranMs`), or waits to be stopped. */
function supervisor(exits: { code: number; ranMs?: number }[]) {
  const clock = { t: 0 };
  const children: FakeServe[] = [];
  const waits: number[] = [];
  const lines: string[] = [];
  let stop!: () => void;
  const stopping = new Promise<void>((resolve) => (stop = resolve));
  const running = supervise({
    start: () => {
      const child = new FakeServe();
      const next = exits[children.length];
      children.push(child);
      if (next) {
        clock.t += next.ranMs ?? 10;
        child.exit(next.code);
      }
      return child as unknown as ChildProcess;
    },
    wait: (ms, signal) => {
      waits.push(ms);
      clock.t += ms;
      return signal.aborted ? Promise.resolve() : new Promise((resolve) => (exits.length > children.length ? setImmediate(resolve) : signal.addEventListener('abort', () => resolve(), { once: true })));
    },
    stopping,
    stopAsked: async () => false,
    log: (line) => void lines.push(line),
    now: () => clock.t,
  });
  return { running, children, waits, lines, stop };
}

describe('supervise', () => {
  it('starts the gateway again after each crash, waiting twice as long each time, until it stops on its own', async () => {
    const s = supervisor([{ code: 1 }, { code: 1 }, { code: 3 }, { code: 0 }]);
    expect(await s.running).toBe(0);
    expect(s.children).toHaveLength(4);
    expect(s.waits).toEqual([1_000, 2_000, 4_000]);
    expect(s.lines[0]).toBe('mcp-twake-ai gateway: stopped with 1, started again in 1 s');
  });

  it('waits a minute at most, and starts over after a gateway that ran for a while', async () => {
    const s = supervisor([...Array.from({ length: 8 }, () => ({ code: 1 })), { code: 1, ranMs: 600_000 }, { code: 0 }]);
    expect(await s.running).toBe(0);
    expect(s.waits).toEqual([1_000, 2_000, 4_000, 8_000, 16_000, 32_000, 60_000, 60_000, 1_000]);
  });

  it('stops the gateway it runs when asked to stop, and does not start it again', async () => {
    const s = supervisor([]);
    await new Promise((resolve) => setImmediate(resolve));
    s.stop();
    expect(await s.running).toBe(0);
    expect(s.children).toHaveLength(1);
    expect(s.children[0].signals).toEqual(['SIGTERM']);
  });

  it('does not start the gateway again when asked to stop while it waits', async () => {
    const s = supervisor([{ code: 1 }]);
    while (s.waits.length === 0) await new Promise((resolve) => setImmediate(resolve));
    s.stop();
    expect(await s.running).toBe(0);
    expect(s.children).toHaveLength(1);
  });
});

const supervising: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const stop of supervising.splice(0)) await stop();
});

/** `gateway supervise` as its service starts it, over a `gateway serve` that crashes at once and counts its starts. */
async function crashingGateway() {
  const { root, paths } = await tempPaths();
  await saveConfig(paths, sampleConfig);
  const serve = join(root, 'serve.mjs');
  const starts = join(root, 'starts');
  await writeFile(serve, "import { appendFileSync } from 'node:fs';\nappendFileSync(process.env.FAKE_STARTS, 'started\\n');\nprocess.exit(1);\n");
  let stopSupervisor = () => {};
  const d = {
    paths,
    env: { ...process.env, FAKE_STARTS: starts },
    nodePath: process.execPath,
    nodeArgs: [],
    cliPath: serve,
    fetch,
    stdout: () => {},
    stderr: () => {},
    stopped: () => new Promise<void>((resolve) => (stopSupervisor = resolve)),
  };
  const running = gatewayCommand(['supervise', '--port', '8799'], d);
  supervising.push(async () => {
    stopSupervisor();
    await running;
  });
  const count = async () => (await readFile(starts, 'utf8').catch(() => '')).split('\n').filter(Boolean).length;
  // it crashed once: the supervisor waits a second before it starts it again
  while ((await count()) === 0) await new Promise((resolve) => setTimeout(resolve, 20));
  /** what the supervisor does within 3 s: ends, or goes on */
  const within = () => Promise.race([running.then((code) => `ended with ${code}`), new Promise<string>((resolve) => setTimeout(() => resolve('still supervising'), 3_000))]);
  return { d, root, paths, count, within };
}

describe('gateway supervise', () => {
  it('does not start the gateway again once `gateway stop` asked while it waited', { timeout: 30_000 }, async () => {
    const g = await crashingGateway();
    expect(await gatewayCommand(['stop'], g.d)).toBe(0);
    expect(await g.within()).toBe('ended with 0');
    expect(await g.count()).toBe(1);
  });

  it('does not start the gateway again once mcp-twake-ai is uninstalled while it waited', { timeout: 30_000 }, async () => {
    const g = await crashingGateway();
    // as `uninstall` does on Windows, where removing the Run key stops nothing: the gateway stopped, then the files removed
    expect(await gatewayCommand(['stop'], g.d)).toBe(0);
    await removeFiles(g.paths, false);
    expect(await g.within()).toBe('ended with 0');
    expect(await g.count()).toBe(1);
  });

  it('starts the gateway again when `gateway start` follows the stop, while its supervisor still waits', { timeout: 30_000 }, async () => {
    const g = await crashingGateway();
    expect(await gatewayCommand(['stop'], g.d)).toBe(0);
    const ran: string[] = [];
    const mac = {
      ...g.d,
      platform: 'darwin',
      home: g.root,
      uid: 501,
      run: async (file: string, args: string[]) => {
        ran.push([file, ...args].join(' '));
        return { stdout: '', stderr: '' };
      },
      serviceCli: async () => g.d.cliPath,
      detach: async () => {},
      // nothing answers on its port
      fetch: (async () => {
        throw new TypeError('fetch failed');
      }) as unknown as typeof fetch,
    };
    // the LaunchAgent is installed and its supervisor runs: kickstart leaves a running supervisor as it is
    const agent = serviceFile(mac)!;
    await mkdir(dirname(agent), { recursive: true });
    await writeFile(agent, '');
    expect(await gatewayCommand(['start', '--port', '8799', '--no-wait'], mac)).toBe(0);
    expect(ran).toEqual([`launchctl kickstart gui/501/${LAUNCHD_LABEL}`]);
    // so the supervisor that waited must start it again
    const until = Date.now() + 3_000;
    while ((await g.count()) < 2 && Date.now() < until) await new Promise((resolve) => setTimeout(resolve, 50));
    expect(await g.count()).toBe(2);
  });
});
