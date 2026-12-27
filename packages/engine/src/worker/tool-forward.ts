// The tool bridge on the worker: a loopback listener relay-mcp posts to, each request carried over the worker link for
// the main computer to answer. It lives only as long as the job's AI tool: `close` refuses whatever is waiting or comes
// later. Tokens are judged by the main computer, which minted them.
import { WORKER_TOOL_PATHS, workerChunks, type JobId, type ServerFrame, type WorkerFrame, type WorkerToolPath } from '@relay-v3/contract';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { MAX_BODY_BYTES } from '../tools/http';

const MAX_PENDING = 64;
/** Characters of one answer held before it is given up on. */
const MAX_ANSWER = 16 * 1024 * 1024;
const ENDED = 'the AI tool has exited';

type ToolResultFrame = Extract<ServerFrame, { type: 'job.tool.result' }>;

export interface ToolForward {
  /** What relay-mcp is given as the ToolServer's address. */
  readonly url: string;
  /** Takes one piece of the main computer's answer; an unknown or finished call is ignored. */
  answer(frame: ToolResultFrame): void;
  /** Refuses every waiting call at once and stops listening. */
  close(): void;
}

interface Pending {
  readonly response: ServerResponse;
  body: string;
}

const reply = (response: ServerResponse, status: number, body: string): void => {
  if (response.destroyed || response.writableEnded) return;
  response.writeHead(status, { 'content-type': 'application/json', connection: 'close' }).end(body);
};
const refuse = (response: ServerResponse, status: number, error: string): void => reply(response, status, JSON.stringify({ error }));

async function readBody(request: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) throw new Error('request too large');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8') || '{}';
}

export async function openToolForward(jobId: JobId, send: (frame: WorkerFrame) => void): Promise<ToolForward> {
  const pending = new Map<number, Pending>();
  let calls = 0;
  let closed = false;

  const forward = async (request: IncomingMessage, response: ServerResponse): Promise<void> => {
    const token = /^Bearer (\S{1,256})$/.exec(request.headers.authorization ?? '')?.[1];
    if (closed) return refuse(response, 401, ENDED);
    if (request.method !== 'POST') return refuse(response, 405, 'POST only');
    if (token === undefined) return refuse(response, 401, 'unknown session');
    const path = request.url as WorkerToolPath;
    if (!WORKER_TOOL_PATHS.includes(path)) return refuse(response, 404, 'no such route');
    const body = await readBody(request);
    // the tool may have exited while the body arrived
    if (closed) return refuse(response, 401, ENDED);
    if (pending.size >= MAX_PENDING) return refuse(response, 429, 'too many tool calls at once');
    const callId = ++calls;
    pending.set(callId, { response, body: '' });
    response.once('close', () => pending.delete(callId));
    const pieces = [...workerChunks(body)];
    pieces.forEach((chunk, at) => send({ type: 'job.tool', jobId, callId, path, token, chunk, last: at === pieces.length - 1 }));
  };

  const server = createServer((request, response) => {
    forward(request, response).catch((error: unknown) => refuse(response, 400, error instanceof Error ? error.message : String(error)));
  });
  await new Promise<void>((listening, failed) => {
    server.once('error', failed);
    server.listen(0, '127.0.0.1', () => listening());
  });
  const { port } = server.address() as AddressInfo;

  return {
    url: `http://127.0.0.1:${port}`,
    answer({ jobId: of, callId, status, chunk, last }) {
      const call = pending.get(callId);
      if (of !== jobId || !call) return;
      call.body += chunk;
      if (call.body.length > MAX_ANSWER) refuse(call.response, 502, 'the answer is too large');
      else if (last) reply(call.response, status, call.body);
      else return;
      pending.delete(callId);
    },
    close() {
      if (closed) return;
      closed = true;
      for (const { response } of pending.values()) refuse(response, 401, ENDED);
      pending.clear();
      server.close();
      server.closeIdleConnections();
    },
  };
}
