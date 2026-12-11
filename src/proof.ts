import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { endpointFetch, proofBinding, refused, type Endpoint } from './endpoint.js';

/**
 * Loopback is shared by every account of the machine: once the shared Chat server is gone, anyone can listen on its
 * port and answer as it would. Before the token goes anywhere (a ping, a shutdown, every request of the relay), the
 * server proves it holds the token without it travelling: GET <url>/proof?nonce=<fresh hex> must answer
 * HMAC-SHA256(token, "twake-chat-proof:" + nonce + ":" + port) (mcp-twake-chat 0.7.0), the port being the one of the URL
 * we talk to: a program on another port that passes our nonce on to the real server gets a proof that does not hold.
 * Over the server's Unix socket (mcp-twake-chat 0.8.0, Linux and macOS), the proof is bound to the socket path instead.
 * The server also gives its pid: compared with server.json's, it is a consistency check, not a proof.
 */
const PROOF_MS = 2000;

/** What answered on the server's port could not prove it holds the token: nothing was sent to it. */
export class NotOurServer extends Error {
  constructor(url: string) {
    super(`what listens on ${url} is not the shared Chat server any more: nothing was sent to it. Try again: the server is found or started again.`);
    this.name = 'NotOurServer';
  }
}

export async function proves(endpoint: Endpoint, token: string, expected: { pid?: number; timeoutMs?: number } = {}): Promise<boolean> {
  return (await probe(endpoint, token, expected)) === 'ours';
}

/**
 * fetch for the shared Chat server: every request, the token in it, goes only to a server that proves it holds the token
 * (the server may have gone since the last one, and another account of this computer listen on its port), else
 * NotOurServer; then the way the proof came, through the socket when the server listens on one.
 */
export function provenFetch(endpoint: Endpoint, token: string): typeof fetch {
  return async (url, init) => {
    const target = new URL(String(url));
    target.search = '';
    if (!(await proves({ url: target.href, socket: endpoint.socket }, token))) throw new NotOurServer(target.href);
    return endpointFetch(endpoint)(url, init);
  };
}

/**
 * What listens at the endpoint: 'ours' proved it holds the token; 'gone' refused the connection (a closed port, a socket
 * that is gone), or answered without the proof (another program took the port: ours is gone, since it never listens
 * without answering it); 'silent' did not answer in time, or the connection broke (a server too busy to answer may still
 * be ours).
 */
export async function probe(endpoint: Endpoint, token: string, expected: { pid?: number; timeoutMs?: number } = {}): Promise<'ours' | 'gone' | 'silent'> {
  const nonce = randomBytes(16).toString('hex');
  let response: Response;
  try {
    response = await endpointFetch(endpoint)(`${endpoint.url.replace(/\/+$/, '')}/proof?nonce=${nonce}`, { signal: AbortSignal.timeout(expected.timeoutMs ?? PROOF_MS), redirect: 'error' });
  } catch (error) {
    return refused(error) ? 'gone' : 'silent';
  }
  try {
    if (response.status !== 200) return 'gone';
    const answer = (await response.json()) as { proof?: unknown; pid?: unknown } | null;
    if (typeof answer?.proof !== 'string') return 'gone';
    if (expected.pid !== undefined && answer.pid !== expected.pid) return 'gone';
    const given = Buffer.from(answer.proof);
    const want = Buffer.from(createHmac('sha256', token).update(`twake-chat-proof:${nonce}:${proofBinding(endpoint)}`).digest('hex'));
    return given.length === want.length && timingSafeEqual(given, want) ? 'ours' : 'gone';
  } catch (error) {
    // an answer cut off on the way, or that is not JSON: not ours, unless it broke on the way
    return error instanceof SyntaxError ? 'gone' : 'silent';
  }
}
