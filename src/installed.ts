import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { ServiceId } from './broker.js';
import { CATALOG } from './catalog.js';
import { TwakeAiError } from './errors.js';
import type { AppPaths } from './paths.js';

/** The private prefix the pinned MCP servers are installed into: agents start them from there, never through npx. */
export function prefixDir(paths: AppPaths): string {
  return join(paths.dataDir, 'prefix');
}

/**
 * One folder per server under the prefix: their dependency trees never mix. Hoisted together, matrix-js-sdk's
 * @babel/runtime 8 replaced the 7 that cozy-client (mcp-twake-drive) imports without declaring it.
 */
export function serverDir(paths: AppPaths, name: string): string {
  return join(prefixDir(paths), name);
}

const packageDir = (paths: AppPaths, name: string) => join(serverDir(paths, name), 'node_modules', name);

export async function installedVersion(paths: AppPaths, name: string): Promise<string | undefined> {
  try {
    return (JSON.parse(await readFile(join(packageDir(paths, name), 'package.json'), 'utf8')) as { version?: string }).version;
  } catch {
    return undefined;
  }
}

/** The JS file that starts an installed MCP server: its package's bin. `installCommand`: what the user is told to run when the server is missing. */
export async function entryPoint(paths: AppPaths, service: ServiceId, installCommand = 'mcp-twake-ai export --agent <id>'): Promise<string> {
  const pkg = CATALOG[service];
  let manifest: { bin?: string | Record<string, string> };
  try {
    manifest = JSON.parse(await readFile(join(packageDir(paths, pkg.name), 'package.json'), 'utf8')) as typeof manifest;
  } catch {
    throw new TwakeAiError('unsupported', `${pkg.name} is not installed for mcp-twake-ai: run \`${installCommand}\`.`);
  }
  const bin = typeof manifest.bin === 'string' ? manifest.bin : (manifest.bin?.[pkg.name] ?? Object.values(manifest.bin ?? {})[0]);
  if (!bin) throw new TwakeAiError('bad_response', `${pkg.name} declares no command to start.`);
  return join(packageDir(paths, pkg.name), bin);
}
