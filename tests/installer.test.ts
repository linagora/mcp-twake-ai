import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { CATALOG } from '../src/catalog.js';
import { TwakeAiError } from '../src/errors.js';
import { ensureInstalled, entryPoint, installedVersion, npmFailure, npmRunner, serverDir, type Runner } from '../src/installer.js';
import { enterSharedChat, sharedChatStatus, stopSharedChat } from '../src/shared-chat.js';
import { FAKE_HTTP_MCP } from './helpers/fake-http-mcp.js';
import { dependencyVersion, fakeNpm, installFakeMcp, prefixOf } from './helpers/fake-mcp.js';
import { AGENT, sharedDeps } from './helpers/shared-chat-deps.js';
import { tempPaths } from './helpers/tmp.js';

/**
 * A process that works in `folder` until it is stopped, as a server running from its folder. It is given once it runs
 * code: spawn returns before the process has started, and until then Windows still lets the folder go.
 */
async function runningIn(folder: string): Promise<ChildProcess> {
  const child = spawn(process.execPath, ['-e', "process.stdout.write('ready'); setInterval(() => {}, 1000)"], {
    cwd: folder,
    stdio: ['ignore', 'pipe', 'ignore'],
    windowsHide: true,
  });
  await new Promise<void>((resolve, reject) => {
    child.stdout?.once('data', () => resolve());
    child.once('error', reject);
    child.once('exit', (code) => reject(new Error(`the process in ${folder} exited (${code}) before it ran`)));
  });
  return child;
}

/** Stops `child` and waits for it to exit: Windows removes a folder only once no process works in it. */
function stopped(child: ChildProcess): Promise<void> {
  return new Promise((resolve) => {
    if (child.exitCode !== null || child.signalCode !== null) return resolve();
    child.once('exit', () => resolve());
    child.kill();
  });
}

describe('ensureInstalled', () => {
  it('installs the missing servers at their pinned versions, allowing the sqlite3 build of mcp-twake-chat', async () => {
    const { paths } = await tempPaths();
    const npm = fakeNpm(paths);
    const lines: string[] = [];
    expect(await ensureInstalled(paths, ['mail', 'chat', 'mail'], { run: npm, print: (line) => lines.push(line) })).toEqual([
      'mcp-twake-mail@7.4.0',
      'mcp-twake-chat@0.10.1',
    ]);
    expect(npm.calls.map((args) => args.map((arg) => (arg === prefixOf(args) ? '<folder>' : arg)))).toEqual([
      ['install', '--prefix', '<folder>', '--no-audit', '--no-fund', '--save-exact', 'mcp-twake-mail@7.4.0'],
      ['install', '--prefix', '<folder>', '--no-audit', '--no-fund', '--save-exact', 'mcp-twake-chat@0.10.1'],
    ]);
    // one folder per server: hoisted together, matrix-js-sdk's @babel/runtime 8 broke cozy-client (mcp-twake-drive)
    expect(new Set(npm.calls.map(prefixOf)).size).toBe(2);
    expect(await installedVersion(paths, 'mcp-twake-mail')).toBe('7.4.0');
    // npm 11 refuses --allow-scripts for a project: the prefix's package.json allows sqlite3's build instead
    expect(JSON.parse(await readFile(join(serverDir(paths, 'mcp-twake-chat'), 'package.json'), 'utf8'))).toMatchObject({ private: true, allowScripts: { sqlite3: true } });
    expect(lines.join('\n')).toContain('mcp-twake-chat@0.10.1');
    expect(await installedVersion(paths, 'mcp-twake-chat')).toBe('0.10.1');
  });

  it('does nothing when everything is installed, and replaces another version', async () => {
    const { paths } = await tempPaths();
    await installFakeMcp(paths, 'mail');
    await installFakeMcp(paths, 'dav', undefined, '4.0.0');
    const npm = fakeNpm(paths);
    expect(await ensureInstalled(paths, ['mail', 'dav'], { run: npm, print: () => undefined })).toEqual(['mcp-twake-dav@5.2.7']);
    expect(await ensureInstalled(paths, ['mail', 'dav'], { run: npm, print: () => undefined })).toEqual([]);
    expect(npm.calls).toHaveLength(1);
  });

  it('installs a new version of a server into an empty folder, so that it gets the fixes its dependencies published since', async () => {
    const { paths } = await tempPaths();
    const npm = fakeNpm(paths);
    // installed by an earlier mcp-twake-ai: npm locked cross-spawn at the version published then
    await npm('npm', ['install', '--prefix', serverDir(paths, 'mcp-twake-dav'), '--no-audit', '--no-fund', '--save-exact', 'mcp-twake-dav@4.0.0']);
    npm.publish('cross-spawn', '7.1.2');
    expect(await ensureInstalled(paths, ['dav'], { run: npm, print: () => undefined })).toEqual([`mcp-twake-dav@${CATALOG.dav.version}`]);
    expect(await dependencyVersion(serverDir(paths, 'mcp-twake-dav'), 'cross-spawn')).toBe('7.1.2');
  });

  it('says which server it installs as it goes: six installs take a while', async () => {
    const { paths } = await tempPaths();
    const npm = fakeNpm(paths);
    const events: string[] = [];
    const run: Runner = async (command, args) => {
      events.push(`npm ${args.at(-1)}`);
      await npm(command, args);
    };
    await ensureInstalled(paths, ['mail', 'chat'], { run, print: (line) => events.push(line) });
    const mail = `mcp-twake-mail@${CATALOG.mail.version}`;
    const chat = `mcp-twake-chat@${CATALOG.chat.version}`;
    expect(events).toEqual([`Installing ${mail} (1/2)…`, `npm ${mail}`, `Installing ${chat} (2/2)…`, `npm ${chat}`]);
  });

  it('installs every server again when mcp-twake-ai changes version, for the fixes their dependencies published since', async () => {
    const { paths } = await tempPaths();
    const npm = fakeNpm(paths);
    const install = (version: string) => ensureInstalled(paths, ['mail', 'dav'], { run: npm, print: () => undefined, version });
    expect(await install('0.5.1')).toHaveLength(2);
    npm.publish('cross-spawn', '7.1.2');
    expect(await install('0.5.1')).toEqual([]);
    expect(await install('0.6.0')).toEqual([`mcp-twake-mail@${CATALOG.mail.version}`, `mcp-twake-dav@${CATALOG.dav.version}`]);
    expect(await dependencyVersion(serverDir(paths, 'mcp-twake-mail'), 'cross-spawn')).toBe('7.1.2');
    expect(await install('0.6.0')).toEqual([]);
  });

  // Windows does not move a folder a process works in, nor one whose native module a server loaded (sqlite3 of mcp-twake-chat)
  it.runIf(process.platform === 'win32')('keeps a server that runs from its folder, and says to stop it before trying again', async () => {
    const { paths } = await tempPaths();
    await installFakeMcp(paths, 'dav', undefined, '4.0.0');
    const running = await runningIn(serverDir(paths, 'mcp-twake-dav'));
    try {
      await expect(ensureInstalled(paths, ['dav'], { run: fakeNpm(paths), print: () => undefined })).rejects.toMatchObject({
        code: 'unavailable',
        message: expect.stringMatching(/mcp-twake-dav.*gateway stop/s),
      });
      expect(await installedVersion(paths, 'mcp-twake-dav')).toBe('4.0.0');
    } finally {
      await stopped(running);
    }
  });

  // on Windows, an antivirus or an indexer may still read the new folder when it is to take the place of the installed one
  it.runIf(process.platform === 'win32')('keeps the installed server when the new folder cannot take its place, and says what to do', async () => {
    const { paths } = await tempPaths();
    await installFakeMcp(paths, 'dav', undefined, '4.0.0');
    const npm = fakeNpm(paths);
    let reading: ChildProcess | undefined;
    const run: Runner = async (command, args) => {
      await npm(command, args);
      reading = await runningIn(prefixOf(args));
    };
    try {
      await expect(ensureInstalled(paths, ['dav'], { run, print: () => undefined })).rejects.toMatchObject({
        code: 'unavailable',
        message: expect.stringMatching(/mcp-twake-dav.*try again/s),
      });
      expect(await installedVersion(paths, 'mcp-twake-dav')).toBe('4.0.0');
      expect(await entryPoint(paths, 'dav')).toBe(join(serverDir(paths, 'mcp-twake-dav'), 'node_modules', 'mcp-twake-dav', 'build', 'index.js'));
    } finally {
      if (reading) await stopped(reading);
    }
  });

  it('stops the shared Twake Chat servers before it replaces mcp-twake-chat: none runs from a folder that goes away', { timeout: 30_000 }, async () => {
    const { paths } = await tempPaths();
    await installFakeMcp(paths, 'chat', FAKE_HTTP_MCP, undefined, { twake: { commandLine: 1, sharedHttp: 1 } });
    await enterSharedChat(AGENT, sharedDeps(paths));
    const lines: string[] = [];
    try {
      // installed by another mcp-twake-ai: setup installs it again
      await ensureInstalled(paths, ['chat'], { run: fakeNpm(paths), print: (line) => lines.push(line), version: '0.0.0-other' });
      expect(await sharedChatStatus(AGENT, { paths })).toBeUndefined();
      expect(lines.join('\n')).toContain(`Shared Twake Chat server of ${AGENT} stopped`);
    } finally {
      await stopSharedChat(AGENT, { paths }).catch(() => 'none');
    }
  });

  it('keeps the installed server when npm fails, so that the agents can still start it', async () => {
    const { paths } = await tempPaths();
    await installFakeMcp(paths, 'dav', undefined, '4.0.0');
    const offline: Runner = async () => {
      throw new TwakeAiError('unavailable', 'npm could not install the Twake.ai MCP servers: code ENOTFOUND');
    };
    await expect(ensureInstalled(paths, ['dav'], { run: offline, print: () => undefined })).rejects.toMatchObject({ code: 'unavailable' });
    expect(await installedVersion(paths, 'mcp-twake-dav')).toBe('4.0.0');
    expect(await entryPoint(paths, 'dav')).toBe(join(serverDir(paths, 'mcp-twake-dav'), 'node_modules', 'mcp-twake-dav', 'build', 'index.js'));
  });
});

describe('entryPoint', () => {
  it("resolves the package's command", async () => {
    const { paths } = await tempPaths();
    await installFakeMcp(paths, 'project');
    expect(await entryPoint(paths, 'project')).toBe(join(serverDir(paths, 'mcp-twake-project'), 'node_modules', 'mcp-twake-project', 'build', 'index.js'));
  });

  it('says how to install a missing server', async () => {
    const { paths } = await tempPaths();
    await expect(entryPoint(paths, 'space')).rejects.toMatchObject({
      code: 'unsupported',
      message: 'mcp-twake-space is not installed for mcp-twake-ai: run `mcp-twake-ai export --agent <id>`.',
    });
  });
});

describe('npmFailure', () => {
  it("keeps npm's error lines, not the pointer to its log file", () => {
    const stderr = [
      'npm error code EALLOWSCRIPTS',
      'npm error --allow-scripts is not allowed in project-scoped installs.',
      'npm error A complete log of this run can be found in: /home/j/.npm/_logs/x-debug-0.log',
    ].join('\n');
    expect(npmFailure(stderr)).toBe('code EALLOWSCRIPTS — --allow-scripts is not allowed in project-scoped installs.');
    expect(npmFailure('something odd\n')).toBe('something odd');
  });
});

describe('npmRunner', () => {
  // npm is npm.cmd on Windows, started through cmd.exe: a folder with a space in its name must stay one argument
  it('passes arguments that hold spaces, on every OS', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'npm prefix '));
    const script = join(dir, 'write.cjs');
    await writeFile(script, "require('node:fs').writeFileSync(process.argv[2], 'ok')");
    await npmRunner(process.execPath, [script, join(dir, 'out file')]);
    expect(await readFile(join(dir, 'out file'), 'utf8')).toBe('ok');
  });

  it('reports the npm error when the command fails', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'npm prefix '));
    const script = join(dir, 'fail.cjs');
    await writeFile(script, "process.stderr.write('npm error code E404\\nnpm error 404 Not Found - mcp-twake-mail@9.9.9\\n'); process.exit(1)");
    await expect(npmRunner(process.execPath, [script])).rejects.toMatchObject({ code: 'unavailable', message: expect.stringContaining('404 Not Found') });
  });
});
