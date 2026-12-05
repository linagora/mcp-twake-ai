/** What reaches the shared Chat server: its TCP URL, or its Unix socket (spec shared-chat-socket §4.3). */
import { spawn } from 'node:child_process';
import { mkdtemp } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { endpointFetch, proofBinding, refused } from '../src/endpoint.js';

const servers: Server[] = [];
afterEach(() => servers.splice(0).forEach((s) => s.close()));
const hello = () => createServer((req, res) => res.end(`host=${req.headers.host}`));

describe('proofBinding', () => {
  it('is the socket path, else the port of the URL', () => {
    expect(proofBinding({ url: 'http://localhost/mcp', socket: '/tmp/a/server.sock' })).toBe('/tmp/a/server.sock');
    expect(proofBinding({ url: 'http://127.0.0.1:41234/mcp' })).toBe('41234');
    expect(proofBinding({ url: 'http://localhost/mcp' })).toBe('80');
  });
});

describe.skipIf(process.platform === 'win32')('endpointFetch over a Unix socket', () => {
  it('reaches the server on the socket, with Host: localhost', async () => {
    const socket = join(await mkdtemp('/tmp/tai-ep-'), 'server.sock');
    const server = hello();
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(socket, resolve));
    const r = await endpointFetch({ url: 'http://localhost/mcp', socket })('http://localhost/mcp');
    expect(await r.text()).toBe('host=localhost');
  });

  it('says refused when the socket is gone or nobody listens on it', async () => {
    const dir = await mkdtemp('/tmp/tai-ep-');
    const error = await endpointFetch({ url: 'http://localhost/mcp', socket: join(dir, 'none.sock') })('http://localhost/mcp').catch((e: unknown) => e);
    expect(refused(error)).toBe(true);
  });

  it('lets the process exit at once after a request (no connection kept alive holds it)', async () => {
    const socket = join(await mkdtemp('/tmp/tai-ep-'), 'server.sock');
    const server = hello();
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(socket, resolve));
    const script = `const { endpointFetch } = await import(${JSON.stringify(new URL('../build/endpoint.js', import.meta.url).href)});
      await (await endpointFetch({ url: 'http://localhost/mcp', socket: ${JSON.stringify(socket)} })('http://localhost/mcp')).text();`;
    const started = Date.now();
    const child = spawn(process.execPath, ['--input-type=module', '-e', script], { stdio: 'ignore' });
    const code = await new Promise((resolve) => child.once('exit', resolve));
    expect(code).toBe(0);
    expect(Date.now() - started).toBeLessThan(3_000);
  });
});

describe('endpointFetch over TCP', () => {
  it('is the global fetch', () => {
    expect(endpointFetch({ url: 'http://127.0.0.1:1/mcp' })).toBe(fetch);
  });
});
