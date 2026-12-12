import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { ServiceId } from './broker.js';
import { CATALOG, type McpPackage } from './catalog.js';
import { TwakeAiError } from './errors.js';
import { installedVersion, serverDir } from './installed.js';
import type { AppPaths } from './paths.js';
import { runFile } from './run-file.js';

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

/** npm 11 blocks install scripts and refuses --allow-scripts for a project: the prefix's package.json allows sqlite3's (the native module of mcp-twake-chat). */
async function allowSqliteBuild(dir: string): Promise<void> {
  const file = join(dir, 'package.json');
  let manifest: Record<string, unknown> = {};
  try {
    manifest = JSON.parse(await readFile(file, 'utf8')) as Record<string, unknown>;
  } catch {
    // first install
  }
  const allowScripts = { ...((manifest.allowScripts as Record<string, boolean> | undefined) ?? {}), sqlite3: true };
  await writeFile(file, `${JSON.stringify({ name: 'twake-ai-servers', ...manifest, private: true, allowScripts }, null, 2)}\n`);
}

export const npmRunner: Runner = async (command, args) => {
  try {
    await runFile(command, args);
  } catch (error) {
    const stderr = (error as { stderr?: string }).stderr ?? '';
    throw new TwakeAiError('unavailable', `npm could not install the Twake.ai MCP servers: ${npmFailure(stderr) || (error as Error).message}`);
  }
};

/** Installs the pinned servers that are missing or at another version, and says what it installed. */
export async function ensureInstalled(paths: AppPaths, services: ServiceId[], deps: { run?: Runner; print(line: string): void }): Promise<string[]> {
  const missing: McpPackage[] = [];
  for (const service of [...new Set(services)]) {
    const pkg = CATALOG[service];
    if ((await installedVersion(paths, pkg.name)) !== pkg.version) missing.push(pkg);
  }
  if (missing.length === 0) return [];
  deps.print(`Installing ${missing.map((pkg) => `${pkg.name}@${pkg.version}`).join(', ')}…`);
  for (const pkg of missing) {
    const dir = serverDir(paths, pkg.name);
    await mkdir(dir, { recursive: true });
    await allowSqliteBuild(dir);
    await (deps.run ?? npmRunner)(process.platform === 'win32' ? 'npm.cmd' : 'npm', [
      'install',
      '--prefix',
      dir,
      '--no-audit',
      '--no-fund',
      '--save-exact',
      `${pkg.name}@${pkg.version}`,
    ]);
  }
  return missing.map((pkg) => `${pkg.name}@${pkg.version}`);
}
