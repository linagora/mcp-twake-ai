import { Agent, fetch as undiciFetch } from 'undici';

/**
 * Where the shared Chat server listens (spec shared-chat-socket §4.3): a loopback URL, or, on Linux and macOS with
 * mcp-twake-chat 0.8.0 and later, a Unix socket in the agent's private folder (the URL is then http://localhost/mcp).
 */
export interface Endpoint {
  url: string;
  socket?: string;
}

const agents = new Map<string, Agent>();

/** fetch for this endpoint: the global one over TCP, undici's own through the socket (its Agent and its fetch go together). */
export function endpointFetch(endpoint: Endpoint): typeof fetch {
  const socket = endpoint.socket;
  if (!socket) return fetch;
  let dispatcher = agents.get(socket);
  if (!dispatcher) {
    dispatcher = new Agent({ connect: { socketPath: socket } });
    agents.set(socket, dispatcher);
  }
  const agent = dispatcher;
  return ((input: string | URL | Request, init?: RequestInit) =>
    undiciFetch(input as Parameters<typeof undiciFetch>[0], { ...(init as Parameters<typeof undiciFetch>[1]), dispatcher: agent })) as unknown as typeof fetch;
}

/** What the proof is bound to: the socket path, else the port of the URL (the server answers for where it listens). */
export function proofBinding(endpoint: Endpoint): string {
  if (endpoint.socket) return endpoint.socket;
  const url = new URL(endpoint.url);
  return url.port || (url.protocol === 'https:' ? '443' : '80');
}

/** Nothing listens there: a refused port, or a socket that is gone or that nobody listens on. */
export function refused(error: unknown): boolean {
  const code = (error as { cause?: { code?: unknown } } | undefined)?.cause?.code;
  return code === 'ECONNREFUSED' || code === 'ENOENT';
}
