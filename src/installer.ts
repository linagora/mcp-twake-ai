import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import type { ServiceId } from './broker.js';
import { CATALOG, type McpPackage } from './catalog.js';
import { TwakeAiError } from './errors.js';
import { installedVersion, serverDir } from './installed.js';
import type { AppPaths } from './paths.js';
import { runFile } from './run-file.js';
import { stopSharedChats } from './shared-chat.js';
import { packageVersion } from './version.js';

export { entryPoint, installedVersion, prefixDir, serverDir } from './installed.js';

export type Runner = (command: string, args: string[]) => Promise<void>;

/** The useful part of npm's error output: its `npm error` lines, without the pointer to the log file. */
export function npmFailure(stderr: string): string {
  const errors = stderr
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => /^npm (error|ERR!)/.test(line) && !/complete log of this run/i.test(line))
    .map((line) => line.replace(/^npm (error|ERR!)\s*/, ''));
  return errors.slice(0, 3).join(' — ') || stderr.trim().split('\n').at(-1) || '';
}

/** How a server's folder records the mcp-twake-ai that installed it. */
const installerOf = (version: string) => `mcp-twake-ai@${version}`;

/**
 * The package.json of a server's folder, written before npm installs into it: npm 11 blocks install scripts and refuses
 * --allow-scripts for a project, so it allows sqlite3's (the native module of mcp-twake-chat); and it records the
 * version of mcp-twake-ai that installs the folder (`installedBy`).
 */
export async function writeServerManifest(dir: string, version: string): Promise<void> {
  const manifest = { name: 'twake-ai-servers', private: true, allowScripts: { sqlite3: true }, installedBy: installerOf(version) };
  await writeFile(join(dir, 'package.json'), `${JSON.stringify(manifest, null, 2)}\n`);
}

/** The mcp-twake-ai that installed the folder of `name`, as its package.json records it: earlier versions recorded none. */
async function installedBy(paths: AppPaths, name: string): Promise<string | undefined> {
  try {
    return (JSON.parse(await readFile(join(serverDir(paths, name), 'package.json'), 'utf8')) as { installedBy?: string }).installedBy;
  } catch {
    return undefined;
  }
}

export const npmRunner: Runner = async (command, args) => {
  try {
    await runFile(command, args);
  } catch (error) {
    const stderr = (error as { stderr?: string }).stderr ?? '';
    throw new TwakeAiError('unavailable', `npm could not install the Twake.ai MCP servers: ${npmFailure(stderr) || (error as Error).message}`);
  }
};

export interface FreshSteps {
  /** writes in the empty folder, before npm installs into it */
  prepare?(folder: string): Promise<void>;
  /** once npm has installed, right before the new folder takes the place of the installed one */
  beforeSwap?(): Promise<void>;
}

/**
 * Installs `spec` into an empty folder next to `dir`, then puts it in its place: npm keeps the dependency versions a
 * folder already has, and an empty one gets the fixes published since. Until then the installed folder stays as it was.
 */
export async function installFresh(dir: string, spec: string, run: Runner, steps: FreshSteps = {}): Promise<void> {
  const next = `${dir}.next`;
  const previous = `${dir}.previous`;
  await rm(next, { recursive: true, force: true });
  await mkdir(next, { recursive: true });
  await steps.prepare?.(next);
  await run(process.platform === 'win32' ? 'npm.cmd' : 'npm', ['install', '--prefix', next, '--no-audit', '--no-fund', '--save-exact', spec]);
  await steps.beforeSwap?.();
  await rm(previous, { recursive: true, force: true });
  try {
    await rename(dir, previous);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw cannotReplace(dir, dir, error);
  }
  try {
    await rename(next, dir);
  } catch (error) {
    // the installed folder goes back to its place: the agents still start it
    await rename(previous, dir).catch(() => undefined);
    throw cannotReplace(dir, next, error);
  }
  await rm(previous, { recursive: true, force: true });
}

/**
 * Why `folder` could not be moved while `dir` was replaced. Windows does not move a folder a process works in, nor one
 * whose native module a server loaded (sqlite3 of mcp-twake-chat), and an antivirus may still read a new one.
 */
function cannotReplace(dir: string, folder: string, error: unknown): unknown {
  const code = (error as NodeJS.ErrnoException).code;
  if (code !== 'EPERM' && code !== 'EBUSY' && code !== 'EACCES') return error;
  return new TwakeAiError(
    'unavailable',
    `${basename(dir)} cannot be replaced now: ${folder} is in use (${code}). Close the agents that use it and stop the gateway (\`mcp-twake-ai gateway stop\`), then try again.`,
  );
}

/**
 * Installs the pinned servers that are missing, at another version, or installed by another version of mcp-twake-ai
 * (each one installs them again, for the fixes their dependencies published since), and says what it installed.
 */
export async function ensureInstalled(
  paths: AppPaths,
  services: ServiceId[],
  deps: { run?: Runner; print(line: string): void; /** this mcp-twake-ai's version, by default */ version?: string },
): Promise<string[]> {
  const version = deps.version ?? packageVersion();
  const missing: McpPackage[] = [];
  for (const service of [...new Set(services)]) {
    const pkg = CATALOG[service];
    if ((await installedVersion(paths, pkg.name)) !== pkg.version || (await installedBy(paths, pkg.name)) !== installerOf(version)) missing.push(pkg);
  }
  if (missing.length === 0) return [];
  // the shared Twake Chat servers run from mcp-twake-chat's folder: they stop before it goes, and start again from the new one
  const stopChat = async () => {
    for (const agent of await stopSharedChats(paths)) deps.print(`Shared Twake Chat server of ${agent} stopped: it starts again, from the new version, at its next use.`);
  };
  for (const [index, pkg] of missing.entries()) {
    deps.print(`Installing ${pkg.name}@${pkg.version} (${index + 1}/${missing.length})…`);
    await installFresh(serverDir(paths, pkg.name), `${pkg.name}@${pkg.version}`, deps.run ?? npmRunner, {
      prepare: (folder) => writeServerManifest(folder, version),
      beforeSwap: pkg === CATALOG.chat ? stopChat : undefined,
    });
  }
  return missing.map((pkg) => `${pkg.name}@${pkg.version}`);
}
