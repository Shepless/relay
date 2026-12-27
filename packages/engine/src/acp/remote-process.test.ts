import { WORKER_LIMITS, type JobId, type RunId, type ServerFrame, type WorkerFrame } from '@relay-v3/contract';
import { BlobStore } from '@relay-v3/storage';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, expect, test, vi } from 'vitest';
import { dialectFor } from '../dialects/registry';
import { ToolServer } from '../tools/server';
import { DISPATCH, dispatchProject, toolTokenOf } from './fixture';
import { remoteSpawn, type WorkerJobLink } from './remote-process';
import { JsonRpcPeer } from './rpc';
import { AcpSession } from './session';

const JOB = { jobId: 'job-1' as JobId, runId: 'r1' as RunId, inputCommit: 'a'.repeat(40), runner: 'claude' };

afterEach(() => vi.useRealTimers());

/** A worker in memory: what the engine sends reaches `sent`, and its input frames feed `stdin`. */
function fakeWorker() {
  const sent: ServerFrame[] = [];
  const stdin = new PassThrough();
  const lost = new AbortController();
  let listener: ((frame: WorkerFrame) => void) | null = null;
  const link: WorkerJobLink = {
    send: (frame) => {
      sent.push(frame);
      if (frame.type === 'job.input') stdin.write(frame.chunk);
    },
    listen: (heard) => {
      listener = heard;
      return () => { listener = null; };
    },
    lost: lost.signal,
  };
  const say = (frame: WorkerFrame): void => listener?.(frame);
  const output = (chunk: string, jobId = JOB.jobId): void => say({ type: 'job.output', jobId, stream: 'stdout', chunk });
  const done = (error?: string): void => say({
    type: 'job.done', jobId: JOB.jobId, inputCommit: JOB.inputCommit, resultCommit: null,
    ...(error === undefined ? { status: 'succeeded', exitCode: 0 } : { status: 'failed', exitCode: null, error }),
  });
  return { link, sent, stdin, lost, output, done };
}

const message = (text: string): string =>
  `${JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'thread-1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } } } })}\n`;

/** A session on a worker whose agent runs `turn` when prompted. */
async function remoteSession(turn: (worker: ReturnType<typeof fakeWorker>, respond: (result: unknown) => void) => void) {
  const worker = fakeWorker();
  const conn = dispatchProject();
  const tools = new ToolServer({});
  let token = '';
  const fromAgent = new PassThrough();
  // The agent's answers cross the link in pieces that respect no line boundary.
  fromAgent.setEncoding('utf8').on('data', (text: string) => {
    for (let at = 0; at < text.length; at += 7) worker.output(text.slice(at, at + 7));
  });
  new JsonRpcPeer(worker.stdin, fromAgent, {
    notification: () => undefined,
    request: (method, params) => {
      if (method === 'session/new') {
        token = toolTokenOf((params as { mcpServers: { env: { name: string; value: string }[] }[] }).mcpServers[0]?.env);
        return { sessionId: 'thread-1', configOptions: [{ id: 'model', category: 'model' }] };
      }
      if (method !== 'session/prompt') return {};
      return new Promise((resolve) => turn(worker, resolve));
    },
  });
  const session = await AcpSession.start({
    conn, blobs: new BlobStore(mkdtempSync(join(tmpdir(), 'acp-'))), spawn: remoteSpawn(worker.link, JOB), dialect: dialectFor('claude'),
    route: { runner: 'claude', model: 'opus' }, agentName: 'Coder', caller: { role: 'worker', sessionId: 'w1', dispatchId: DISPATCH },
    cwd: '/wt/1', command: ['claude-acp'], env: { SECRET: 'main-only' }, tools: { server: tools, url: 'http://127.0.0.1:1', mcpCommand: ['relay-mcp'] },
  });
  const items = (): string => JSON.stringify(conn.prepare('SELECT * FROM items WHERE session_id = ? ORDER BY ordinal').all('w1'));
  return { worker, conn, tools, session, items, token: () => token };
}

test('a remote turn records whole lines in order into the transcript, and the job\'s end revokes the token after the last answer is read', async () => {
  const { worker, tools, session, items, token } = await remoteSession((agent, respond) => {
    const lines = message('one ') + message('two ') + message('three');
    agent.output(lines.slice(0, 20));
    agent.output('{"not":"ours"}\n', 'job-2' as JobId);
    agent.output(lines.slice(20));
    respond({ stopReason: 'end_turn' });
    setImmediate(() => agent.done());
  });
  expect(worker.sent[0]).toEqual({ type: 'job.start', jobId: JOB.jobId, runId: JOB.runId, inputCommit: JOB.inputCommit, work: { kind: 'agent', runner: 'claude' } });
  expect(JSON.stringify(worker.sent)).not.toContain('main-only');
  expect(tools.has(token())).toBe(true);

  expect(await session.prompt('Build it', 'step')).toMatchObject({ state: 'done', stopReason: 'end_turn' });
  await session.exited;
  expect(items()).toContain('one two three');
  expect(tools.has(token())).toBe(false);
});

test('a job the worker reports as failed fails the turn with the worker\'s reason, after its unterminated last line is read', async () => {
  const { tools, session, items, token } = await remoteSession((agent) => {
    agent.output(message('last words').trimEnd());
    agent.done('Claude is not signed in on this worker');
  });
  expect(await session.prompt('Build it', 'step')).toMatchObject({ state: 'failed', stopReason: 'Claude is not signed in on this worker' });
  await session.exited;
  expect(items()).toContain('last words');
  expect(tools.has(token())).toBe(false);
});

test('losing the link fails the turn, revokes the token at once, and drops the half-received line', async () => {
  let markRunning = (): void => undefined;
  const running = new Promise<void>((resolve) => { markRunning = resolve; });
  const { worker, conn, tools, session, items, token } = await remoteSession((agent) => {
    agent.output(message('kept'));
    agent.output(message('halved').slice(0, -10));
    markRunning();
  });
  const turn = session.prompt('Build it', 'step');
  await running;
  worker.lost.abort();
  expect(tools.has(token())).toBe(false);
  expect(await turn).toMatchObject({ state: 'failed', stopReason: 'the link to the worker was lost' });
  await session.exited;
  expect(items()).toContain('kept');
  expect(items()).not.toContain('halved');
  expect(conn.prepare('SELECT count(*) AS n FROM items WHERE session_id = ?').get('w1')).toEqual({ n: 1 });
});

test('input is split into frame-sized pieces, and a stopped job that never answers is given up on', async () => {
  const worker = fakeWorker();
  const child = remoteSpawn(worker.link, JOB)('claude-acp', [], '/wt/1');
  const text = `${'x'.repeat(WORKER_LIMITS.chunk - 1)}😀tail\n`;
  child.stdin.write(text);
  const pieces = worker.sent.flatMap((frame) => (frame.type === 'job.input' ? [frame.chunk] : []));
  expect(pieces.map((piece) => piece.length)).toEqual([WORKER_LIMITS.chunk - 1, 7]);
  expect(pieces.join('')).toBe(text);

  vi.useFakeTimers();
  const exit = vi.fn();
  child.once('exit', exit);
  child.kill();
  expect(worker.sent.at(-1)).toEqual({ type: 'job.cancel', jobId: JOB.jobId });
  expect(exit).not.toHaveBeenCalled();
  vi.advanceTimersByTime(5_000);
  expect(exit).toHaveBeenCalledOnce();

  // A job whose link is already gone ends as soon as anyone is listening, and nothing is sent.
  const gone = fakeWorker();
  gone.lost.abort();
  const failed = new Promise<Error>((resolve) => remoteSpawn(gone.link, JOB)('claude-acp', [], '/wt/1').once('error', resolve));
  expect((await failed).message).toBe('the link to the worker was lost');
  expect(gone.sent).toEqual([]);
});
