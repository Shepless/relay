import { type JobId, type RunId, type ServerFrame, WORKER_LIMITS, type WorkerFrame } from '@relay-v3/contract';
import { BlobStore, sweepOrphanBlobs } from '@relay-v3/storage';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { DISPATCH, dispatchProject, toolTokenOf } from '../_helpers/acp';
import { addSlice, testClock, testProject } from '../_helpers/pipeline';
import { processState } from '../_helpers/process-state';
import { SessionRecords } from '../../src/acp/records';
import { remoteSpawn, type WorkerJobLink } from '../../src/acp/remote-process';
import { JsonRpcPeer, WireError, type WireLimits } from '../../src/acp/rpc';
import { AcpSession } from '../../src/acp/session';
import { cleanupSessionFiles } from '../../src/acp/session-cleanup';
import { spawnRunner } from '../../src/acp/spawn';
import { TurnStream } from '../../src/acp/stream';
import { MIN_ACTIVE_TURN_SQL, minActiveTurnId } from '../../src/acp/usage-sync';
import { dialectFor } from '../../src/index';
import { ToolServer } from '../../src/tools/server';

describe('rpc', () => {
const limits: WireLimits = {
  maxInboundFrameBytes: 128, maxInboundTotalBytes: 4096,
  maxOutboundFrameBytes: 128, maxOutboundTotalBytes: 4096,
};

function connect(wireLimits?: WireLimits) {
  const input = new PassThrough();
  const output = new PassThrough();
  const received: unknown[] = [];
  const peer = new JsonRpcPeer(input, output, {
    request: () => null,
    notification: (_, params) => received.push(params),
  }, wireLimits);
  return { peer, input, output, received };
}

test('an oversized partial line closes immediately without waiting for a newline or EOF', async () => {
  const { peer, input, output, received } = connect(limits);
  const pending = peer.request('read', {});
  input.write('{"method":"update","params":"');
  input.write('x'.repeat(1024));
  await expect(pending).rejects.toMatchObject({ code: 'frame_limit' });
  input.write('"}\n{"method":"later"}\n');
  peer.notify('later', null);
  await expect(peer.request('later', null)).rejects.toBeInstanceOf(WireError);
  expect(received).toEqual([]);
  expect(output.read().toString().split('\n')).toHaveLength(2);
});

test.each([
  Buffer.from('{"method":"unfinished"}'),
  Buffer.from('not JSON\n'),
])('malformed or unterminated input closes without dispatch or a parse reply', async (bytes) => {
  const { peer, input, output, received } = connect(limits);
  const pending = peer.request('read', {});
  output.read();
  input.end(bytes);
  await expect(pending).rejects.toMatchObject({ code: 'invalid_reply' });
  expect(received).toEqual([]);
  expect(output.readableLength).toBe(0);
});

test('outbound limits include UTF-8 and LF and never write a partial frame', async () => {
  const line = '{"jsonrpc":"2.0","method":"tick","params":"🌍"}\n';
  const bytes = Buffer.byteLength(line);
  const small = connect({ ...limits, maxOutboundFrameBytes: bytes - 1 });
  small.peer.notify('tick', '🌍');
  await expect(small.peer.request('read', {})).rejects.toMatchObject({ code: 'frame_limit' });
  expect(small.output.readableLength).toBe(0);

  const exact = connect({ ...limits, maxOutboundFrameBytes: bytes, maxOutboundTotalBytes: bytes * 2 });
  exact.peer.notify('tick', '🌍');
  exact.peer.notify('tick', '🌍');
  exact.peer.notify('tick', '🌍');
  await expect(exact.peer.request('read', {})).rejects.toMatchObject({ code: 'aggregate_limit' });
  expect(exact.output.read().toString()).toBe(line.repeat(2));
});

});

describe('stream', () => {
const dirs: string[] = [];
afterEach(() => void dirs.splice(0).forEach((dir) => rmSync(dir, { recursive: true, force: true })));

test('a long reply streamed in many revisions is kept inline as it streams and written to blobs/ once, leaving no orphan', () => {
  const conn = testProject();
  const dir = mkdtempSync(join(tmpdir(), 'turn-stream-'));
  dirs.push(dir);
  const blobs = new BlobStore(join(dir, 'blobs'));
  const clock = testClock();
  const records = new SessionRecords(conn, blobs, { sessionId: 'chat', agentName: 'Helper', runner: 'claude', model: 'opus', effort: null, speed: null, dispatchId: null }, clock.now);
  const turnId = records.startTurn('owner');
  const stream = new TurnStream(records, turnId, clock.now);
  const words = Array.from({ length: 1400 }, (_, n) => `word${n} `);

  for (const word of words) {
    stream.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: word } });
    clock.add(160); // every chunk is a revision: past the 4,096-byte limit hundreds of times over
  }
  expect(blobs.list()).toEqual([]);
  stream.flush();

  const row = conn.prepare('SELECT i.revision, i.payload_json AS inline, b.hash FROM items AS i JOIN item_blobs AS b ON b.item_id = i.id').get() as
    { revision: number; inline: string | null; hash: string };
  expect([row.revision, row.inline]).toEqual([words.length + 1, null]);
  expect(JSON.parse(blobs.read(row.hash))).toEqual({ sessionUpdate: 'agent_message_chunk', text: words.join('') });
  expect(blobs.list()).toEqual([row.hash]);
  expect(sweepOrphanBlobs(conn, blobs)).toBe(0);
});

function setupStream() {
  const conn = testProject();
  const dir = mkdtempSync(join(tmpdir(), 'turn-stream-'));
  dirs.push(dir);
  const blobs = new BlobStore(join(dir, 'blobs'));
  const clock = testClock();
  const records = new SessionRecords(conn, blobs, { sessionId: 'chat', agentName: 'Helper', runner: 'claude', model: 'opus', effort: null, speed: null, dispatchId: null }, clock.now);
  const turnId = records.startTurn('owner');
  const timers: { callback: () => void; ms: number; cancelled: boolean }[] = [];
  const schedule = (callback: () => void, ms: number): (() => void) => {
    const entry = { callback, ms, cancelled: false };
    timers.push(entry);
    return () => {
      entry.cancelled = true;
    };
  };
  const writes: { text: string; streaming: boolean }[] = [];
  const kinds: string[] = [];
  vi.spyOn(records, 'textRun').mockImplementation((_t, _k, kind, text, streaming) => {
    writes.push({ text, streaming });
    kinds.push(kind);
  });
  const stream = new TurnStream(records, turnId, clock.now, schedule);
  const chunk = (text: string) => stream.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } });
  return { stream, clock, timers, writes, kinds, chunk };
}

test('synchronous write and flush cancel pending trailing timers and stale callbacks never write after flush', () => {
  const { stream, clock, timers, writes, chunk } = setupStream();

  chunk('a');
  clock.add(20);
  chunk('b');
  expect(timers).toHaveLength(1);

  // Past 150ms since leading write: synchronous write cancels the pending timer.
  clock.add(140);
  chunk('c');
  expect(timers[0]?.cancelled).toBe(true);
  expect(writes).toEqual([
    { text: 'a', streaming: true },
    { text: 'abc', streaming: true },
  ]);

  // Queue another trailing flush, then flush() before it fires.
  clock.add(20);
  chunk('d');
  expect(timers).toHaveLength(2);
  stream.flush();
  expect(timers[1]?.cancelled).toBe(true);
  expect(writes).toHaveLength(3);
  expect(writes[2]).toEqual({ text: 'abcd', streaming: false });

  // Stale callbacks firing after flush must not write anything.
  timers[0]!.callback();
  timers[1]!.callback();
  expect(writes).toHaveLength(3);
});

function streamed(...texts: string[]) {
  const { stream, writes, kinds, chunk } = setupStream();
  for (const text of texts) chunk(text);
  stream.flush();
  return writes.flatMap(({ text, streaming }, i) => (streaming ? [] : [[kinds[i], text]]));
}

test.each([
  'NOT_FOUND (code 404): Requested entity was not found.',
])('a provider retry warning is a reasoning note, out of the reply: %s', (detail) => {
  expect(streamed(`⚠ ${detail}\n`, 'All done.')).toEqual([
    ['agent_thought_chunk', `Brief provider hiccup — retrying automatically… (${detail})`],
    ['agent_message_chunk', 'All done.'],
  ]);
});

test.each([
  'The API returned NOT_FOUND (code 404) ⚠ so I fixed the path.',
  '⚠ NOT_FOUND (code 404): is what you saw.\nIt means the model id is wrong.',
])('reply prose about errors is kept verbatim: %s', (text) => {
  expect(streamed(text)).toEqual([['agent_message_chunk', text]]);
});

});

describe('spawn', () => {
// `spawnRunner` composing M43 containment (`nice`/`taskset`) and tearing the detached runner process group down cleanly.

const dirs: string[] = [];
afterEach(() => dirs.splice(0).forEach((d) => rmSync(d, { recursive: true, force: true })));

/** Everything the runner printed and its exit code. */
function finished(child: ReturnType<typeof spawnRunner>): Promise<{ out: string; code: number | null }> {
  let out = '';
  child.stdout.on('data', (chunk: Buffer) => (out += chunk.toString()));
  return new Promise((resolve) => child.once('exit', ((code: number | null) => resolve({ out, code })) as () => void));
}

test('spawnRunner composes under M43 containment: wrappers outermost, concurrency hints set', async () => {
  const fake = mkdtempSync(join(tmpdir(), 'relay-wrap-'));
  dirs.push(fake);
  const nice = join(fake, 'nice');
  writeFileSync(nice, `#!/bin/sh\nprintf '%s ' "$@" > '${join(fake, 'argv')}'\nshift 3\nexec "$@"\n`, { mode: 0o755 });
  const child = spawnRunner(process.execPath, ['-e', 'process.stdout.write(process.env.CARGO_BUILD_JOBS ?? "")'], fake, {}, {
    cpuCores: 2, nice: 5, hostLoad1m: 0, hostCpuPercent: 0, pressure: 'normal',
  }, {
    platform: 'linux', env: {}, resolve: (name) => (name === 'nice' ? nice : null),
  });
  const { out, code } = await finished(child);
  expect(code).toBe(0);
  expect(out).toBe('2');
  expect(readFileSync(join(fake, 'argv'), 'utf8').startsWith(`-n 5 -- ${process.execPath} -e`)).toBe(true);
});

test.skipIf(process.platform === 'win32')('kill() tears a detached runner\'s whole process group down via signalProcessGroup', async () => {
  const work = mkdtempSync(join(tmpdir(), 'relay-spawn-group-'));
  dirs.push(work);
  mkdirSync(join(work, 'x'));
  const child = spawnRunner('sh', ['-c', `sleep 30 & echo $! > '${join(work, 'x', 'stray')}'; wait`], work);
  await vi.waitFor(() => expect(existsSync(join(work, 'x', 'stray'))).toBe(true));
  // the file exists before the shell has written the id into it
  await vi.waitFor(() => expect(readFileSync(join(work, 'x', 'stray'), 'utf8')).toMatch(/^\d+\n/));
  const stray = Number(readFileSync(join(work, 'x', 'stray'), 'utf8'));
  expect(processState(stray)).toBe('live');
  const exit = finished(child);
  expect(child.kill('SIGTERM')).toBe(true);
  await exit;
  await vi.waitFor(() => expect(processState(stray)).not.toBe('live'));
});

test('isolated launches keep only authentication and private paths and discard binary stderr by byte count', async () => {
  const root = mkdtempSync(join(tmpdir(), 'relay-private-'));
  dirs.push(root);
  let stderr = 0;
  const child = spawnRunner(process.execPath, ['-e', `
    process.stderr.write(Buffer.from([0xff, 0, 13, 10]));
    process.stdout.write(JSON.stringify(process.env));
  `], root, { ANTHROPIC_API_KEY: 'test', RELAY_TOOL_TOKEN: 'secret', NODE_OPTIONS: '--bad', HOME: '/original' },
  undefined, undefined, { authKeys: ['ANTHROPIC_API_KEY'], stderrBytes: (size) => { stderr += size; }, stderrError: () => { throw new Error('stderr failed'); } });
  const { out, code } = await finished(child);
  expect(code).toBe(0);
  expect(JSON.parse(out)).toMatchObject({ ANTHROPIC_API_KEY: 'test', HOME: root, TMPDIR: root });
  expect(out).not.toMatch(/RELAY_TOOL_TOKEN|NODE_OPTIONS|npm_config|VITEST|\/original/);
  expect(stderr).toBe(4);
});
});

describe('session-cleanup', () => {
const touch = (path: string): string => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, '{}');
  return path;
};

const withHome = (run: (home: string) => void): void => {
  const home = mkdtempSync(join(tmpdir(), 'cleanup-home-'));
  try {
    run(home);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
};

test('claude: removes the transcript, and a worktree folder once empty; keeps other transcripts and non-worktree folders', () => withHome((home) => {
  const folder = join(home, '.claude', 'projects', '-repo-worktrees-s1');
  const mine = touch(join(folder, 't1.jsonl'));
  cleanupSessionFiles({ runner: 'claude', externalThreadId: 't1', cwd: '/repo/worktrees/s1' }, home);
  expect([existsSync(mine), existsSync(folder)]).toEqual([false, false]);

  const other = touch(join(folder, 't2.jsonl'));
  touch(join(folder, 't1.jsonl'));
  cleanupSessionFiles({ runner: 'claude', externalThreadId: 't1', cwd: '/repo/worktrees/s1' }, home);
  expect(existsSync(other)).toBe(true);

  const plain = join(home, '.claude', 'projects', '-repo');
  touch(join(plain, 't1.jsonl'));
  cleanupSessionFiles({ runner: 'claude', externalThreadId: 't1', cwd: '/repo' }, home);
  expect(existsSync(plain)).toBe(true);
}));

test('missing folders, unknown runners and unsafe thread ids do nothing and never throw', () => withHome((home) => {
  const victim = touch(join(home, '.claude', 'projects', '-x', 'a.jsonl'));
  for (const runner of ['claude', 'codex', 'agy', 'other']) cleanupSessionFiles({ runner, externalThreadId: 'nope', cwd: '/x' }, home);
  cleanupSessionFiles({ runner: 'claude', externalThreadId: '../-x/a', cwd: '/x' }, home);
  expect(existsSync(victim)).toBe(true);
}));
});

describe('remote-process', () => {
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
});

describe('usage-sync', () => {

/** Sessions of every role, and `turn` to add finished turns to them. */
function project() {
  const conn = testProject();
  addSlice(conn, 's1', 'active');
  conn.db.exec(`INSERT INTO runs (id, slice_id, objective, pipeline_json, state, workflow_kind, created_at, updated_at) VALUES
      ('r-slice', 's1', 'x', '[]', 'active', 'delivery', 1, 1), ('r-think', NULL, 'x', '[]', 'active', 'thinking', 1, 1), ('r-rel', NULL, 'x', '[]', 'active', 'release', 1, 1);
    INSERT INTO step_dispatches (id, run_id, step_name, step_type, state, created_at, updated_at) VALUES
      ('d-slice', 'r-slice', 'build', 'agent', 'running', 1, 1), ('d-think', 'r-think', 'look', 'agent', 'running', 1, 1), ('d-rel', 'r-rel', 'notes', 'agent', 'running', 1, 1);
    INSERT INTO sessions (id, agent_name, runner_kind, model_id, is_primary_lead, dispatch_id, state, created_at, updated_at) VALUES
      ('lead', 'Lead', 'claude', 'opus', 1, NULL, 'open', 1, 1), ('named', 'Lead history', 'codex', 'gpt', 0, NULL, 'open', 1, 1), ('helper', 'Helper', 'claude', 'opus', 0, NULL, 'open', 1, 1),
      ('slice', 'Coder', 'claude', 'opus', 0, 'd-slice', 'open', 1, 1), ('think', 'Coder', 'claude', 'opus', 0, 'd-think', 'open', 1, 1), ('rel', 'Coder', 'claude', 'opus', 0, 'd-rel', 'open', 1, 1);`);
  let ordinal = 0;
  const turn = (session: string, endedAt: number | null, state = 'done', quality = 'full', cacheRead = 10): number => {
    ordinal += 1;
    return Number((conn.prepare(`INSERT INTO turns (session_id, ordinal, source, state, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, cost_usd, telemetry_quality, created_at, ended_at)
      VALUES (?, ?, 'step', ?, 100, 20, ?, 5, 0.5, ?, 1, ?) RETURNING id`).get(session, ordinal, state, cacheRead, quality, endedAt) as { id: number }).id);
  };
  return { conn, turn };
}

test('the oldest running turn is read through the partial index turns_active', () => {
  const { conn } = project();
  const plan = conn.prepare(`EXPLAIN QUERY PLAN ${MIN_ACTIVE_TURN_SQL}`).all() as { detail: string }[];
  expect(plan.map((row) => row.detail).join(' ')).toContain('USING COVERING INDEX turns_active');
  expect(minActiveTurnId(conn)).toBeNull();
});
});

