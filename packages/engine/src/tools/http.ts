// The ToolServer's loopback HTTP face, which each relay-mcp bridge calls: bound to 127.0.0.1 on a port chosen at
// start, every request carrying its session's bearer token. `POST /info` answers the session's MCP `instructions`,
// `POST /list` lists its tools, and `POST /call` with `{ name, arguments }` calls one.
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { ToolServer } from './server';

/** The most one tool request's body may be: the one limit `relay-tool`, the loopback listeners and remote jobs hold to. */
export const MAX_BODY_BYTES = 8 * 1024 * 1024;
export const TOO_LARGE = `the tool call is over the ${MAX_BODY_BYTES / 1024 / 1024} MiB limit: send less, or pass a file's path instead of its contents`;

/** A running listener: the URL relay-mcp is given, and how to stop it. */
interface Listening {
  readonly url: string;
  close(): Promise<void>;
}

function reply(response: ServerResponse, status: number, body: unknown): void {
  // A bridge that aborted its fetch (cancelled or timed out) has closed the socket: there is no one left to answer.
  if (response.destroyed) return;
  response.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body));
}

/**
 * A request's whole body (`{}` for none), refused past the limit. An oversized one is still read to its end, keeping
 * nothing: stopping early would close the socket before the caller could be told why.
 */
export async function readBody(request: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) chunks.length = 0;
    else chunks.push(chunk);
  }
  if (size > MAX_BODY_BYTES) throw new Error(TOO_LARGE);
  return Buffer.concat(chunks).toString('utf8') || '{}';
}

/** The tool and arguments a `/call` body names, or null when it is not an object naming a tool. */
function callOf(body: unknown): { name: string; args: unknown } | null {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) return null;
  const { name, arguments: args } = body as { name?: unknown; arguments?: unknown };
  return typeof name === 'string' ? { name, args } : null;
}

/** A request's answer, however it arrived: over loopback or forwarded from a remote worker. */
export interface ToolReply {
  readonly status: number;
  readonly body: unknown;
}

/** Answers one of relay-mcp's POSTs for the session `token` names; `read` is called only once that session is known. */
export async function answerToolRequest(tools: ToolServer, path: string, token: string, read: () => unknown): Promise<ToolReply> {
  // Checked before any body is read, so an unknown caller costs one hash and is refused the same way on every route.
  if (!tools.has(token)) return { status: 401, body: { error: 'unknown session' } };
  if (path === '/info') return { status: 200, body: { instructions: tools.instructions(token) ?? '' } };
  if (path === '/list') return { status: 200, body: { tools: tools.list(token) ?? [] } };
  if (path !== '/call') return { status: 404, body: { error: 'no such route' } };
  const call = callOf(await read());
  if (!call) return { status: 400, body: { error: 'a call is a JSON object naming its tool' } };
  return { status: 200, body: await tools.call(token, call.name, call.args) };
}

async function route(tools: ToolServer, request: IncomingMessage, response: ServerResponse): Promise<void> {
  const token = /^Bearer (\S+)$/.exec(request.headers.authorization ?? '')?.[1] ?? '';
  if (request.method !== 'POST') return reply(response, 405, { error: 'POST only' });
  const { status, body } = await answerToolRequest(tools, request.url ?? '', token, async () => JSON.parse(await readBody(request)) as unknown);
  return reply(response, status, body);
}

/** Starts the loopback listener for `tools`. */
export function serveLoopback(tools: ToolServer): Promise<Listening> {
  const server = createServer((request, response) => {
    route(tools, request, response).catch((error: unknown) => reply(response, 400, { error: error instanceof Error ? error.message : String(error) }));
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address() as AddressInfo;
      resolve({
        url: `http://127.0.0.1:${port}`,
        close: () => new Promise((done, fail) => server.close((error) => (error ? fail(error) : done()))),
      });
    });
  });
}
