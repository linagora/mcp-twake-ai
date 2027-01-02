import { execFile, spawn } from 'node:child_process';
import { createServer as createTcpServer, type AddressInfo } from 'node:net';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PassThrough, Readable } from 'node:stream';
import { SERVICE_IDS } from '../src/broker.js';
import { main, readLineFrom, type CliDeps, type Io } from '../src/cli.js';
import { TwakeAiError } from '../src/errors.js';
import { writePrivateFile } from '../src/files.js';
import { chooseVault, openVault } from '../src/vault.js';
import { matrixKey, OIDC_REFRESH_KEY } from '../src/grants.js';
import { CANCEL } from './helpers/scripted-prompter.js';
import { startFakeIdp, type FakeIdp } from './helpers/fake-idp.js';
import { tempPaths } from './helpers/tmp.js';
import { loadConfig, saveConfig } from '../src/config.js';
import { startFakeCozy, type FakeCozy } from './helpers/fake-cozy.js';
import { startFakeSynapse, type FakeSynapse } from './helpers/fake-synapse.js';
import { fakeNpm, installFakeMcp } from './helpers/fake-mcp.js';
import { prefixDir, serverDir, writeServerManifest } from '../src/installer.js';
import { enterSharedChat, sharedChatFiles, stopSharedChat } from '../src/shared-chat.js';
import { FAKE_HTTP_MCP } from './helpers/fake-http-mcp.js';
import { sharedDeps } from './helpers/shared-chat-deps.js';
import { shortcutPath } from '../src/self-install.js';
import { chmod, mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { readText } from '../src/agents/config-file.js';
import { journalFile } from '../src/journal.js';
import { scriptedPrompter } from './helpers/scripted-prompter.js';
import { cedarConfig, cursorConfig, vscodeConfig } from '../src/agents/locations.js';
import { allowGatewayClient, gatewayFile, gatewayStateFile, gatewayStopFile, loadGatewayClients, recordGatewayState } from '../src/gateway-clients.js';
import { startGateway } from '../src/gateway.js';
import { CATALOG } from '../src/catalog.js';
import { createLocalJWKSet } from 'jose';

const run = promisify(execFile);
const repoRoot = fileURLToPath(new URL('..', import.meta.url));
const version = (JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { version: string }).version;

function captureIo(): Io & { out: string; err: string } {
  const io = {
    out: '',
    err: '',
    stdout: (text: string) => {
      io.out += text;
    },
    stderr: (text: string) => {
      io.err += text;
    },
  };
  return io;
}

let idp: FakeIdp;
beforeEach(async () => {
  idp = await startFakeIdp();
});
afterEach(() => idp.close());

/** A desktop where example.com is a Twake.ai domain whose IdP is the fake one. */
async function testDeps(): Promise<CliDeps & { clock: { t: number } }> {
  const { root, paths } = await tempPaths();
  const clock = { t: 3_000_000 };
  const discovery = { 'm.homeserver': { base_url: 'https://matrix.example.com/' }, 'm.authentication': { issuer: idp.url } };
  return {
    clock,
    paths,
    home: join(root, 'home'),
    interactive: false,
    env: {},
    platform: 'darwin',
    fetch: (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url === 'https://example.com/.well-known/matrix/client') return Response.json(discovery);
      if (url.startsWith('http://127.0.0.1:')) return fetch(input, init);
      throw new TypeError('fetch failed');
    }) as typeof fetch,
    resolveSrv: async () => {
      throw new Error('ENOTFOUND');
    },
    openUrl: async (url) => {
      const atIdp = await fetch(url, { redirect: 'manual' });
      await fetch(atIdp.headers.get('location') ?? '');
    },
    chooseVault: (p) => chooseVault(p, { TWAKE_AI_VAULT: 'file' }),
    now: () => clock.t,
    sleep: async (ms) => void (clock.t += ms / 1000),
    loopbackPorts: [0],
    readLine: async () => '',
    nodePath: '/usr/bin/node',
    cliPath: '/opt/twake-ai/build/bin.js',
  };
}

describe('main', () => {
  it('prints the package version', async () => {
    const io = captureIo();
    expect(await main(['--version'], io, await testDeps())).toBe(0);
    expect(io.out).toBe(`${version}\n`);
  });

  it('prints the usage on stderr and exits 2 for an unknown command or option', async () => {
    for (const argv of [['frobnicate'], ['token'], ['token', 'calendar'], ['login', '--emial', 'x@example.com']]) {
      const io = captureIo();
      expect(await main(argv, io, await testDeps())).toBe(2);
      expect(io.err).toMatch(/usage:/);
      expect(io.out).toBe('');
    }
  });

  it('asks to sign in first when mcp-twake-ai is not set up, with nothing on stdout', async () => {
    const io = captureIo();
    expect(await main(['token', 'mail'], io, await testDeps())).toBe(1);
    expect(io.err).toMatch(/^mcp-twake-ai: .*mcp-twake-ai login/);
    expect(io.out).toBe('');
  });

  it('signs in, then serves tokens and renews them once expired', async () => {
    const deps = await testDeps();
    const login = captureIo();
    expect(await main(['login', '--email', 'alice@example.com'], login, deps)).toBe(0);
    expect(login.out).toContain('Signed in as alice@example.com');
    expect(login.out).toContain('https://alice.twake.example.com');

    const first = captureIo();
    expect(await main(['token', 'project'], first, deps)).toBe(0);
    expect(JSON.parse(first.out)).toEqual({ access_token: expect.stringMatching(/^access-/), expires_at: 3_000_300 });
    expect(first.out.endsWith('}\n')).toBe(true);
    expect(idp.refreshCount).toBe(1);

    deps.clock.t += 1_000;
    const second = captureIo();
    expect(await main(['token', 'mail'], second, deps)).toBe(0);
    expect(JSON.parse(second.out).access_token).not.toBe(JSON.parse(first.out).access_token);
    expect(idp.refreshCount).toBe(2);
  });

  it('serves a token that outlives the browser session of the sign-in', async () => {
    const deps = await testDeps();
    expect(await main(['login', '--email', 'alice@example.com'], captureIo(), deps)).toBe(0);
    idp.endBrowserSession();
    const io = captureIo();
    expect(await main(['token', 'mail'], io, deps)).toBe(0);
    const { access_token } = JSON.parse(io.out) as { access_token: string };
    expect((await fetch(`${idp.url}/userinfo`, { headers: { authorization: `Bearer ${access_token}` } })).status).toBe(200);
  });

  it('keeps, after sign-in, the calendar server that takes the Twake session', async () => {
    const deps = await testDeps();
    const others = deps.fetch;
    deps.fetch = (async (input: string | URL | Request, init?: RequestInit) =>
      String(input) === 'https://twcalendar.example.com/dav/calendars/' && init?.method === 'PROPFIND'
        ? new Response(null, { status: 207 })
        : others(input, init)) as typeof fetch;
    expect(await main(['login', '--email', 'alice@example.com'], captureIo(), deps)).toBe(0);
    const saved = await loadConfig(deps.paths);
    expect(saved?.environment.services.dav).toEqual({ url: 'https://twcalendar.example.com/dav/', source: 'convention', hrefPrefix: '/dav' });
  });

  it('signs in from another device with --no-browser', async () => {
    const io = captureIo();
    expect(await main(['login', '--email', 'alice@example.com', '--no-browser'], io, await testDeps())).toBe(0);
    expect(io.out).toContain('ABCD-EFGH');
  });

  it('tells a foreign domain apart', async () => {
    const io = captureIo();
    expect(await main(['login', '--email', 'bob@example.org'], io, await testDeps())).toBe(1);
    expect(io.err).toMatch(/example\.org/);
  });
});

describe('the mcp-twake-ai process', () => {
  it('exits 1 with the message on stderr and an empty stdout when not set up', { timeout: 30_000 }, async () => {
    const { root } = await tempPaths();
    const result = await run(process.execPath, ['--import', 'tsx', 'src/bin.ts', 'token', 'mail'], {
      cwd: repoRoot,
      env: { ...process.env, TWAKE_AI_HOME: root },
    }).catch((error: { code: number; stdout: string; stderr: string }) => error);
    expect(result).toMatchObject({ code: 1, stdout: '' });
    expect((result as { stderr: string }).stderr).toContain('mcp-twake-ai login');
  });
});

describe('main: second sign-in and failures', () => {
  it('guides in English, even on a French system', async () => {
    const deps = await testDeps();
    deps.interactive = true;
    deps.env = { LANG: 'fr_FR.UTF-8' };
    deps.prompter = scriptedPrompter(['alice@example.com', []]);
    expect(await main(['setup'], captureIo(), deps)).toBe(0);
    const prompter = deps.prompter as ReturnType<typeof scriptedPrompter>;
    expect(prompter.asked).toEqual(['Your Twake.ai email address', 'Which agents should get the Twake.ai servers?']);
    expect(prompter.shown.join('\n')).toContain('Your sovereign Digital Workplace');
  });

  it('runs the guided setup on a terminal when no agent is named', async () => {
    const deps = await testDeps();
    deps.interactive = true;
    deps.prompter = scriptedPrompter(['alice@example.com', [], ['mail']]);
    const io = captureIo();
    expect(await main(['setup'], io, deps)).toBe(0);
    expect((deps.prompter as ReturnType<typeof scriptedPrompter>).shown.join('\n')).toContain('No agent chosen: nothing to do.');
    expect(idp.revoked).toHaveLength(1);
  });

  it('keeps a journal of commands and errors, without tokens', async () => {
    const deps = await testDeps();
    expect(await main(['login', '--email', 'alice@example.com'], captureIo(), deps)).toBe(0);
    expect(await main(['token', 'mail'], captureIo(), deps)).toBe(0);
    expect(await main(['token', 'chat'], captureIo(), deps)).toBe(2);
    const text = await readFile(journalFile(deps.paths), 'utf8');
    expect(text).toContain('login --email alice@example.com → 0');
    expect(text).not.toContain('token mail');
    expect(text).toContain('token chat → 2: A Twake Chat token belongs to an agent');
    expect(text).not.toMatch(/access_token|eyJ/);
  });

  it('signs in again with the client and scope used the first time', async () => {
    const deps = await testDeps();
    expect(await main(['login', '--email', 'alice@example.com', '--client-id', 'my-test-client', '--scope', 'openid offline_access'], captureIo(), deps)).toBe(0);
    idp.lastClientId = undefined;
    idp.lastScope = undefined;
    expect(await main(['login'], captureIo(), deps)).toBe(0);
    expect(idp.lastClientId).toBe('my-test-client');
    expect(idp.lastScope).toBe('openid offline_access');
  });

  it('says where the session is kept', async () => {
    const deps = await testDeps();
    const io = captureIo();
    expect(await main(['login', '--email', 'alice@example.com'], io, deps)).toBe(0);
    expect(io.out).toContain(deps.paths.vaultFile);
  });

  it('signs in even when the saved configuration is damaged', async () => {
    const deps = await testDeps();
    await writePrivateFile(deps.paths.configFile, '{"version":');
    expect(await main(['login', '--email', 'alice@example.com'], captureIo(), deps)).toBe(0);
  });

  it('names the damaged configuration when asked for a token', async () => {
    const deps = await testDeps();
    await writePrivateFile(deps.paths.configFile, '{"version":');
    const io = captureIo();
    expect(await main(['token', 'mail'], io, deps)).toBe(1);
    expect(io.err).toContain(deps.paths.configFile);
    expect(io.err).toContain('mcp-twake-ai login');
  });

  it('reports an identity provider outage on one line, with what to do', async () => {
    const deps = await testDeps();
    expect(await main(['login', '--email', 'alice@example.com'], captureIo(), deps)).toBe(0);
    idp.tokenFailureStatus = 503;
    deps.clock.t += 1_000;
    const io = captureIo();
    expect(await main(['token', 'mail'], io, deps)).toBe(1);
    expect(io.err).toMatch(/^mcp-twake-ai: .*127\.0\.0\.1.*try again.*\n$/);
    expect(io.err.trim()).not.toContain('\n');
    expect(io.out).toBe('');
  });

  it('prints an unexpected error on a single line', async () => {
    const deps = await testDeps();
    deps.chooseVault = async () => {
      throw new Error('first line\nsecond line');
    };
    const io = captureIo();
    expect(await main(['login', '--email', 'alice@example.com'], io, deps)).toBe(1);
    expect(io.err).toBe('mcp-twake-ai: unexpected error: first line\n');
  });
});

describe('main: Twake Drive and Twake Chat', () => {
  let cozy: FakeCozy;
  let synapse: FakeSynapse;
  beforeEach(async () => {
    cozy = await startFakeCozy();
    synapse = await startFakeSynapse();
  });
  afterEach(async () => {
    await cozy.close();
    await synapse.close();
  });

  /** Signed in, with the Drive instance and the homeserver pointing at the fakes. */
  async function signedIn(): Promise<CliDeps & { clock: { t: number } }> {
    const deps = await testDeps();
    expect(await main(['login', '--email', 'alice@example.com'], captureIo(), deps)).toBe(0);
    const config = (await loadConfig(deps.paths))!;
    await saveConfig(deps.paths, {
      ...config,
      environment: { ...config.environment, cozy: { ...config.environment.cozy, instance: cozy.url }, matrix: { homeserver: synapse.url } },
    });
    return deps;
  }

  it('connects Twake Drive in the browser, then serves Drive tokens', async () => {
    const deps = await signedIn();
    const io = captureIo();
    expect(await main(['login', '--drive'], io, deps)).toBe(0);
    expect(io.out).toContain(`Twake Drive connected: ${cozy.url}`);
    const token = captureIo();
    expect(await main(['token', 'drive'], token, deps)).toBe(0);
    expect(JSON.parse(token.out)).toMatchObject({ access_token: expect.stringMatching(/^cozy-access/) });
  });

  it('connects Twake Chat for an agent from another device, then serves its token with the device', async () => {
    const deps = await signedIn();
    deps.platform = 'linux';
    const io = captureIo();
    deps.readLine = async () => {
      const url = /(http:\/\/127\.0\.0\.1:\d+\/_matrix\S+)/.exec(io.out)?.[1] ?? '';
      const atSynapse = await fetch(url, { redirect: 'manual' });
      return atSynapse.headers.get('location') ?? '';
    };
    expect(await main(['login', '--chat', '--agent', 'hermes'], io, deps)).toBe(0);
    expect(io.out).toContain('Twake Chat connected for hermes as @alice:example.com (device DEVICE1)');
    const token = captureIo();
    expect(await main(['token', 'chat', '--agent', 'hermes'], token, deps)).toBe(0);
    expect(JSON.parse(token.out)).toMatchObject({ device_id: 'DEVICE1', user_id: '@alice:example.com' });
  });

  it("shows in status the gateway's Twake Chat once a client may use it, and how to connect it until it is", async () => {
    const deps = await signedIn();
    deps.platform = 'linux';
    await allowGatewayClient(deps.paths, 'cedar', ['chat']);
    // a gateway that is not running, on a port nothing listens on: status asks no gateway of this computer
    const closed = createTcpServer().listen(0, '127.0.0.1');
    await new Promise((resolve) => closed.once('listening', resolve));
    const port = (closed.address() as AddressInfo).port;
    await new Promise((resolve) => closed.close(resolve));
    await (await recordGatewayState(deps.paths, port, new Date())).written();
    const before = captureIo();
    expect(await main(['status', '--no-start'], before, deps)).toBe(1);
    expect(before.out).toContain('  ✗ Twake Chat (gateway): Twake Chat is not connected for gateway: run `mcp-twake-ai login --chat --agent gateway`.\n');
    const io = captureIo();
    deps.readLine = async () => (await fetch(/(http:\/\/127\.0\.0\.1:\d+\/_matrix\S+)/.exec(io.out)?.[1] ?? '', { redirect: 'manual' })).headers.get('location') ?? '';
    expect(await main(['login', '--chat', '--agent', 'gateway'], io, deps)).toBe(0);
    const after = captureIo();
    expect(await main(['status', '--no-start'], after, deps)).toBe(0);
    expect(after.out).toContain('  ✓ Twake Chat (gateway): @alice:example.com (device DEVICE1)\n');
  });

  it('asks to sign in before connecting a service', async () => {
    const io = captureIo();
    expect(await main(['login', '--drive'], io, await testDeps())).toBe(1);
    expect(io.err).toContain('mcp-twake-ai login --email');
  });

  it('needs an agent for Chat, a valid one, and one service at a time', async () => {
    const deps = await signedIn();
    for (const argv of [['login', '--chat'], ['token', 'chat'], ['token', 'chat', '--agent', '../x'], ['login', '--drive', '--chat', '--agent', 'hermes']]) {
      const io = captureIo();
      expect(await main(argv, io, deps)).toBe(2);
      expect(io.out).toBe('');
    }
  });

  it('reports a missing --agent for Chat before anything else, even when nothing is set up', async () => {
    const io = captureIo();
    expect(await main(['token', 'chat'], io, await testDeps())).toBe(2);
    expect(io.err).toContain('--agent');
    expect(io.out).toBe('');
  });

  it('refuses flags that do not go together', async () => {
    const deps = await signedIn();
    for (const argv of [['login', '--agent', 'hermes'], ['login', '--drive', '--email', 'bob@example.com'], ['login', '--chat', '--agent', 'hermes', '--client-id', 'x']]) {
      const io = captureIo();
      expect(await main(argv, io, deps)).toBe(2);
      expect(io.out).toBe('');
    }
  });

  it('gives up cleanly when the input closes before an address is pasted', async () => {
    await expect(readLineFrom(Readable.from([]), new PassThrough(), 'Address: ')).rejects.toMatchObject({ code: 'login_cancelled' });
    expect(await readLineFrom(Readable.from(['http://127.0.0.1:8765/callback?x=1\n']), new PassThrough(), 'Address: ')).toBe(
      'http://127.0.0.1:8765/callback?x=1',
    );
  });

  it('exports for an agent, creating its Chat device and installing the servers first', async () => {
    const deps = await signedIn();
    const npm = fakeNpm(deps.paths);
    deps.runInstall = npm;
    const out = join(deps.paths.dataDir, '..', 'export');
    const io = captureIo();
    expect(await main(['export', '--agent', 'zed', '--services', 'chat', '--out', out], io, deps)).toBe(0);
    expect(io.out).toContain('Twake Chat connected for zed');
    expect(npm.calls[0]).toContain('mcp-twake-chat@0.10.1');
    const servers = JSON.parse(await readFile(join(out, 'mcpServers.json'), 'utf8')).mcpServers;
    expect(servers['twake-chat'].args).toEqual(['/opt/twake-ai/build/bin.js', 'run', 'chat', '--agent', 'zed']);
    expect(io.out).toContain(out);
  });

  it('checks every service before creating a Chat device or installing anything', async () => {
    const deps = await signedIn();
    const npm = fakeNpm(deps.paths);
    deps.runInstall = npm;
    const io = captureIo();
    expect(await main(['export', '--agent', 'zed', '--services', 'drive,chat', '--out', join(deps.paths.dataDir, '..', 'x')], io, deps)).toBe(1);
    expect(io.err).toContain('mcp-twake-ai login --drive');
    expect(synapse.deviceNames).toEqual({});
    expect(npm.calls).toEqual([]);
  });

  it('says how to leave Chat out when it comes by default', async () => {
    const deps = await signedIn();
    deps.runInstall = fakeNpm(deps.paths);
    const io = captureIo();
    expect(await main(['export', '--agent', 'zed', '--out', join(deps.paths.dataDir, '..', 'y')], io, deps)).toBe(0);
    expect(io.out).toContain('--services');
  });

  it('refuses an unknown service in --services', async () => {
    const io = captureIo();
    expect(await main(['export', '--agent', 'zed', '--services', 'mail,calendar'], io, await signedIn())).toBe(2);
  });

  it('asks to connect Drive before serving its tokens', async () => {
    const deps = await signedIn();
    const io = captureIo();
    expect(await main(['token', 'drive'], io, deps)).toBe(1);
    expect(io.err).toContain('mcp-twake-ai login --drive');
  });

  /** Signed in with Twake Mail found, Cursor and VS Code installed (macOS paths: testDeps uses platform darwin). */
  async function readyForSetup() {
    const deps = await signedIn();
    const config = (await loadConfig(deps.paths))!;
    await saveConfig(deps.paths, {
      ...config,
      environment: { ...config.environment, services: { mail: { url: 'https://jmap.example.com/jmap/session', source: 'discovered' } } },
    });
    deps.runInstall = fakeNpm(deps.paths);
    const place = { platform: deps.platform, env: deps.env, home: deps.home };
    const cursor = cursorConfig(place);
    const vscode = vscodeConfig(place);
    await mkdir(dirname(cursor), { recursive: true });
    await mkdir(dirname(vscode), { recursive: true });
    return { deps, cursor, vscode };
  }

  it('shows the plan of each agent and changes nothing without --yes', async () => {
    const { deps, cursor } = await readyForSetup();
    const io = captureIo();
    expect(await main(['setup', '--agents', 'cursor', '--services', 'mail'], io, deps)).toBe(0);
    expect(io.out).toContain(`Cursor (${cursor})`);
    expect(io.out).toMatch(/\+ twake-mail\s+add/);
    expect(io.out).toContain('--yes');
    expect(await readText(cursor)).toBeUndefined();
  });

  it('writes the agents with --yes, then finds nothing to change', async () => {
    const { deps, cursor, vscode } = await readyForSetup();
    const io = captureIo();
    expect(await main(['setup', '--agents', 'cursor,vscode', '--services', 'mail', '--yes'], io, deps)).toBe(0);
    expect(JSON.parse((await readText(cursor))!).mcpServers['twake-mail']).toEqual({
      type: 'stdio',
      command: '/usr/bin/node',
      args: ['/opt/twake-ai/build/bin.js', 'run', 'mail', '--agent', 'cursor'],
    });
    expect(JSON.parse((await readText(vscode))!).servers['twake-mail'].args).toEqual(['/opt/twake-ai/build/bin.js', 'run', 'mail', '--agent', 'vscode']);
    expect(Object.keys((await loadConfig(deps.paths))!.agents!)).toEqual(['cursor', 'vscode']);
    const again = captureIo();
    expect(await main(['setup', '--agents', 'cursor,vscode', '--services', 'mail', '--yes'], again, deps)).toBe(0);
    expect(again.out).toMatch(/= twake-mail\s+unchanged/);
    expect(again.out).toContain('Cursor: already up to date.');
  });

  it('keeps --env variables in config.json with --yes, and nothing without it', async () => {
    const { deps } = await readyForSetup();
    const option = 'mail.JMAP_DEFAULT_FROM=jdoe@example.com';

    const dry = captureIo();
    expect(await main(['setup', '--agents', 'cursor', '--services', 'mail', '--env', option], dry, deps)).toBe(0);
    expect(dry.out).toContain(`would set ${option}`);
    expect((await loadConfig(deps.paths))!.env).toBeUndefined();

    const io = captureIo();
    expect(await main(['setup', '--agents', 'cursor', '--services', 'mail', '--yes', '--env', option], io, deps)).toBe(0);
    expect(io.out).toContain(`set ${option}`);
    expect((await loadConfig(deps.paths))!.env).toEqual({ mail: { JMAP_DEFAULT_FROM: 'jdoe@example.com' } });

    // a later run without --env keeps them
    expect(await main(['setup', '--agents', 'cursor', '--services', 'mail', '--yes'], captureIo(), deps)).toBe(0);
    expect((await loadConfig(deps.paths))!.env).toEqual({ mail: { JMAP_DEFAULT_FROM: 'jdoe@example.com' } });

    // an empty value forgets the variable
    const forget = captureIo();
    expect(await main(['setup', '--agents', 'cursor', '--services', 'mail', '--yes', '--env', 'mail.JMAP_DEFAULT_FROM='], forget, deps)).toBe(0);
    expect(forget.out).toContain('forgot');
    expect(forget.out).not.toContain('would');
    expect((await loadConfig(deps.paths))!.env).toBeUndefined();
  });

  it('refuses an invalid --env before signing in to the account given with --email', async () => {
    const deps = await testDeps();
    const io = captureIo();
    expect(await main(['setup', '--email', 'alice@example.com', '--agents', 'cursor', '--env', 'dav.LD_PRELOAD=/tmp/x.so'], io, deps)).toBe(2);
    // no sign-in happened, so no configuration was written
    expect(await loadConfig(deps.paths)).toBeUndefined();
  });

  it('refuses --env options that name an unknown service or carry a secret', async () => {
    const { deps } = await readyForSetup();
    const base = ['setup', '--agents', 'cursor', '--services', 'mail', '--yes', '--env'];
    expect(await main([...base, 'calendar.FOO=1'], captureIo(), deps)).toBe(2);
    expect(await main([...base, 'mail.lower=1'], captureIo(), deps)).toBe(2);
    expect(await main([...base, 'mail.JMAP_TOKEN=abc'], captureIo(), deps)).toBe(2);
    expect((await loadConfig(deps.paths))!.env).toBeUndefined();
  });

  it('leaves an entry configured by hand unless --force', async () => {
    const { deps, cursor } = await readyForSetup();
    await writeFile(cursor, JSON.stringify({ mcpServers: { 'twake-mail': { command: 'my-mail' } } }));
    const io = captureIo();
    expect(await main(['setup', '--agents', 'cursor', '--services', 'mail', '--yes'], io, deps)).toBe(1);
    expect(io.out).toContain('replaces an entry configured outside mcp-twake-ai: add --force');
    expect(JSON.parse((await readText(cursor))!).mcpServers['twake-mail']).toEqual({ command: 'my-mail' });
    expect(await main(['setup', '--agents', 'cursor', '--services', 'mail', '--yes', '--force'], captureIo(), deps)).toBe(0);
    expect(JSON.parse((await readText(cursor))!).mcpServers['twake-mail'].command).toBe('/usr/bin/node');
  });

  it('removes the entries of the services left out', async () => {
    const { deps, cursor } = await readyForSetup();
    expect(await main(['setup', '--agents', 'cursor', '--services', 'mail,chat', '--yes'], captureIo(), deps)).toBe(0);
    expect(Object.keys(JSON.parse((await readText(cursor))!).mcpServers)).toEqual(['twake-chat', 'twake-mail']);
    const io = captureIo();
    expect(await main(['setup', '--agents', 'cursor', '--services', 'mail', '--yes'], io, deps)).toBe(0);
    expect(io.out).toMatch(/- twake-chat\s+remove/);
    expect(Object.keys(JSON.parse((await readText(cursor))!).mcpServers)).toEqual(['twake-mail']);
  });

  it('creates the Chat device of each agent it configures', async () => {
    const { deps } = await readyForSetup();
    const io = captureIo();
    expect(await main(['setup', '--agents', 'cursor', '--services', 'chat', '--yes'], io, deps)).toBe(0);
    expect(io.out).toContain('Twake Chat gets a device for: cursor.');
    expect(Object.values(synapse.deviceNames)).toEqual(['Twake AI · cursor']);
  });

  it('leaves out an agent that is not installed, and says which ones are', async () => {
    const { deps } = await readyForSetup();
    const io = captureIo();
    // an agent asked for and not installed: the setup is not complete
    expect(await main(['setup', '--agents', 'claude-desktop,cursor', '--services', 'mail', '--yes'], io, deps)).toBe(1);
    expect(io.out).toContain('Claude Desktop: not found on this computer');
    const usage = captureIo();
    expect(await main(['setup'], usage, deps)).toBe(2);
    expect(usage.err).toContain('found here: cursor, vscode');
  });

  it('refuses an agent it does not configure, pointing to export', async () => {
    const io = captureIo();
    expect(await main(['setup', '--agents', 'zed'], io, (await readyForSetup()).deps)).toBe(2);
    expect(io.err).toContain('use export');
  });

  it('goes on with the other agents when one has an entry emptied by hand', async () => {
    const { deps, cursor } = await readyForSetup();
    await mkdir(join(deps.home, '.hermes'), { recursive: true });
    await writeFile(join(deps.home, '.hermes', 'config.yaml'), 'mcp_servers:\n  twake_mail:\n');
    const io = captureIo();
    // the emptied entry is left alone without --force: exit 1, Cursor written all the same
    expect(await main(['setup', '--agents', 'hermes,cursor', '--services', 'mail', '--yes'], io, deps)).toBe(1);
    expect(io.out).toMatch(/! twake_mail\s+replaces an entry configured outside mcp-twake-ai/);
    expect(JSON.parse((await readText(cursor))!).mcpServers).toHaveProperty('twake-mail');
  });

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)('goes on with the other agents when a file cannot be read, naming it', async () => {
    const { deps, cursor, vscode } = await readyForSetup();
    await writeFile(cursor, '{}');
    await chmod(cursor, 0o000);
    try {
      const io = captureIo();
      expect(await main(['setup', '--agents', 'cursor,vscode', '--services', 'mail', '--yes'], io, deps)).toBe(1);
      expect(io.out).toContain(`Cursor: `);
      expect(io.out).toContain(cursor);
      expect(JSON.parse((await readText(vscode))!).servers).toHaveProperty('twake-mail');
    } finally {
      await chmod(cursor, 0o600);
    }
  });

  it('reports a damaged agent file and still writes the others', async () => {
    const { deps, cursor, vscode } = await readyForSetup();
    await writeFile(vscode, '{"servers": {');
    const io = captureIo();
    expect(await main(['setup', '--agents', 'cursor,vscode', '--services', 'mail', '--yes'], io, deps)).toBe(1);
    expect(io.out).toContain(`VS Code: ${vscode} is not valid JSON`);
    expect(JSON.parse((await readText(cursor))!).mcpServers).toHaveProperty('twake-mail');
    expect(await readText(vscode)).toBe('{"servers": {');
  });

  it('shows the health of the session, Drive, Chat and every entry', async () => {
    const { deps } = await readyForSetup();
    // an entry is only in place when its node exists: the real one, wherever this machine keeps it
    deps.nodePath = process.execPath;
    expect(await main(['login', '--drive'], captureIo(), deps)).toBe(0);
    expect(await main(['setup', '--agents', 'cursor', '--services', 'mail,chat', '--yes'], captureIo(), deps)).toBe(0);
    const io = captureIo();
    expect(await main(['status', '--no-start'], io, deps)).toBe(0);
    expect(io.out).toContain('✓ Twake session: alice@example.com');
    expect(io.out).toContain(`✓ Twake Drive: ${cozy.url}`);
    expect(io.out).toContain('Cursor');
    expect(io.out).toMatch(/✓ twake-mail\s+in place/);
    expect(io.out).toMatch(/✓ Twake Chat \(cursor\): @alice:example.com/);
  });

  it("shows the agent's shared Chat server while it answers", { timeout: 30_000 }, async () => {
    const { deps } = await readyForSetup();
    deps.nodePath = process.execPath;
    expect(await main(['setup', '--agents', 'cursor', '--services', 'mail,chat', '--yes'], captureIo(), deps)).toBe(0);
    const device = (await loadConfig(deps.paths))!.chat!.cursor!.deviceId;
    await installFakeMcp(deps.paths, 'chat', FAKE_HTTP_MCP, undefined, { twake: { sharedHttp: 1 } });
    const server = await enterSharedChat('cursor', sharedDeps(deps.paths, { agent: 'cursor', device: () => device }));
    try {
      const io = captureIo();
      expect(await main(['status', '--no-start'], io, deps)).toBe(0);
      expect(io.out).toMatch(new RegExp(`shared server: pid ${server.pid}, up since \\S+, device ${device}`));
    } finally {
      await stopSharedChat('cursor', { paths: deps.paths });
    }
    const after = captureIo();
    expect(await main(['status', '--no-start'], after, deps)).toBe(0);
    expect(after.out).not.toContain('shared server');
  });

  it('says what is wrong, and exits with 1', async () => {
    const { deps, cursor } = await readyForSetup();
    expect(await main(['setup', '--agents', 'cursor', '--services', 'mail', '--yes'], captureIo(), deps)).toBe(0);
    const servers = JSON.parse((await readText(cursor))!);
    servers.mcpServers['twake-mail'].args.push('--debug');
    await writeFile(cursor, JSON.stringify(servers));
    // no cached token: the session check asks the IdP, which refuses
    await rm(deps.paths.tokensDir, { recursive: true, force: true });
    idp.tokenFailureStatus = 400;
    const io = captureIo();
    expect(await main(['status', '--no-start'], io, deps)).toBe(1);
    expect(io.out).toMatch(/✗ Twake session: /);
    expect(io.out).toMatch(/! twake-mail\s+changed by hand/);
  });

  it('starts each server through its entry', async () => {
    const { deps } = await readyForSetup();
    deps.nodePath = process.execPath;
    expect(await main(['setup', '--agents', 'cursor', '--services', 'mail', '--yes'], captureIo(), deps)).toBe(0);
    const io = captureIo();
    expect(await main(['status', '--agents', 'cursor'], io, deps)).toBe(1);
    // the entry starts /opt/twake-ai/build/bin.js, which does not exist here: the handshake says so
    expect(io.out).toMatch(/✗ twake-mail\s+.*(Cannot find module|MODULE_NOT_FOUND|stopped)/);
  });

  it('says when an agent is not installed or has no Twake.ai entry, and exits with 1', async () => {
    const { deps } = await readyForSetup();
    const io = captureIo();
    expect(await main(['status', '--agents', 'claude-desktop,cursor', '--no-start'], io, deps)).toBe(1);
    expect(io.out).toMatch(/Claude Desktop .*\n  ✗ not found on this computer/);
    expect(io.out).toMatch(/Cursor .*\n  no Twake.ai entry: run setup/);
  });

  it('logs out with exit code 1 when a revocation fails, naming it', async () => {
    const { deps } = await readyForSetup();
    idp.close();
    const io = captureIo();
    expect(await main(['logout'], io, deps)).toBe(1);
    expect(io.out).toMatch(/✗ Twake session: /);
  });

  it('prints the environment run would build', async () => {
    const { deps } = await readyForSetup();
    const io = captureIo();
    expect(await main(['status', '--print-env', 'mail', '--agent', 'cursor'], io, deps)).toBe(0);
    expect(io.out).toContain('JMAP_SESSION_URL=https://jmap.example.com/jmap/session\n');
    expect(io.out).toContain("JMAP_TOKEN_COMMAND='/usr/bin/node' '/opt/twake-ai/build/bin.js' 'token' 'mail'\n");
  });

  it('still accepts the deprecated status --env, and says so on stderr', async () => {
    const { deps } = await readyForSetup();
    const io = captureIo();
    expect(await main(['status', '--env', 'mail'], io, deps)).toBe(0);
    // stdout stays the environment itself, for the scripts that read it
    expect(io.out).toContain('JMAP_SESSION_URL=https://jmap.example.com/jmap/session\n');
    expect(io.out).not.toContain('deprecated');
    expect(io.err).toContain('deprecated');
  });

  it('ignores --env when --print-env is given, and says so', async () => {
    const { deps } = await readyForSetup();
    const io = captureIo();
    expect(await main(['status', '--print-env', 'mail', '--env', 'dav'], io, deps)).toBe(0);
    expect(io.out).toContain('JMAP_SESSION_URL=');
    // the dav environment was not printed as well
    expect(io.out).not.toContain('DAV_');
    expect(io.err).toContain('ignored');
  });

  it('logs out of everything, then token asks to sign in again', async () => {
    const deps = await signedIn();
    expect(await main(['login', '--drive'], captureIo(), deps)).toBe(0);
    expect(await main(['login', '--chat', '--agent', 'hermes'], captureIo(), deps)).toBe(0);
    const io = captureIo();
    expect(await main(['logout'], io, deps)).toBe(0);
    expect(io.out).toContain('✓ Twake session revoked');
    expect(io.out).toContain('✓ Twake Chat device of hermes signed out');
    expect(cozy.deleted).toHaveLength(1);
    const token = captureIo();
    expect(await main(['token', 'mail'], token, deps)).toBe(1);
    expect(token.err).toContain('mcp-twake-ai login');
  });

  it('shows what uninstall removes, then removes it with --yes', async () => {
    const { deps, cursor } = await readyForSetup();
    expect(await main(['setup', '--agents', 'cursor,vscode', '--services', 'mail,chat', '--yes'], captureIo(), deps)).toBe(0);
    await mkdir(join(deps.paths.dataDir, 'chat', 'cursor', 'DEVICE1'), { recursive: true });
    const plan = captureIo();
    expect(await main(['uninstall'], plan, deps)).toBe(0);
    expect(plan.out).toMatch(/- twake-mail\s+remove/);
    expect(plan.out).toContain('Nothing was changed');
    expect(JSON.parse((await readText(cursor))!).mcpServers).toHaveProperty('twake-mail');
    const io = captureIo();
    expect(await main(['uninstall', '--yes'], io, deps)).toBe(0);
    expect(JSON.parse((await readText(cursor))!).mcpServers).toEqual({});
    expect(await loadConfig(deps.paths)).toBeUndefined();
    expect(await readText(join(prefixDir(deps.paths), 'mcp-twake-mail', 'package.json'))).toBeUndefined();
    expect(io.out).toContain(`Twake Chat stores kept in ${join(deps.paths.dataDir, 'chat')}`);
    expect(synapse.loggedOut).toHaveLength(2);
    // the journal goes with the rest, and the uninstall itself does not bring it back
    expect(await stat(journalFile(deps.paths)).then(() => true, () => false)).toBe(false);
  });

  it('keeps an entry changed by hand unless --force, and the Chat stores unless asked', async () => {
    const { deps, cursor } = await readyForSetup();
    expect(await main(['setup', '--agents', 'cursor', '--services', 'mail', '--yes'], captureIo(), deps)).toBe(0);
    const servers = JSON.parse((await readText(cursor))!);
    servers.mcpServers['twake-mail'].env = { DEBUG: '1' };
    await writeFile(cursor, JSON.stringify(servers));
    await mkdir(join(deps.paths.dataDir, 'chat', 'cursor'), { recursive: true });
    const io = captureIo();
    expect(await main(['uninstall', '--yes', '--delete-chat-stores'], io, deps)).toBe(1);
    expect(io.out).toContain('left as they are: twake-mail');
    expect(JSON.parse((await readText(cursor))!).mcpServers['twake-mail'].env).toEqual({ DEBUG: '1' });
    expect(await stat(join(deps.paths.dataDir, 'chat')).then(() => true, () => false)).toBe(false);
    // what is left stays recorded, so that --force can still remove it
    expect((await loadConfig(deps.paths))?.agents?.cursor?.entries).toHaveProperty('twake-mail');
    expect(await main(['uninstall', '--yes', '--force'], captureIo(), deps)).toBe(0);
    expect(JSON.parse((await readText(cursor))!).mcpServers).toEqual({});
    expect(await loadConfig(deps.paths)).toBeUndefined();
  });

  it('keeps the Chat stores, --delete-chat-stores or not, while a shared Chat server does not stop', async () => {
    const { deps } = await readyForSetup();
    expect(await main(['login', '--chat', '--agent', 'hermes'], captureIo(), deps)).toBe(0);
    const files = sharedChatFiles(deps.paths, 'hermes');
    await mkdir(files.dir, { recursive: true, mode: 0o700 });
    const stranger = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
    // a port that takes connections and never answers: a server too busy to, or hung
    const silent = await new Promise<{ port: number; close(): void }>((resolve) => {
      const server = createTcpServer(() => {});
      server.listen(0, '127.0.0.1', () => resolve({ port: (server.address() as AddressInfo).port, close: () => server.close() }));
    });
    try {
      const state = { version: 1, pid: stranger.pid, url: `http://127.0.0.1:${silent.port}/mcp`, token: 'f'.repeat(64), userId: '@alice:example.com', deviceId: 'DEVICE1', serverVersion: '0.7.0', startedAt: '' };
      await writeFile(files.state, JSON.stringify(state), { mode: 0o600 });
      const io = captureIo();
      expect(await main(['uninstall', '--yes', '--delete-chat-stores'], io, deps)).toBe(1);
      expect(io.out).toContain(`pid ${stranger.pid}`);
      expect(io.out).toContain(`Twake Chat stores kept in ${join(deps.paths.dataDir, 'chat')}`);
      expect(await stat(files.state).then(() => true, () => false)).toBe(true);
      // the rest is gone, and the process is alive: nothing was signalled
      expect(await loadConfig(deps.paths)).toBeUndefined();
      expect(() => process.kill(stranger.pid!, 0)).not.toThrow();
    } finally {
      stranger.kill('SIGKILL');
      silent.close();
    }
  });

  it('refuses to uninstall over a configuration it cannot read, unless --force', async () => {
    const { deps } = await readyForSetup();
    expect(await main(['setup', '--agents', 'cursor', '--services', 'mail', '--yes'], captureIo(), deps)).toBe(0);
    await writeFile(deps.paths.configFile, '{ damaged');
    const io = captureIo();
    expect(await main(['uninstall', '--yes'], io, deps)).toBe(1);
    expect(io.err).toContain('--force');
    expect(await stat(prefixDir(deps.paths)).then(() => true, () => false)).toBe(true);
    expect(await main(['uninstall', '--yes', '--force'], captureIo(), deps)).toBe(0);
    expect(await stat(prefixDir(deps.paths)).then(() => true, () => false)).toBe(false);
    expect(await stat(deps.paths.configFile).then(() => true, () => false)).toBe(false);
  });

  it('signs in first with --email when there is no session yet', async () => {
    const deps = await testDeps();
    await mkdir(join(deps.home, '.cursor'), { recursive: true });
    deps.runInstall = fakeNpm(deps.paths);
    const io = captureIo();
    expect(await main(['setup', '--email', 'alice@example.com', '--agents', 'cursor', '--services', 'chat'], io, deps)).toBe(0);
    expect(io.out).toContain('Signed in as alice@example.com');
    expect(io.out).toContain('Nothing was changed');
  });

  /** As if run by npx: the CLI sits in npx's cache, and npm installs mcp-twake-ai itself into the prefix. */
  function underNpx(deps: CliDeps): string {
    deps.cliPath = join(deps.home, '.npm', '_npx', 'abc', 'node_modules', 'mcp-twake-ai', 'build', 'bin.js');
    deps.runInstall = fakeNpm(deps.paths);
    return join(serverDir(deps.paths, 'mcp-twake-ai'), 'node_modules', 'mcp-twake-ai');
  }

  it('under npx, export too points to the copy installed in the prefix', async () => {
    const { deps } = await readyForSetup();
    const installed = underNpx(deps);
    const out = join(deps.paths.dataDir, '..', 'export-npx');
    expect(await main(['export', '--agent', 'zed', '--services', 'mail', '--out', out], captureIo(), deps)).toBe(0);
    expect(JSON.parse(await readFile(join(out, 'mcpServers.json'), 'utf8')).mcpServers['twake-mail'].args[0]).toBe(join(installed, 'build', 'bin.js'));
    expect(await readText(join(installed, 'package.json'))).toBeDefined();
    const env = captureIo();
    expect(await main(['status', '--print-env', 'mail'], env, deps)).toBe(0);
    expect(env.out).not.toContain('_npx');
  });

  it('under npx, installs itself into the prefix, points the entries there and adds a shortcut', async () => {
    const { deps, cursor } = await readyForSetup();
    const installed = underNpx(deps);
    const io = captureIo();
    expect(await main(['setup', '--agents', 'cursor', '--services', 'mail', '--yes'], io, deps)).toBe(0);
    expect(JSON.parse((await readText(cursor))!).mcpServers['twake-mail'].args[0]).toBe(join(installed, 'build', 'bin.js'));
    const shortcut = shortcutPath({ platform: deps.platform, env: deps.env, home: deps.home });
    expect(await readText(shortcut)).toContain(join(installed, 'build', 'bin.js'));
    expect(io.out).toContain('to your PATH');
    const removed = captureIo();
    expect(await main(['uninstall', '--yes'], removed, deps)).toBe(0);
    expect(await readText(shortcut)).toBeUndefined();
    // run from npx's cache, nothing was installed globally: no npm uninstall -g to suggest
    expect(removed.out).not.toContain('npm uninstall -g');
  });

  it('giving up after signing in again keeps the session, Drive and Chat that were there before', async () => {
    const deps = await signedIn();
    expect(await main(['login', '--drive'], captureIo(), deps)).toBe(0);
    expect(await main(['login', '--chat', '--agent', 'hermes'], captureIo(), deps)).toBe(0);
    const before = await (await openVault('file', deps.paths)).get(OIDC_REFRESH_KEY);
    deps.interactive = true;
    deps.prompter = scriptedPrompter([false, 'alice@example.com', CANCEL]);
    expect(await main(['setup'], captureIo(), deps)).toBe(1);
    expect(cozy.deleted).toEqual([]);
    expect(synapse.loggedOut).toEqual([]);
    expect(idp.revoked).toHaveLength(1);
    expect(idp.revoked).not.toContain(before);
    expect(await (await openVault('file', deps.paths)).get(OIDC_REFRESH_KEY)).toBe(before);
    expect((await loadConfig(deps.paths))?.drive).toBeDefined();
    expect(await main(['token', 'mail'], captureIo(), deps)).toBe(0);
    expect(await main(['token', 'chat', '--agent', 'hermes'], captureIo(), deps)).toBe(0);
  });

  it('asks for the email again after a logout, the configuration being still there', async () => {
    const deps = await signedIn();
    expect(await main(['logout'], captureIo(), deps)).toBe(0);
    deps.interactive = true;
    deps.prompter = scriptedPrompter(['alice@example.com', []]);
    expect(await main(['setup'], captureIo(), deps)).toBe(0);
    expect((deps.prompter as ReturnType<typeof scriptedPrompter>).asked[0]).toBe('Your Twake.ai email address');
  });

  it('signs in again with --email after a logout, or for another account', async () => {
    const deps = await signedIn();
    await mkdir(join(deps.home, '.cursor'), { recursive: true });
    expect(await main(['logout'], captureIo(), deps)).toBe(0);
    const again = captureIo();
    expect(await main(['setup', '--email', 'alice@example.com', '--agents', 'cursor', '--services', 'chat'], again, deps)).toBe(0);
    expect(again.out).toContain('Signed in as alice@example.com');
    const other = captureIo();
    expect(await main(['setup', '--email', 'bob@example.com', '--agents', 'cursor', '--services', 'chat'], other, deps)).toBe(0);
    expect(other.out).toContain('Signed in as bob@example.com');
  });

  it('on a terminal, setup --email starts the guided setup without asking the email', async () => {
    const deps = await testDeps();
    deps.interactive = true;
    deps.prompter = scriptedPrompter([[]]);
    expect(await main(['setup', '--email', 'alice@example.com'], captureIo(), deps)).toBe(0);
    const prompter = deps.prompter as ReturnType<typeof scriptedPrompter>;
    expect(prompter.asked).toEqual(['Which agents should get the Twake.ai servers?']);
    // the sign-in was made by this setup: giving up revokes it
    expect(idp.revoked).toHaveLength(1);
  });

  it('offers only the services found for the account', async () => {
    const deps = await signedIn();
    deps.interactive = true;
    deps.prompter = scriptedPrompter([true, ['cursor'], CANCEL]);
    expect(await main(['setup'], captureIo(), deps)).toBe(1);
    // the account has a Drive instance and no Mail, Calendar, Space or Project found
    expect((deps.prompter as ReturnType<typeof scriptedPrompter>).offered['Which services?']).toEqual(['drive', 'chat']);
  });

  it('says that the guided setup needs a terminal when there is none', async () => {
    const deps = await testDeps();
    const io = captureIo();
    expect(await main(['setup'], io, deps)).toBe(2);
    expect(io.err).toContain('run it in a terminal for the guided setup');
  });

  it('refuses --services or --force without --agents on a terminal', async () => {
    const deps = await testDeps();
    deps.interactive = true;
    const io = captureIo();
    expect(await main(['setup', '--services', 'mail'], io, deps)).toBe(2);
    expect(io.err).toContain('--agents');
  });

  it('exits with 1 when an entry was left alone for lack of --force, naming it', async () => {
    const { deps, cursor } = await readyForSetup();
    await writeFile(cursor, JSON.stringify({ mcpServers: { 'twake-mail': { command: 'my-mail' } } }));
    const io = captureIo();
    expect(await main(['setup', '--agents', 'cursor', '--services', 'mail', '--yes'], io, deps)).toBe(1);
    expect(io.out).toContain('left as they are: twake-mail');
  });

  it('exits with 1 when an agent named is not installed, and says why for Claude Code', async () => {
    const { deps } = await readyForSetup();
    const io = captureIo();
    expect(await main(['setup', '--agents', 'claude-code,cursor', '--services', 'mail', '--yes'], io, deps)).toBe(1);
    expect(io.out).toContain('Claude Code: the claude command is not in PATH, left out.');
  });

  it('does not suggest --yes when no agent can be set up', async () => {
    const { deps } = await readyForSetup();
    const io = captureIo();
    expect(await main(['setup', '--agents', 'claude-desktop', '--services', 'mail'], io, deps)).toBe(1);
    expect(io.out).not.toContain('--yes');
  });

  it('keeps the Chat stores and other files when the cache and data folders are one', async () => {
    const { deps } = await readyForSetup();
    const shared = join(deps.home, 'shared');
    deps.paths = { ...deps.paths, cacheDir: shared, tokensDir: join(shared, 'tokens'), dataDir: shared };
    await mkdir(join(shared, 'chat', 'cursor'), { recursive: true });
    await writeFile(join(shared, 'someone-else.txt'), 'keep');
    expect(await main(['uninstall', '--yes'], captureIo(), deps)).toBe(0);
    expect(await readText(join(shared, 'someone-else.txt'))).toBe('keep');
    expect(await stat(join(shared, 'chat', 'cursor')).then(() => true, () => false)).toBe(true);
  });

  it('shows what uninstall revoked, and exits with 1 when a revocation failed', async () => {
    const { deps } = await readyForSetup();
    const ok = captureIo();
    idp.close();
    expect(await main(['uninstall', '--yes'], ok, deps)).toBe(1);
    expect(ok.out).toMatch(/✗ Twake session: /);
  });

  it('shows the revocations uninstall made', async () => {
    const { deps } = await readyForSetup();
    const io = captureIo();
    expect(await main(['uninstall', '--yes'], io, deps)).toBe(0);
    expect(io.out).toContain('✓ Twake session revoked');
  });

  it('shows the guided setup a plan without command-line hints', async () => {
    const { deps, cursor } = await readyForSetup();
    await writeFile(cursor, JSON.stringify({ mcpServers: { 'twake-mail': { command: 'my-mail' } } }));
    deps.interactive = true;
    deps.prompter = scriptedPrompter([true, ['cursor'], ['mail'], false, CANCEL]);
    expect(await main(['setup'], captureIo(), deps)).toBe(1);
    const shown = (deps.prompter as ReturnType<typeof scriptedPrompter>).shown.join('\n');
    expect(shown).toContain('twake-mail');
    expect(shown).not.toContain('--force');
  });

  it('leaves no journal behind even when a revocation fails during uninstall', async () => {
    const { deps } = await readyForSetup();
    idp.close();
    expect(await main(['uninstall', '--yes'], captureIo(), deps)).toBe(1);
    expect(await stat(journalFile(deps.paths)).then(() => true, () => false)).toBe(false);
  });

  it('exits with 0 when the user of the guided setup declines a replacement', async () => {
    const { deps, cursor } = await readyForSetup();
    await writeFile(cursor, JSON.stringify({ mcpServers: { 'twake-mail': { command: 'my-mail' } } }));
    deps.interactive = true;
    deps.prompter = scriptedPrompter([true, ['cursor'], ['mail'], false, true]);
    expect(await main(['setup'], captureIo(), deps)).toBe(0);
    expect(JSON.parse((await readText(cursor))!).mcpServers['twake-mail']).toEqual({ command: 'my-mail' });
  });
});

describe('main: gateway', () => {
  it('allows a client for some services, prints their addresses, then removes it', async () => {
    const deps = await testDeps();
    const allow = captureIo();
    expect(await main(['gateway', 'allow', 'cedar', '--services', 'mail,dav'], allow, deps)).toBe(0);
    expect(allow.out).toBe(
      [
        'cedar may use mail, dav through the gateway, all at one address:',
        '  http://127.0.0.1:8790/mcp',
        'or each at its own:',
        '  http://127.0.0.1:8790/mail',
        '  http://127.0.0.1:8790/dav',
        '',
      ].join('\n'),
    );
    expect(allow.err).toContain('twake-ai-gateway');
    expect(await loadGatewayClients(deps.paths)).toEqual({ cedar: { services: ['mail', 'dav'] } });
    // every service when none is named, Twake Chat included
    const every = captureIo();
    expect(await main(['gateway', 'allow', 'other', '--port', '9000'], every, deps)).toBe(0);
    expect((await loadGatewayClients(deps.paths)).other).toEqual({ services: ['mail', 'dav', 'drive', 'chat', 'space', 'project'] });
    expect(every.out).toContain('  http://127.0.0.1:9000/chat\n');
    const remove = captureIo();
    expect(await main(['gateway', 'remove', 'cedar'], remove, deps)).toBe(0);
    expect(remove.out).toBe('cedar can no longer use the gateway.\n');
    expect(Object.keys(await loadGatewayClients(deps.paths))).toEqual(['other']);
    const again = captureIo();
    expect(await main(['gateway', 'remove', 'cedar'], again, deps)).toBe(0);
    expect(again.out).toBe('cedar was not allowed.\n');
  });

  it('lets a client write where --write says, and only read once it is allowed again without it', async () => {
    const deps = await testDeps();
    const allow = async (...args: string[]) => {
      const io = captureIo();
      return { code: await main(['gateway', 'allow', 'cedar', ...args], io, deps), ...io };
    };
    const both = await allow('--services', 'mail,dav', '--write', 'mail,dav');
    expect(both.code).toBe(0);
    expect(both.out).toMatch(/\nIt may also write:\n {2}mail: send_email, reply_email, add_label, create_draft, reply_draft\n {2}dav: create_event\n$/);
    // what the gateway cannot check is the user's to know
    expect(both.err).toContain('Let a client write only if it shows you each of these calls in full and waits for your answer: the gateway cannot check that you approved.\n');
    expect(await loadGatewayClients(deps.paths)).toEqual({ cedar: { services: ['mail', 'dav'], write: ['mail', 'dav'] } });
    const less = await allow('--services', 'mail,dav', '--write', 'dav');
    expect(less.out).toMatch(/\nIt may also write:\n {2}dav: create_event\nIt may no longer write to mail\.\n$/);
    const none = await allow('--services', 'mail,dav');
    expect(none.out).toMatch(/\/dav\nIt may no longer write to dav\.\n$/);
    expect(none.err).not.toContain('write');
    expect(await loadGatewayClients(deps.paths)).toEqual({ cedar: { services: ['mail', 'dav'] } });
    for (const [args, why] of [
      [['--write', 'chat'], '--write takes some of mail, dav, not chat.'],
      [['--write', ''], '--write takes some of mail, dav.'],
      [['--services', 'chat,dav', '--write', 'mail,dav'], '--write names mail, which --services leaves out: name it in both.'],
    ] as const) {
      const refused = await allow(...args);
      expect([refused.code, refused.err], args.join(' ')).toEqual([2, expect.stringContaining(why)]);
    }
    expect(await loadGatewayClients(deps.paths)).toEqual({ cedar: { services: ['mail', 'dav'] } });
  });

  it('loses its clients with uninstall, even without a configuration to read', async () => {
    const deps = await testDeps();
    // no gateway answers here, whatever runs on this computer
    deps.fetch = (async () => {
      throw new TypeError('fetch failed');
    }) as unknown as typeof fetch;
    await allowGatewayClient(deps.paths, 'cedar', ['mail']);
    await (await recordGatewayState(deps.paths, 8790, new Date())).written();
    expect(await main(['uninstall', '--yes'], captureIo(), deps)).toBe(0);
    expect(await stat(gatewayFile(deps.paths)).then(() => true, () => false)).toBe(false);
    expect(await stat(gatewayStateFile(deps.paths)).then(() => true, () => false)).toBe(false);
    // nor the stop it asked on the way
    expect(await stat(gatewayStopFile(deps.paths)).then(() => true, () => false)).toBe(false);
  });

  it('shows in status whether the gateway answers, then its clients and their last call', { timeout: 30_000 }, async () => {
    const deps = await testDeps();
    expect(await main(['login', '--email', 'alice@example.com'], captureIo(), deps)).toBe(0);
    await allowGatewayClient(deps.paths, 'cedar', ['mail', 'dav'], ['mail']);
    await allowGatewayClient(deps.paths, 'other', ['mail']);
    const running = await startGateway({
      port: 0,
      account: async () => ({ issuer: idp.url, email: 'alice@example.com' }),
      keys: createLocalJWKSet({ keys: [] }),
      clients: async () => ({}),
      reach: async () => {
        throw new Error('no server in this test');
      },
      version: '0',
    });
    const state = await recordGatewayState(deps.paths, running.port, new Date('2026-12-11T08:00:00Z'));
    state.called('cedar', 'mail', new Date('2026-12-11T09:14:03Z'));
    await state.written();
    const up = captureIo();
    expect(await main(['status', '--no-start'], up, deps)).toBe(0);
    expect(up.out).toContain(`✓ Gateway: answering at ${running.url}, since 2026-12-11T08:00:00.000Z\n  cedar: mail, dav; may write to mail; last call 2026-12-11T09:14:03.000Z (mail)\n  other: mail; no call yet\n`);
    await running.close();
    const down = captureIo();
    // a gateway started by hand may be stopped: said, without failing status
    expect(await main(['status', '--no-start'], down, deps)).toBe(0);
    expect(down.out).toContain(`! Gateway: not answering at ${running.url} (mcp-twake-ai gateway start starts it)\n`);
  });

  /** A computer whose service manager only records what it is told, and whose gateway answers once something started it. */
  async function serviceDesktop(platform: NodeJS.Platform) {
    const deps = await testDeps();
    const ran: string[] = [];
    const detached: string[][] = [];
    const gateway = { up: false, inRunKey: false };
    deps.platform = platform;
    deps.serviceRunner = async (file, args) => {
      const command = [file, ...args].join(' ');
      ran.push(command);
      if (/^(launchctl (bootstrap|kickstart)|systemctl --user (re)?start)/.test(command)) gateway.up = true;
      if (/^(launchctl bootout|systemctl --user disable)/.test(command)) gateway.up = false;
      if (file === 'reg' && args[0] === 'add') gateway.inRunKey = true;
      if (file === 'reg' && args[0] === 'delete') gateway.inRunKey = false;
      if (file === 'reg' && args[0] === 'query' && !gateway.inRunKey) throw new Error('reg: the value does not exist');
      return { stdout: '', stderr: '' };
    };
    deps.detach = async (command, args) => {
      detached.push([command, ...args]);
      gateway.up = true;
    };
    const npm = fakeNpm(deps.paths);
    deps.runInstall = async (command, args) => {
      ran.push(`npm ${args.at(-1)}`);
      await npm(command, args);
    };
    const passThrough = deps.fetch;
    deps.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith('/.well-known/oauth-protected-resource/mail') && /^http:\/\/127\.0\.0\.1:(8790|9000)\//.test(url)) {
        if (gateway.up) return Response.json({ resource_name: 'Twake Mail (read-only), through mcp-twake-ai' });
        throw new TypeError('fetch failed');
      }
      // the homeserver signs the gateway's Chat device out (logout, uninstall)
      if (url.endsWith('/_matrix/client/v3/logout')) return Response.json({});
      return passThrough(input, init);
    }) as typeof fetch;
    expect(await main(['login', '--email', 'alice@example.com'], captureIo(), deps)).toBe(0);
    // its Twake Chat server installed and its device signed in, as the first `gateway install` leaves them
    await installFakeMcp(deps.paths, 'chat');
    const config = (await loadConfig(deps.paths))!;
    await saveConfig(deps.paths, { ...config, chat: { gateway: { userId: '@alice:example.com', deviceId: 'GATEWAYDEVICE' } } });
    await (await openVault(config.vault, deps.paths)).set(matrixKey('gateway', 'access_token'), 'syt-gateway');
    return { deps, ran, detached, gateway };
  }

  /** These services found for the account's domain at sign-in, and no other. */
  async function domainWith(deps: CliDeps, ...found: ('mail' | 'dav' | 'space' | 'project')[]) {
    const config = (await loadConfig(deps.paths))!;
    const services = Object.fromEntries(found.map((service) => [service, { url: `https://${service}.example.com/`, source: 'discovered' }]));
    await saveConfig(deps.paths, { ...config, environment: { ...config.environment, services } });
  }

  /**
   * The guided setup on such a computer, for an account with Twake Mail, Twake Calendar and Twake Chat, which the gateway
   * is not signed in to yet, and with Cedar's app where it has one.
   */
  async function guidedWithCedar(platform: NodeJS.Platform) {
    const { deps, ran } = await serviceDesktop(platform);
    const config = (await loadConfig(deps.paths))!;
    const services = { mail: { url: 'https://jmap.example.com/jmap/session', source: 'discovered' }, dav: { url: 'https://dav.example.com/', source: 'discovered' } } as const;
    await saveConfig(deps.paths, { ...config, chat: {}, environment: { ...config.environment, services } });
    const npm = fakeNpm(deps.paths);
    deps.runInstall = npm;
    const cedar = cedarConfig({ platform, env: deps.env, home: deps.home });
    // its app is for macOS and Windows: on Linux, Cedar runs as a server
    if (platform !== 'linux') {
      await mkdir(dirname(cedar), { recursive: true });
      await writeFile(cedar, '{"cedar_env":{},"secrets":{"cedar_api_key":"k"}}');
    }
    deps.interactive = true;
    const setup = async (answers: unknown[], io = captureIo()) => {
      const prompter = scriptedPrompter(answers);
      deps.prompter = prompter;
      return { code: await main(['setup'], io, deps), io, prompter, shown: prompter.shown.join('\n') };
    };
    return { deps, ran, npm, cedar, setup };
  }

  it('sets up Cedar from the guided setup: its client allowed, the gateway started, and what to enter in Cedar', async () => {
    const { deps, ran, npm, cedar, setup } = await guidedWithCedar('darwin');
    const { code, io, prompter, shown } = await setup([true, ['cedar'], ['mail', 'dav'], 'twake-cedar-mcp', true]);
    expect(code).toBe(0);
    expect(prompter.suggested['Which agents should get the Twake.ai servers?']).toEqual(['cedar']);
    expect(await loadGatewayClients(deps.paths)).toEqual({ 'twake-cedar-mcp': { services: ['mail', 'dav'] } });
    expect(ran.at(-1)).toMatch(/^launchctl bootstrap gui\/\d+ .*ai\.twake\.mcp-twake-ai\.gateway\.plist$/);
    // the gateway starts the servers of the private prefix: they are installed as for any agent
    expect(npm.calls.map((args) => args.at(-1)!.split('@')[0])).toEqual(['mcp-twake-mail', 'mcp-twake-dav']);
    expect(shown).toContain('Cedar (http://127.0.0.1:8790/mcp)\n  + gateway          starts now, then at each login\n  + twake-cedar-mcp  may read mail, dav');
    expect(shown).toContain('✓ Cedar · the gateway answers at http://127.0.0.1:8790/mcp');
    // what to enter in Cedar, and what the gateway wants of its client's tokens
    const finish = prompter.shown.find((note) => note.startsWith('To finish'));
    for (const value of ['http://127.0.0.1:8790/mcp', 'twake-cedar-mcp', idp.url, 'MCP_ALLOW_PRIVATE', cedar, 'redirect URI', 'twake-ai-gateway', 'email']) expect(finish).toContain(value);
    // Chat was not chosen: nothing is asked of it
    expect(io.out).not.toContain('Twake Chat');
    // Cedar's own settings hold its secrets: they are the user's to change
    expect(await readFile(cedar, 'utf8')).toBe('{"cedar_env":{},"secrets":{"cedar_api_key":"k"}}');
  });

  it('shows what Cedar gets before anything is done, and changes nothing when the user gives up', async () => {
    const { deps, ran, npm, setup } = await guidedWithCedar('darwin');
    await allowGatewayClient(deps.paths, 'other', ['mail']);
    await allowGatewayClient(deps.paths, 'acme-cedar', ['mail']);
    const first = await setup([true, ['cedar'], ['mail', 'dav'], 'acme-cedar', false]);
    expect(first.code).toBe(1);
    // the client it was allowed with before is the one suggested
    expect(first.prompter.suggested[first.prompter.asked[3]!]).toBe('acme-cedar');
    expect(first.shown).toContain('Cedar (http://127.0.0.1:8790/mcp)\n  + gateway          starts now, then at each login\n  ~ acme-cedar       may read mail, dav, instead of mail\n');
    expect(await loadGatewayClients(deps.paths)).toEqual({ other: { services: ['mail'] }, 'acme-cedar': { services: ['mail'] } });
    expect([ran, npm.calls]).toEqual([[], []]);
    expect((await setup([true, ['cedar'], ['mail', 'dav'], 'acme-cedar', true])).code).toBe(0);
    const again = await setup([true, ['cedar'], ['mail', 'dav'], 'acme-cedar', false]);
    expect(again.shown).toContain('Cedar (http://127.0.0.1:8790/mcp)\n  ~ gateway          starts again, from this version\n  = acme-cedar       may already read mail, dav\n');
  });

  it('gives Cedar no right to write, keeps the one it has for the services still chosen, and says which one goes', async () => {
    const { deps, setup } = await guidedWithCedar('darwin');
    const choose = (services: string[], confirm: boolean) => setup([true, ['cedar'], services, 'acme-cedar', confirm]);
    await allowGatewayClient(deps.paths, 'acme-cedar', ['mail', 'dav'], ['mail', 'dav']);
    expect((await choose(['mail', 'dav'], true)).shown).toContain('  = acme-cedar       may already read mail, dav; may still write to mail, dav\n');
    expect(await loadGatewayClients(deps.paths)).toEqual({ 'acme-cedar': { services: ['mail', 'dav'], write: ['mail', 'dav'] } });
    expect((await choose(['mail'], true)).shown).toContain('  ~ acme-cedar       may read mail, instead of mail, dav; may still write to mail; may no longer write to dav\n');
    expect(await loadGatewayClients(deps.paths)).toEqual({ 'acme-cedar': { services: ['mail'], write: ['mail'] } });
    // a service chosen again is read only: its right went with it
    expect((await choose(['mail', 'dav'], true)).shown).toContain('  ~ acme-cedar       may read mail, dav, instead of mail; may still write to mail\n');
    expect(await loadGatewayClients(deps.paths)).toEqual({ 'acme-cedar': { services: ['mail', 'dav'], write: ['mail'] } });
  });

  it('connects Twake Chat for the gateway when Cedar gets Chat, and says so first', async () => {
    const synapse = await startFakeSynapse();
    try {
      const { deps, setup } = await guidedWithCedar('darwin');
      const config = (await loadConfig(deps.paths))!;
      await saveConfig(deps.paths, { ...config, environment: { ...config.environment, matrix: { homeserver: synapse.url } } });
      const io = captureIo();
      // the address the browser comes back to, pasted
      deps.readLine = async () => {
        const url = /(http:\/\/127\.0\.0\.1:\d+\/_matrix\S+)/.exec(io.out)?.[1] ?? '';
        return (await fetch(url, { redirect: 'manual' })).headers.get('location') ?? '';
      };
      const { code, shown } = await setup([true, ['cedar'], ['mail', 'chat'], 'twake-cedar-mcp', true], io);
      expect(code).toBe(0);
      expect(shown).toContain('Twake Chat gets a device for: gateway.');
      expect(io.out.match(/Twake Chat connected for \S+ as/g)).toEqual(['Twake Chat connected for gateway as']);
      expect(await loadGatewayClients(deps.paths)).toEqual({ 'twake-cedar-mcp': { services: ['mail', 'chat'] } });
    } finally {
      await synapse.close();
    }
  });

  it('under npx, starts the gateway from the copy installed in the prefix, and leaves the mcp-twake-ai command', async () => {
    const { deps, npm, setup } = await guidedWithCedar('darwin');
    deps.cliPath = join(deps.home, '.npm', '_npx', 'abc', 'node_modules', 'mcp-twake-ai', 'build', 'bin.js');
    const { code, io } = await setup([true, ['cedar'], ['mail'], 'twake-cedar-mcp', true]);
    expect(code).toBe(0);
    const service = await readFile(join(deps.home, 'Library', 'LaunchAgents', 'ai.twake.mcp-twake-ai.gateway.plist'), 'utf8');
    expect(service).toContain(`<string>${join(serverDir(deps.paths, 'mcp-twake-ai'), 'node_modules', 'mcp-twake-ai', 'build', 'bin.js')}</string>`);
    expect(npm.calls.map((args) => args.at(-1)!.split('@')[0])).toEqual(['mcp-twake-ai', 'mcp-twake-mail']);
    expect(io.out).toContain(`The mcp-twake-ai command is in ${shortcutPath({ platform: 'darwin', env: deps.env, home: deps.home })}.`);
  });

  it('keeps what it did for the agents when the gateway cannot start for Cedar, and says how to start it', async () => {
    const { deps, setup } = await guidedWithCedar('linux');
    await mkdir(join(deps.home, '.cursor'), { recursive: true });
    const manager = deps.serviceRunner!;
    deps.serviceRunner = async (file, args) => {
      if (args.includes('daemon-reload')) throw new Error('Failed to connect to bus');
      return manager(file, args);
    };
    const { code, io, prompter, shown } = await setup([true, ['cursor', 'cedar'], ['mail'], 'twake-cedar-mcp', true]);
    expect(code).toBe(1);
    // its app is not on this computer: Cedar is offered all the same, and nothing is said of the app
    expect(prompter.suggested['Which agents should get the Twake.ai servers?']).toEqual(['cursor']);
    expect(shown).not.toContain('config.json');
    expect(io.out).toContain('Cursor: done');
    expect(io.out).toContain('Cedar: systemd --user does not answer here (Failed to connect to bus): start `mcp-twake-ai gateway serve` with your session instead.\n');
    // allowed already, and told what to enter: the gateway only has to start
    expect(await loadGatewayClients(deps.paths)).toEqual({ 'twake-cedar-mcp': { services: ['mail'] } });
    expect(shown).toContain('✗ Cedar · the gateway does not answer at http://127.0.0.1:8790/mcp (mcp-twake-ai gateway start starts it)');
    expect(shown).toContain('Client ID: twake-cedar-mcp');
  });

  it('keeps what it did when the gateway cannot sign in to Twake Chat, which leaves Cedar its other services', async () => {
    const { deps, setup } = await guidedWithCedar('darwin');
    await mkdir(join(deps.home, '.cursor'), { recursive: true });
    const config = (await loadConfig(deps.paths))!;
    // Cursor has its device already, and the homeserver no longer answers
    const chat = { cursor: { userId: '@alice:example.com', deviceId: 'CURSORDEVICE' } };
    await saveConfig(deps.paths, { ...config, chat, environment: { ...config.environment, matrix: { homeserver: 'http://127.0.0.1:1' } } });
    const { code, io, shown } = await setup([true, ['cursor', 'cedar'], ['mail', 'chat'], 'twake-cedar-mcp', true]);
    expect(code).toBe(1);
    expect(io.out).toContain('Cursor: done');
    expect(io.out).toMatch(/^Cedar: no Twake Chat until you run `mcp-twake-ai login --chat --agent gateway`: Cannot reach /m);
    expect(await loadGatewayClients(deps.paths)).toEqual({ 'twake-cedar-mcp': { services: ['mail', 'chat'] } });
    expect(shown).toContain('✓ Cedar · the gateway answers at http://127.0.0.1:8790/mcp');
    expect(shown).toContain('Client ID: twake-cedar-mcp');
  });

  it('exits with 1 when the gateway started for Cedar does not answer', async () => {
    const { deps, setup } = await guidedWithCedar('darwin');
    const passThrough = deps.fetch;
    // another program holds its port; each try takes half a minute, which ends the wait for it
    let late = 0;
    const now = vi.spyOn(Date, 'now').mockImplementation(() => performance.timeOrigin + performance.now() + late);
    deps.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      if (!String(input).startsWith('http://127.0.0.1:8790/')) return passThrough(input, init);
      late += 30_000;
      return new Response('not the gateway', { status: 404 });
    }) as typeof fetch;
    try {
      const { code, io, shown } = await setup([true, ['cedar'], ['mail'], 'twake-cedar-mcp', true]);
      expect(code).toBe(1);
      expect(io.out).toContain('does not answer at http://127.0.0.1:8790 yet');
      expect(shown).toContain('✗ Cedar · the gateway does not answer at http://127.0.0.1:8790/mcp');
    } finally {
      now.mockRestore();
    }
  });

  it('speaks of Cedar in French when asked to', async () => {
    const { deps, setup } = await guidedWithCedar('darwin');
    deps.env = { ...deps.env, TWAKE_AI_LANGUAGE: 'fr' };
    const { shown } = await setup([true, ['cedar'], ['mail', 'dav'], 'twake-cedar-mcp', true]);
    expect(shown).toContain('Cedar (http://127.0.0.1:8790/mcp)\n  + passerelle       démarre maintenant, puis à chaque ouverture de session\n  + twake-cedar-mcp  pourra lire mail, dav');
    expect(shown).toContain('✓ Cedar · la passerelle répond à http://127.0.0.1:8790/mcp');
  });

  it('sets up the other agents with a damaged list of clients, which stops it only with Cedar', async () => {
    const { deps, ran, setup } = await guidedWithCedar('darwin');
    await mkdir(join(deps.home, '.cursor'), { recursive: true });
    await writePrivateFile(gatewayFile(deps.paths), '{"version":1}');
    const agents = await setup([true, ['cursor'], ['mail'], true]);
    expect(agents.io.out).toContain('Cursor: done');
    const withCedar = await setup([true, ['cursor', 'cedar'], ['mail'], 'twake-cedar-mcp']);
    expect(withCedar.code).toBe(1);
    expect(withCedar.shown).toContain(`Setup stopped: ${gatewayFile(deps.paths)} is damaged: delete it`);
    expect(ran).toEqual([]);
  });

  it('refuses Cedar among --agents, and says where to choose it', async () => {
    const { deps } = await guidedWithCedar('darwin');
    const io = captureIo();
    expect(await main(['setup', '--agents', 'cursor,cedar', '--yes'], io, deps)).toBe(2);
    expect(io.err).toContain(
      'Cedar gets the Twake.ai services from the gateway: run `mcp-twake-ai setup` in a terminal, and choose it there.',
    );
    expect(await loadGatewayClients(deps.paths)).toEqual({});
  });

  it('installs its service on Linux, which starts it now and at each login, then uninstalls it', async () => {
    const { deps, ran } = await serviceDesktop('linux');
    const install = captureIo();
    expect(await main(['gateway', 'install'], install, deps)).toBe(0);
    expect(install.out).toBe('The gateway answers at http://127.0.0.1:8790, and starts at each login.\n');
    expect(install.err).toContain('No client may use it yet: allow one with `mcp-twake-ai gateway allow <client_id>`.');
    const unit = join(deps.home, '.config', 'systemd', 'user', 'mcp-twake-ai-gateway.service');
    expect(await readFile(unit, 'utf8')).toContain('ExecStart="/usr/bin/node" "/opt/twake-ai/build/bin.js" "gateway" "supervise" "--port" "8790"');
    expect(ran).toEqual(['systemctl --user daemon-reload', 'systemctl --user enable mcp-twake-ai-gateway.service', 'systemctl --user restart mcp-twake-ai-gateway.service']);
    const uninstall = captureIo();
    expect(await main(['gateway', 'uninstall'], uninstall, deps)).toBe(0);
    expect(uninstall.out).toBe('The gateway is stopped, and no longer starts at login.\n');
    expect(await stat(unit).then(() => true, () => false)).toBe(false);
    const again = captureIo();
    expect(await main(['gateway', 'uninstall'], again, deps)).toBe(0);
    expect(again.out).toBe('The gateway service was not installed.\n');
  });

  it('under npx, updates the gateway and the servers its clients may use, then starts it again', async () => {
    const { deps, ran } = await serviceDesktop('darwin');
    deps.cliPath = join(deps.home, '.npm', '_npx', 'abc', 'node_modules', 'mcp-twake-ai', 'build', 'bin.js');
    await domainWith(deps, 'mail', 'dav', 'space', 'project');
    await allowGatewayClient(deps.paths, 'cedar', ['project', 'mail']);
    await allowGatewayClient(deps.paths, 'other', ['mail', 'dav']);
    // as the version before left them: it pinned the same mcp-twake-dav, which is installed again all the same
    await installFakeMcp(deps.paths, 'mail', undefined, '6.0.0');
    await installFakeMcp(deps.paths, 'dav');
    for (const name of ['mcp-twake-mail', 'mcp-twake-dav']) await writeServerManifest(serverDir(deps.paths, name), '0.8.0');
    const install = captureIo();
    expect(await main(['gateway', 'install'], install, deps)).toBe(0);
    const [mail, dav, project] = [CATALOG.mail, CATALOG.dav, CATALOG.project].map((pkg) => `${pkg.name}@${pkg.version}`);
    expect(ran).toEqual([`npm mcp-twake-ai@${version}`, `npm ${mail}`, `npm ${dav}`, `npm ${project}`, expect.stringMatching(/^launchctl bootout /), expect.stringMatching(/^launchctl bootstrap /)]);
    expect(install.out).toBe(
      `Installing ${mail} (1/3)…\nInstalling ${dav} (2/3)…\nInstalling ${project} (3/3)…\nThe gateway answers at http://127.0.0.1:8790, and starts at each login.\n`,
    );
    ran.length = 0;
    expect(await main(['gateway', 'install'], captureIo(), deps)).toBe(0);
    expect(ran.filter((command) => command.startsWith('npm '))).toEqual([]);
  });

  it.each([
    ['while no client is allowed, for the one allowed next', []],
    ['for a client allowed to use every service', [...SERVICE_IDS]],
  ])('installs the servers of the services the account has, %s', async (_case, allowed) => {
    const { deps, ran } = await serviceDesktop('darwin');
    await domainWith(deps, 'mail');
    if (allowed.length > 0) await allowGatewayClient(deps.paths, 'cedar', allowed);
    expect(await main(['gateway', 'install'], captureIo(), deps)).toBe(0);
    expect(ran.filter((command) => command.startsWith('npm '))).toEqual([`npm mcp-twake-mail@${CATALOG.mail.version}`]);
  });

  it('does not touch its service when a server cannot be installed', async () => {
    const { deps, ran } = await serviceDesktop('darwin');
    await domainWith(deps, 'mail');
    deps.runInstall = async () => {
      throw new TwakeAiError('unavailable', 'npm could not install the Twake.ai MCP servers: code ENOTFOUND');
    };
    const install = captureIo();
    expect(await main(['gateway', 'install'], install, deps)).toBe(1);
    expect(install.err).toBe('mcp-twake-ai: npm could not install the Twake.ai MCP servers: code ENOTFOUND\n');
    expect(ran).toEqual([]);
  });

  it('connects Twake Chat for the gateway once its service is installed, unless it already is', async () => {
    const synapse = await startFakeSynapse();
    try {
      const { deps } = await serviceDesktop('linux');
      const config = (await loadConfig(deps.paths))!;
      await saveConfig(deps.paths, { ...config, chat: {}, environment: { ...config.environment, matrix: { homeserver: synapse.url } } });
      const install = captureIo();
      // the address the browser comes back to, pasted
      deps.readLine = async () => {
        const url = /(http:\/\/127\.0\.0\.1:\d+\/_matrix\S+)/.exec(install.out)?.[1] ?? '';
        return (await fetch(url, { redirect: 'manual' })).headers.get('location') ?? '';
      };
      expect(await main(['gateway', 'install'], install, deps)).toBe(0);
      expect(install.out).toContain('Twake Chat connected for gateway as @alice:example.com (device DEVICE1).');
      const again = captureIo();
      expect(await main(['gateway', 'install'], again, deps)).toBe(0);
      expect(again.out).toBe('The gateway answers at http://127.0.0.1:8790, and starts at each login.\n');
    } finally {
      await synapse.close();
    }
  });

  it('installs its service on Windows in the Run key, and starts its supervisor now', async () => {
    const { deps, ran, detached } = await serviceDesktop('win32');
    deps.env = { TWAKE_AI_HOME: deps.paths.configDir };
    const install = captureIo();
    expect(await main(['gateway', 'install', '--port', '9000'], install, deps)).toBe(0);
    expect(install.out).toBe('The gateway answers at http://127.0.0.1:9000, and starts at each login.\n');
    // the Run key carries no environment
    expect(install.err).toContain('TWAKE_AI_HOME is not seen by the gateway started at login');
    expect(ran).toEqual([
      'reg add HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run /v mcp-twake-ai gateway /t REG_SZ /d /usr/bin/node /opt/twake-ai/build/bin.js gateway start --port 9000 --no-wait /f',
    ]);
    expect(detached).toEqual([['/usr/bin/node', '/opt/twake-ai/build/bin.js', 'gateway', 'supervise', '--port', '9000']]);
  });

  it('starts its supervisor without a service, waits until it answers, and says when it already does', async () => {
    const { deps, detached } = await serviceDesktop('darwin');
    const start = captureIo();
    expect(await main(['gateway', 'start'], start, deps)).toBe(0);
    expect(start.out).toBe('The gateway answers at http://127.0.0.1:8790.\n');
    expect(detached).toEqual([['/usr/bin/node', '/opt/twake-ai/build/bin.js', 'gateway', 'supervise', '--port', '8790']]);
    const again = captureIo();
    expect(await main(['gateway', 'start'], again, deps)).toBe(0);
    expect(again.out).toBe('The gateway already answers at http://127.0.0.1:8790.\n');
    expect(detached).toHaveLength(1);
  });

  it('returns at once with --no-wait, as at login on Windows', async () => {
    const { deps, detached } = await serviceDesktop('win32');
    const start = captureIo();
    expect(await main(['gateway', 'start', '--no-wait'], start, deps)).toBe(0);
    expect(start.out).toBe('');
    expect(detached).toHaveLength(1);
  });

  it('shows in status a gateway that answers without a client, and nothing of it once stopped', { timeout: 30_000 }, async () => {
    const deps = await testDeps();
    expect(await main(['login', '--email', 'alice@example.com'], captureIo(), deps)).toBe(0);
    const running = await startGateway({
      port: 0,
      account: async () => ({ issuer: idp.url, email: 'alice@example.com' }),
      keys: createLocalJWKSet({ keys: [] }),
      clients: async () => ({}),
      reach: async () => {
        throw new Error('no server in this test');
      },
      version: '0',
    });
    await (await recordGatewayState(deps.paths, running.port, new Date('2026-12-11T08:00:00Z'))).written();
    const up = captureIo();
    expect(await main(['status', '--no-start'], up, deps)).toBe(0);
    expect(up.out).toContain(`✓ Gateway: answering at ${running.url}, since 2026-12-11T08:00:00.000Z\n  no client allowed: \`mcp-twake-ai gateway allow <client_id>\` lets one in\n`);
    await running.close();
    const down = captureIo();
    // stopped and without a client, the gateway serves no one: status says nothing of it
    expect(await main(['status', '--no-start'], down, deps)).toBe(0);
    expect(down.out).not.toContain('Gateway:');
  });

  it('does not say in status that no client is allowed when it cannot read the list', { timeout: 30_000 }, async () => {
    const deps = await testDeps();
    expect(await main(['login', '--email', 'alice@example.com'], captureIo(), deps)).toBe(0);
    const running = await startGateway({
      port: 0,
      account: async () => ({ issuer: idp.url, email: 'alice@example.com' }),
      keys: createLocalJWKSet({ keys: [] }),
      clients: async () => ({}),
      reach: async () => {
        throw new Error('no server in this test');
      },
      version: '0',
    });
    await (await recordGatewayState(deps.paths, running.port, new Date('2026-12-11T08:00:00Z'))).written();
    await writePrivateFile(gatewayFile(deps.paths), '{ not json');
    const io = captureIo();
    await main(['status', '--no-start'], io, deps);
    expect(io.out).toContain('✗ Gateway: ');
    expect(io.out).not.toContain('no client allowed');
    await running.close();
  });

  it('says when there is no gateway to stop', async () => {
    const deps = await testDeps();
    const stop = captureIo();
    expect(await main(['gateway', 'stop'], stop, deps)).toBe(0);
    expect(stop.out).toBe('The gateway was not running.\n');
  });

  it('removes its service with uninstall, which says so first', async () => {
    const { deps, ran } = await serviceDesktop('darwin');
    expect(await main(['gateway', 'install'], captureIo(), deps)).toBe(0);
    const plan = captureIo();
    expect(await main(['uninstall'], plan, deps)).toBe(0);
    expect(plan.out).toContain('Stop the gateway and remove its service, which starts it at login.\n');
    ran.length = 0;
    const done = captureIo();
    expect(await main(['uninstall', '--yes'], done, deps)).toBe(0);
    expect(done.out).toContain('✓ Gateway service removed\n');
    expect(ran).toContain(`launchctl bootout gui/${process.getuid?.() ?? 0}/ai.twake.mcp-twake-ai.gateway`);
    expect(await stat(join(deps.home, 'Library', 'LaunchAgents', 'ai.twake.mcp-twake-ai.gateway.plist')).then(() => true, () => false)).toBe(false);
  });

  it('keeps what stops the gateway when uninstall cannot stop it, and says what to do', { timeout: 30_000 }, async () => {
    const deps = await testDeps();
    expect(await main(['login', '--email', 'alice@example.com'], captureIo(), deps)).toBe(0);
    // a gateway that answers, but refuses the token of the state file: not the one it drew
    const running = await startGateway({
      port: 0,
      account: async () => ({ issuer: idp.url, email: 'alice@example.com' }),
      keys: createLocalJWKSet({ keys: [] }),
      clients: async () => ({}),
      reach: async () => {
        throw new Error('no server in this test');
      },
      version: '0',
      control: { token: 'a'.repeat(64), stop: () => {} },
    });
    try {
      await (await recordGatewayState(deps.paths, running.port, new Date(), { control: 'b'.repeat(64) })).written();
      const io = captureIo();
      expect(await main(['uninstall', '--yes'], io, deps)).toBe(1);
      expect(io.out).toContain('✗ Gateway: ');
      // the one file that can stop it stays, and the user is told what to do with it
      expect(await stat(gatewayStateFile(deps.paths)).then(() => true, () => false)).toBe(true);
      expect(io.out).toContain('`mcp-twake-ai gateway stop`');
      expect(io.out).toContain('run uninstall again');
    } finally {
      await running.close();
    }
  });

  it('refuses what it cannot do with the usage, and keeps the list as it was', async () => {
    const deps = await testDeps();
    for (const argv of [
      ['gateway'],
      ['gateway', 'open'],
      ['gateway', 'allow'],
      ['gateway', 'allow', 'a', 'b'],
      ['gateway', 'allow', 'cedar', '--services', 'mail,calendar'],
      ['gateway', 'allow', 'cedar', '--services', ''],
      ['gateway', 'allow', 'ce dar'],
      ['gateway', 'allow', 'cedar', '--port', '70000'],
      ['gateway', 'serve', 'now'],
      ['gateway', 'install', '--port', '0'],
      ['gateway', 'uninstall', 'now'],
      ['gateway', 'start', '--wait'],
      ['gateway', 'stop', 'now'],
      ['gateway', 'supervise', 'now'],
    ]) {
      const io = captureIo();
      expect(await main(argv, io, deps), argv.join(' ')).toBe(2);
      // a wrong value is named, as allow-unattended names a wrong name; the rest shows the usage
      expect(io.err).toMatch(/usage:|is not a client id/);
    }
    expect(await loadGatewayClients(deps.paths)).toEqual({});
  });
});

describe('main: run', () => {
  it('needs a service and an agent', async () => {
    for (const argv of [['run'], ['run', 'mail'], ['run', 'calendar', '--agent', 'hermes'], ['run', 'mail', '--agent', '../x']]) {
      const io = captureIo();
      expect(await main(argv, io, await testDeps())).toBe(2);
      expect(io.out).toBe('');
    }
  });
});
