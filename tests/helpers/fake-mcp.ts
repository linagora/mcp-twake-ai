import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { CATALOG } from '../../src/catalog.js';
import type { ServiceId } from '../../src/broker.js';
import { serverDir, writeServerManifest, type Runner } from '../../src/installer.js';
import type { AppPaths } from '../../src/paths.js';
import { packageVersion } from '../../src/version.js';

/**
 * A stdio MCP server speaking newline-delimited JSON-RPC: it answers initialize, asks the client
 * for approval (elicitation/create) on tools/call and then reports the environment it was given;
 * method "quit" exits with params.code.
 */
export const FAKE_MCP = `import { createInterface } from 'node:readline';
const send = (message) => process.stdout.write(JSON.stringify(message) + '\\n');
let pending;
const rl = createInterface({ input: process.stdin });
rl.on('line', (line) => {
  const message = JSON.parse(line);
  if (message.method === 'initialize') {
    return send({ jsonrpc: '2.0', id: message.id, result: { protocolVersion: message.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'fake', version: '1' } } });
  }
  if (message.method === 'tools/call') {
    pending = message.id;
    return send({ jsonrpc: '2.0', id: 'approval-1', method: 'elicitation/create', params: { message: 'Do it?', requestedSchema: { type: 'object', properties: {} } } });
  }
  if (message.id === 'approval-1') {
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => /^(JMAP|DAV|TWAKE|MATRIX|TOM|USER)_/.test(key)));
    return send({ jsonrpc: '2.0', id: pending, result: { content: [{ type: 'text', text: JSON.stringify({ action: message.result.action, env }) }] } });
  }
  if (message.method === 'quit') process.exit(message.params.code);
});
rl.on('close', () => process.exit(0));
`;

/** Puts a package that looks like the pinned MCP server of `service` in the private prefix. */
export async function installFakeMcp(
  paths: AppPaths,
  service: ServiceId,
  script = FAKE_MCP,
  version = CATALOG[service].version,
  /** more of package.json, such as { twake: { sharedHttp: 1 } } */
  extra: Record<string, unknown> = {},
): Promise<void> {
  const pkg = CATALOG[service];
  await writeFakePackage(join(serverDir(paths, pkg.name), 'node_modules', pkg.name), pkg.name, script, version, extra);
  // installed by this mcp-twake-ai: setup does not install it again
  await writeServerManifest(serverDir(paths, pkg.name), packageVersion());
}

async function writeFakePackage(dir: string, name: string, script: string, version: string, extra: Record<string, unknown> = {}, bin = 'build/index.js'): Promise<void> {
  await mkdir(join(dir, 'build'), { recursive: true });
  await writeFile(join(dir, 'package.json'), JSON.stringify({ name, version, type: 'module', bin: { [name]: bin }, ...extra }));
  await writeFile(join(dir, bin), script);
}

/** The version of `dependency` installed in `folder` (a --prefix), as `npm ls` says it. */
export async function dependencyVersion(folder: string, dependency: string): Promise<string | undefined> {
  try {
    return (JSON.parse(await readFile(join(folder, 'node_modules', dependency, 'package.json'), 'utf8')) as { version?: string }).version;
  } catch {
    return undefined;
  }
}

/** The version npm keeps for `dependency` in `prefix`: the one its package-lock.json locks, else the one its node_modules has. */
async function keptVersion(prefix: string, dependency: string): Promise<string | undefined> {
  const lock = await readFile(join(prefix, 'package-lock.json'), 'utf8').then((text) => JSON.parse(text) as { packages?: Record<string, { version?: string }> }, () => undefined);
  return lock?.packages?.[`node_modules/${dependency}`]?.version ?? (await dependencyVersion(prefix, dependency));
}

/** The folder an npm command installs into. */
export const prefixOf = (args: string[]) => args[args.indexOf('--prefix') + 1];

type FakeNpm = Runner & { calls: string[][]; publish(dependency: string, version: string): void };

/**
 * An npm that records its arguments and "installs" fake packages (a pinned server, or mcp-twake-ai itself) into its
 * --prefix, with their dependency cross-spawn.
 * As npm does, it keeps the version of a dependency the folder already has (in its package-lock.json or its node_modules):
 * a version published since (`publish`) reaches only an install into an empty folder.
 */
export function fakeNpm(_paths: AppPaths): FakeNpm {
  const calls: string[][] = [];
  const published: Record<string, string> = { 'cross-spawn': '7.0.6' };
  const run = (async (_command: string, args: string[]) => {
    calls.push(args);
    const prefix = prefixOf(args);
    for (const spec of args.filter((arg) => arg.startsWith('mcp-twake-'))) {
      const [name, version] = spec.split('@');
      if (name === 'mcp-twake-ai') await writeFakePackage(join(prefix, 'node_modules', name), name, '', version, {}, 'build/bin.js');
      else if (Object.values(CATALOG).some((pkg) => pkg.name === name)) await writeFakePackage(join(prefix, 'node_modules', name), name, FAKE_MCP, version);
      else continue;
      const locked: Record<string, { version: string }> = {};
      for (const [dependency, latest] of Object.entries(published)) {
        const installed = (await keptVersion(prefix, dependency)) ?? latest;
        await mkdir(join(prefix, 'node_modules', dependency), { recursive: true });
        await writeFile(join(prefix, 'node_modules', dependency, 'package.json'), JSON.stringify({ name: dependency, version: installed }));
        locked[`node_modules/${dependency}`] = { version: installed };
      }
      await writeFile(join(prefix, 'package-lock.json'), JSON.stringify({ lockfileVersion: 3, packages: locked }));
    }
  }) as FakeNpm;
  run.calls = calls;
  run.publish = (dependency, version) => {
    published[dependency] = version;
  };
  return run;
}

/** A server with a command line: `call`/`tools` print their arguments and the variables they got, then exit with FAKE_CALL_EXIT. */
export const FAKE_CLI_MCP = `const [sub, ...rest] = process.argv.slice(2);
if (sub === 'call' || sub === 'tools') {
  process.stdout.write(JSON.stringify({ sub, rest, server: process.env.TWAKE_MCP_CLI_SERVER, lang: process.env.USER_LANGUAGE, home: process.env.TWAKE_AI_HOME }) + '\\n');
  process.exit(Number(process.env.FAKE_CALL_EXIT ?? 0));
}
process.stdin.resume();
`;

/** Puts a server in the private prefix whose package.json declares (or not) a command line. */
export async function installFakeCliMcp(paths: AppPaths, service: ServiceId, withCommandLine = true): Promise<void> {
  await installFakeMcp(paths, service, FAKE_CLI_MCP);
  const pkg = CATALOG[service];
  const file = join(serverDir(paths, pkg.name), 'node_modules', pkg.name, 'package.json');
  const json = JSON.parse(await readFile(file, 'utf8')) as Record<string, unknown>;
  if (withCommandLine) json.twake = { commandLine: 1 };
  await writeFile(file, JSON.stringify(json));
}
