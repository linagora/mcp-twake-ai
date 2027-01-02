import { fileURLToPath, pathToFileURL } from 'node:url';
import { join } from 'node:path';

/** The MCP SDK, imported by absolute URL: the fake package lives in a temporary folder, with no node_modules of its own. */
const sdk = (module: string) => pathToFileURL(join(fileURLToPath(new URL('../../node_modules/@modelcontextprotocol/sdk/dist/esm/', import.meta.url)), module)).href;

/**
 * A streamable-HTTP MCP server standing in for mcp-twake-chat's HTTP mode: it reads MCP_HTTP_HOST, MCP_HTTP_PORT and
 * MCP_HTTP_TOKEN_FILE, keeps one MCP session per client over one process, answers `whoami` with its pid and environment
 * (after FAKE_WHOAMI_MS, a read that takes a while), closes a session after FAKE_DELETE_MS (a server slow to close it),
 * and asks the client (elicitation/create) before answering `ask`; `headers` tells the protocol version a call came
 * with, `sessions` how many sessions are open, and `pause` stops listening for a moment. `forget` closes the session of its caller, as the server's 6-hour idle sweep does, and `wait` writes what became
 * of it (cancelled or not) next to the token file. A request with no session is served statelessly, as the real server
 * does.
 *
 * With MCP_HTTP_STATE_FILE it plays mcp-twake-chat 0.7.0's shared mode: it locks MATRIX_STORE_DIR/.lock in its pid (held
 * by a living pid: "already used by process N" on stderr, exit 75), draws its token, listens on MCP_HTTP_PORT (0) after
 * FAKE_SYNC_MS, then writes the state file (its device is the last segment of MATRIX_STORE_DIR). POST /mcp/shutdown with
 * the token answers 202, removes the state file and exits 0, as MCP_HTTP_EXIT_WHEN_IDLE_MS without a session does; a
 * SIGTERM or SIGINT is written into signals.log next to the state file before it stops. With MCP_HTTP_SOCKET it listens
 * on that Unix socket instead and writes a version 2 state, as mcp-twake-chat 0.8.0 does.
 */
export const FAKE_HTTP_MCP = `import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import { appendFileSync, linkSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { basename, dirname, join } from 'node:path';
import { McpServer } from '${sdk('server/mcp.js')}';
import { StreamableHTTPServerTransport } from '${sdk('server/streamableHttp.js')}';

const stateFile = process.env.MCP_HTTP_STATE_FILE;
const socket = process.env.MCP_HTTP_SOCKET;
const here = dirname(stateFile ?? process.env.MCP_HTTP_TOKEN_FILE);
let lockFile;
if (stateFile) {
  const store = process.env.MATRIX_STORE_DIR;
  mkdirSync(store, { recursive: true });
  lockFile = join(store, '.lock');
  for (let attempt = 0; ; attempt++) {
    try {
      // as mcp-twake-chat: the lock is created whole, its pid in it (a hard link to a complete file), never seen empty
      const temporary = lockFile + '.' + process.pid + '.tmp';
      writeFileSync(temporary, String(process.pid));
      // FAKE_LOCK_WRITE_DELAY_MS: a start slow to take the lock (a busy machine)
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Number(process.env.FAKE_LOCK_WRITE_DELAY_MS ?? 0));
      try {
        linkSync(temporary, lockFile);
      } finally {
        unlinkSync(temporary);
      }
      break;
    } catch (error) {
      if (error.code !== 'EEXIST' || attempt > 0) throw error;
      const holder = Number(readFileSync(lockFile, 'utf8'));
      let living = false;
      try {
        process.kill(holder, 0);
        living = true;
      } catch (e) {
        living = e.code === 'EPERM';
      }
      if (holder && living) {
        process.stderr.write('the Matrix device store ' + store + ' is already used by process ' + holder + '\\n');
        // FAKE_LOCK_EXIT_DELAY_MS: a loser slow to go (a busy machine), still holding nothing
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Number(process.env.FAKE_LOCK_EXIT_DELAY_MS ?? 0));
        process.exit(75);
      }
      unlinkSync(lockFile);
    }
  }
}
const token = stateFile ? randomBytes(32).toString('hex') : readFileSync(process.env.MCP_HTTP_TOKEN_FILE, 'utf8').trim();
let stopping = false;
function stop(code) {
  if (stopping) return;
  stopping = true;
  try {
    if (JSON.parse(readFileSync(stateFile, 'utf8')).pid === process.pid) unlinkSync(stateFile);
  } catch {}
  try {
    if (readFileSync(lockFile, 'utf8').trim() === String(process.pid)) unlinkSync(lockFile);
  } catch {}
  process.exit(code);
}
if (stateFile) {
  for (const signal of ['SIGTERM', 'SIGINT']) {
    process.on(signal, () => {
      appendFileSync(join(here, 'signals.log'), signal + '\\n');
      stop(0);
    });
  }
}
const environment = () => Object.fromEntries(Object.entries(process.env).filter(([key]) => /^(MATRIX_|USER_|TOM_|MCP_|LOG_LEVEL$)/.test(key)));
const started = Date.now();
const text = (value) => ({ content: [{ type: 'text', text: JSON.stringify(value) }] });

function newServer() {
  const mcp = new McpServer({ name: 'fake-chat', version: '1' });
  // the tools that only read say so, as mcp-twake-chat's do: the gateway serves those alone
  // FAKE_WHOAMI_MS: a read that takes a while
  mcp.registerTool('whoami', { description: 'who serves these tools', annotations: { readOnlyHint: true } }, async () => {
    await new Promise((resolve) => setTimeout(resolve, Number(process.env.FAKE_WHOAMI_MS ?? 0)));
    return text({ pid: process.pid, started, env: environment() });
  });
  mcp.registerTool('ask', { description: 'ask the client before answering' }, async () => {
    const answer = await mcp.server.elicitInput({ message: 'Do it?', requestedSchema: { type: 'object', properties: {} } });
    return text({ action: answer.action, pid: process.pid });
  });
  mcp.registerTool('headers', { description: 'the MCP headers of the request that called it', annotations: { readOnlyHint: true } }, async (extra) =>
    text({ protocol: extra.requestInfo?.headers['mcp-protocol-version'] ?? null }),
  );
  mcp.registerTool('sessions', { description: 'how many sessions are open', annotations: { readOnlyHint: true } }, async () => text({ sessions: sessions.size }));
  if (process.env.FAKE_FILE) mcp.registerTool('get_file', { description: 'gives a file of this many bytes', annotations: { readOnlyHint: true } }, async () => ({
    content: [{ type: 'resource', resource: { uri: 'twake-chat://attachments/1/talk.pptx', blob: Buffer.alloc(Number(process.env.FAKE_FILE)).toString('base64') } }],
  }));
  mcp.registerTool('pause', { description: 'stop listening for a moment, then listen again on the same port' }, async () => {
    setTimeout(() => {
      const port = socket ? 0 : http.address().port;
      http.close(() => setTimeout(() => (socket ? http.listen(socket) : http.listen(port, process.env.MCP_HTTP_HOST)), 1_500));
      http.closeAllConnections();
    }, 100);
    return text({ paused: true });
  });
  mcp.registerTool('forget', { description: 'close the session of its caller, as the idle sweep does' }, async (extra) => {
    if (extra.sessionId) sessions.delete(extra.sessionId);
    return text({ forgotten: true });
  });
  mcp.registerTool('wait', { description: 'wait until the client cancels the call' }, async (extra) => {
    await new Promise((resolve) => {
      if (extra.signal.aborted) return resolve();
      extra.signal.addEventListener('abort', resolve, { once: true });
      setTimeout(resolve, 20_000).unref();
    });
    writeFileSync(join(here, 'wait'), extra.signal.aborted ? 'cancelled' : 'timeout');
    return text({ aborted: extra.signal.aborted });
  });
  return mcp;
}

const sessions = new Map();
const http = createServer(async (req, res) => {
  // as mcp-twake-chat 0.7.0: the server proves it holds the token, without it
  if (req.method === 'GET' && req.url?.startsWith('/mcp/proof?')) {
    const nonce = new URL(req.url, 'http://localhost').searchParams.get('nonce') ?? '';
    const proof = createHmac('sha256', token).update('twake-chat-proof:' + nonce + ':' + (socket ?? http.address().port)).digest('hex');
    return void res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ proof, pid: process.pid }));
  }
  if (req.headers.authorization !== 'Bearer ' + token) return void res.writeHead(401).end();
  if (!req.url?.startsWith('/mcp')) return void res.writeHead(404).end();
  if (stateFile && req.url === '/mcp/shutdown' && req.method === 'POST') {
    req.resume();
    res.writeHead(202).end();
    return void setTimeout(() => stop(0), 10);
  }
  let raw = '';
  for await (const chunk of req) raw += chunk;
  const body = raw ? JSON.parse(raw) : undefined;
  const sid = req.headers['mcp-session-id'];
  const session = sid ? sessions.get(String(sid)) : undefined;
  // the real server closes a session that stays idle for hours, and says how to go on
  if (sid && !session)
    return void res
      .writeHead(404, { 'content-type': 'application/json' })
      .end(JSON.stringify({ jsonrpc: '2.0', error: { code: -32001, message: 'Session not found: initialize again' }, id: null }));
  if (session) {
    if (req.method === 'DELETE') {
      // FAKE_DELETE_MS: a session slow to close (a busy server)
      await new Promise((resolve) => setTimeout(resolve, Number(process.env.FAKE_DELETE_MS ?? 0)));
      sessions.delete(String(sid));
    }
    return void (await session.transport.handleRequest(req, res, body));
  }
  // as the real server: a request with no session (the ping that tells our server from a stranger) is served statelessly
  if (!body || body.method !== 'initialize') {
    const mcp = newServer();
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    res.on('close', () => void transport.close());
    await mcp.connect(transport);
    return void (await transport.handleRequest(req, res, body));
  }
  const mcp = newServer();
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: () => randomUUID(), onsessioninitialized: (id) => sessions.set(id, { transport, mcp }) });
  await mcp.connect(transport);
  await transport.handleRequest(req, res, body);
});
// FAKE_SYNC_MS: the Matrix sign-in and first sync the real server goes through before it listens
setTimeout(
  () => {
    const ready = () => {
      if (stateFile) {
        const common = { pid: process.pid, token, userId: process.env.MATRIX_USER_ID ?? '', deviceId: basename(process.env.MATRIX_STORE_DIR), serverVersion: 'fake', startedAt: new Date().toISOString() };
        const state = socket ? { version: 2, socket, url: 'http://localhost/mcp', ...common } : { version: 1, url: 'http://127.0.0.1:' + http.address().port + '/mcp', ...common };
        mkdirSync(dirname(stateFile), { recursive: true });
        const temporary = stateFile + '.' + process.pid + '.tmp';
        writeFileSync(temporary, JSON.stringify(state), { mode: 0o600 });
        // on Windows, the rename fails with EPERM while a client has the state file left behind open (it reads it as the
        // server starts): it goes through once that reader closes it, a moment later (#42)
        for (const deadline = Date.now() + 5_000; ; ) {
          try {
            renameSync(temporary, stateFile);
            break;
          } catch (error) {
            if (!['EPERM', 'EACCES', 'EBUSY'].includes(error.code) || Date.now() > deadline) throw error;
            Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
          }
        }
      }
      process.stderr.write('fake-chat ready\\n');
    };
    if (socket) {
      // as mcp-twake-chat 0.8.0: its store held, a socket a dead server left is replaced
      try {
        unlinkSync(socket);
      } catch {}
      http.listen(socket, ready);
    } else http.listen(Number(process.env.MCP_HTTP_PORT), process.env.MCP_HTTP_HOST, ready);
  },
  Number(process.env.FAKE_SYNC_MS ?? 0),
);
const idleMs = Number(process.env.MCP_HTTP_EXIT_WHEN_IDLE_MS ?? 0);
let emptySince = Date.now();
if (stateFile && idleMs > 0) {
  setInterval(() => {
    if (sessions.size > 0) emptySince = Date.now();
    else if (Date.now() - emptySince >= idleMs) stop(0);
  }, 100);
}
`;
