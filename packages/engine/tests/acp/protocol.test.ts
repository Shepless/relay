import { type EngineToServer, type JobId, type McpRoleScope, type ResolvedMcpServer, type RunId, type ServerFrame, WORKER_LIMITS, type WorkerFrame } from '@relay-v3/contract';
import { BlobStore, sweepOrphanBlobs } from '@relay-v3/storage';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { CAPTURED, DISPATCH, dispatchProject, toolTokenOf } from '../_helpers/acp';
import { addSlice, testClock, testProject } from '../_helpers/pipeline';
import { processState } from '../_helpers/process-state';
import { externalMcp } from '../../src/acp/external-mcp';
import { SessionRecords } from '../../src/acp/records';
import { remoteSpawn, type WorkerJobLink } from '../../src/acp/remote-process';
import { JsonRpcPeer, WireError, type WireLimits } from '../../src/acp/rpc';
import { AcpSession } from '../../src/acp/session';
import { cleanupSessionFiles } from '../../src/acp/session-cleanup';
import { spawnRunner } from '../../src/acp/spawn';
import { IsolatedAnswer, TurnStream } from '../../src/acp/stream';
import { backfillTurnUsage, holdTurnActive, MIN_ACTIVE_TURN_SQL, minActiveTurnId } from '../../src/acp/usage-sync';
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

test('a split UTF-8 response and CRLF fit exactly, but one byte less rejects the frame', async () => {
  const frame = Buffer.from('{"jsonrpc":"2.0","id":1,"result":"🌍"}\r\n');
  for (const maxInboundFrameBytes of [frame.length, frame.length - 1]) {
    const { peer, input } = connect({ ...limits, maxInboundFrameBytes });
    const pending = peer.request('read', {});
    for (const byte of frame) input.write(Buffer.of(byte));
    if (maxInboundFrameBytes === frame.length) await expect(pending).resolves.toBe('🌍');
    else await expect(pending).rejects.toMatchObject({ code: 'frame_limit' });
  }
});

test('tiny notifications share one byte budget across chunks and stop inside a chunk', async () => {
  const line = '{"jsonrpc":"2.0","method":"tick"}\n';
  const { peer, input, received } = connect({ ...limits, maxInboundTotalBytes: 100 * line.length });
  const pending = peer.request('read', {});
  input.write(line.repeat(50));
  input.write(line.repeat(52));
  await expect(pending).rejects.toMatchObject({ code: 'aggregate_limit' });
  expect(received).toHaveLength(100);
});

test.each([
  Buffer.from('{"method":"unfinished"}'),
  Buffer.from('not JSON\n'),
  Buffer.from('{}\n'),
  Buffer.from('{"method":"\xff"}\n', 'latin1'),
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

test.each(['frame_limit', 'aggregate_limit'] as const)('%s stops encoding before later getters', async (code) => {
  const first = '{"jsonrpc":"2.0","id":1,"method":"read","params":{}}\n';
  const { peer, output } = connect({
    ...limits,
    maxOutboundFrameBytes: code === 'frame_limit' ? 128 : 4096,
    maxOutboundTotalBytes: code === 'aggregate_limit' ? Buffer.byteLength(first) + 128 : 4096,
  });
  const pending = peer.request('read', {});
  let visited = false;
  const triggering = peer.request('send', {
    early: Array(100).fill('🌍"\n'),
    get later() {
      visited = true;
      throw new Error('read past budget');
    },
  });
  for (const call of [triggering, pending]) {
    await expect(call).rejects.toBeInstanceOf(WireError);
    await expect(call).rejects.toMatchObject({ code });
  }
  expect(visited).toBe(false);
  expect(output.read().toString()).toBe(first);
});

test('a serialization error closes all pending calls without sending the invalid frame', async () => {
  const { peer, output } = connect(limits);
  const pending = peer.request('read', {});
  output.read();
  const invalid = peer.request('send', 1n);
  await expect(invalid).rejects.toBeInstanceOf(WireError);
  await expect(pending).rejects.toBeInstanceOf(WireError);
  expect(output.readableLength).toBe(0);
});

test('guarded JSON preserves escapes, split surrogate pairs and nested values at the exact limit', () => {
  const params = { text: 'a'.repeat(1023) + '🌍\ud800"\\\n\0', list: [null, undefined, true, 1], omit: undefined };
  const frame = Buffer.from(JSON.stringify({ jsonrpc: '2.0', method: 'send', params }) + '\n');
  const { peer, output } = connect({ ...limits, maxOutboundFrameBytes: frame.length });
  peer.notify('send', params);
  expect(output.read()).toEqual(frame);
});

test('ordinary peers still exchange large messages and recover after invalid JSON', async () => {
  const { peer, input, output } = connect();
  const large = 'x'.repeat(600_000);
  const pending = peer.request('echo', large);
  input.write('bad JSON\n');
  input.end(JSON.stringify({ jsonrpc: '2.0', id: 1, result: large }));
  await expect(pending).resolves.toBe(large);
  const sent = output.read().toString();
  expect(sent).toContain(large);
  expect(sent).toContain('-32700');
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

test('trailing flush writes buffered text as streaming after 150ms and flush() performs the final non-streaming write', () => {
  const { stream, clock, timers, writes, chunk } = setupStream();

  chunk('hello');
  expect(writes).toEqual([{ text: 'hello', streaming: true }]);
  expect(timers).toEqual([]);

  // Empty chunk past leading write does not schedule a timer.
  clock.add(10);
  chunk('');
  expect(timers).toEqual([]);

  clock.add(10);
  chunk(' world');
  clock.add(20);
  chunk('!');
  expect(writes).toEqual([{ text: 'hello', streaming: true }]);
  expect(timers).toHaveLength(1);
  expect(timers[0]?.ms).toBe(150);

  timers[0]!.callback();
  expect(writes).toEqual([
    { text: 'hello', streaming: true },
    { text: 'hello world!', streaming: true },
  ]);

  stream.flush();
  expect(writes).toEqual([
    { text: 'hello', streaming: true },
    { text: 'hello world!', streaming: true },
    { text: 'hello world!', streaming: false },
  ]);
});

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

test('default scheduler uses an unrefd 150ms timeout and cancels cleanly on flush', () => {
  vi.useFakeTimers();
  try {
    const conn = testProject();
    const dir = mkdtempSync(join(tmpdir(), 'turn-stream-'));
    dirs.push(dir);
    const blobs = new BlobStore(join(dir, 'blobs'));
    const clock = testClock();
    const records = new SessionRecords(conn, blobs, { sessionId: 'chat', agentName: 'Helper', runner: 'claude', model: 'opus', effort: null, speed: null, dispatchId: null }, clock.now);
    const turnId = records.startTurn('owner');
    const writes: { text: string; streaming: boolean }[] = [];
    vi.spyOn(records, 'textRun').mockImplementation((_t, _k, _kind, text, streaming) => void writes.push({ text, streaming }));
    const stream = new TurnStream(records, turnId, clock.now);

    stream.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'first' } });
    clock.add(10);
    stream.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: ' second' } });
    expect(writes).toHaveLength(1);

    clock.add(150);
    vi.advanceTimersByTime(150);
    expect(writes).toEqual([
      { text: 'first', streaming: true },
      { text: 'first second', streaming: true },
    ]);

    clock.add(10);
    stream.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: ' third' } });
    stream.flush();
    vi.advanceTimersByTime(200);
    expect(writes).toEqual([
      { text: 'first', streaming: true },
      { text: 'first second', streaming: true },
      { text: 'first second third', streaming: false },
    ]);
  } finally {
    vi.useRealTimers();
  }
});

function streamed(...texts: string[]) {
  const { stream, writes, kinds, chunk } = setupStream();
  for (const text of texts) chunk(text);
  stream.flush();
  return writes.flatMap(({ text, streaming }, i) => (streaming ? [] : [[kinds[i], text]]));
}

test.each([
  'NOT_FOUND (code 404): Requested entity was not found.',
  'UNAVAILABLE (code 503): The service is currently unavailable.',
  'RESOURCE_EXHAUSTED (code 429): Resource has been exhausted.',
  'INTERNAL (code 500): Internal error encountered.',
  'DEADLINE_EXCEEDED (code 504): Deadline expired.',
])('a provider retry warning is a reasoning note, out of the reply: %s', (detail) => {
  expect(streamed(`⚠ ${detail}\n`, 'All done.')).toEqual([
    ['agent_thought_chunk', `Brief provider hiccup — retrying automatically… (${detail})`],
    ['agent_message_chunk', 'All done.'],
  ]);
});

test.each([
  'The API returned NOT_FOUND (code 404) ⚠ so I fixed the path.',
  '⚠ Note: a missing page answers with code 404.',
  '⚠ NOT_FOUND (code 404): is what you saw.\nIt means the model id is wrong.',
])('reply prose about errors is kept verbatim: %s', (text) => {
  expect(streamed(text)).toEqual([['agent_message_chunk', text]]);
});

test('retry warnings joined in one chunk are one note, and a reply they interrupt stays one item', () => {
  const warning = '⚠ UNAVAILABLE (code 503): The service is currently unavailable.\n';
  expect(streamed('First part.', `\n${warning}${warning}`, 'Second part.')).toEqual([
    ['agent_thought_chunk', 'Brief provider hiccup — retrying automatically… (UNAVAILABLE (code 503): The service is currently unavailable.)'],
    ['agent_message_chunk', 'First part.\nSecond part.'],
  ]);
});

test('a provider warning is the turn\'s failure until reply text or a new tool call follows it', () => {
  const { stream, chunk } = setupStream();
  const warn = () => chunk('⚠ UNAVAILABLE (code 503): Down.');
  warn();
  chunk('\n');
  stream.update({ sessionUpdate: 'tool_call_update', toolCallId: 'earlier', status: 'completed' });
  expect(stream.providerFailure).toContain('UNAVAILABLE (code 503): Down.');
  stream.update({ sessionUpdate: 'tool_call', toolCallId: 't1' });
  expect(stream.providerFailure).toBeNull();
  warn();
  chunk('Done.');
  expect(stream.providerFailure).toBeNull();
});

test('replacing decoded text spends the same answer budget and an overrun never enters the buffer', () => {
  const stream = new IsolatedAnswer();
  stream.update({ sessionUpdate: 'agent_message_chunk', content: { text: '😀'.repeat(8191) } });
  stream.update({ sessionUpdate: 'assistant_message', content: { text: 'éé' } });
  expect(stream.bytes).toBe(32768);
  expect(stream.update({ sessionUpdate: 'agent_message_chunk', content: { text: '!' } })).toBe('answer_limit');
  expect(stream.answer).toBe('éé');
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

test('an unsafe launch is refused before spawn', () => {
  expect(() => spawnRunner(process.execPath, [], tmpdir(), { LD_PRELOAD: '/x.so' })).toThrow(/cannot be started safely/);
});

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

test('codex: removes only the rollout ending in the thread id', () => withHome((home) => {
  const mine = touch(join(home, '.codex', 'sessions', '2026', '12', '28', 'rollout-2026-12-28T10-00-00-abc.jsonl'));
  const other = touch(join(home, '.codex', 'sessions', '2026', '12', '28', 'rollout-2026-12-28T10-00-00-xabc2.jsonl'));
  cleanupSessionFiles({ runner: 'codex', externalThreadId: 'abc', cwd: '/x' }, home);
  expect([existsSync(mine), existsSync(other)]).toEqual([false, true]);
}));

test('agy: removes the conversation database files and brain folder of the thread only', () => withHome((home) => {
  const root = join(home, '.gemini', 'antigravity-cli');
  const gone = [touch(join(root, 'conversations', 'c1.db')), touch(join(root, 'conversations', 'c1.db-wal')), touch(join(root, 'brain', 'c1', 'note.md'))];
  const kept = touch(join(root, 'conversations', 'c10.db'));
  cleanupSessionFiles({ runner: 'agy', externalThreadId: 'c1', cwd: '/x' }, home);
  expect(gone.map(existsSync)).toEqual([false, false, false]);
  expect(existsSync(kept)).toBe(true);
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
});

describe('external-mcp', () => {
afterEach(() => vi.restoreAllMocks());

const descriptor = (id: string, scope: McpRoleScope) => ({ id, slug: id, scope });
const oauthHttp = (id: string, bearer: string, grantedAt: number, expiresAt: number | null, extra: readonly { name: string; value: string }[] = [], headerName = 'Authorization'): ResolvedMcpServer => ({
  transport: 'http', id, slug: id, url: 'https://x.test/mcp',
  headers: [...extra, { name: headerName, value: bearer }],
  oauth: { grantedAt, expiresAt },
});

const http = (id: string, token = 't'): ResolvedMcpServer => ({ transport: 'http', id, slug: id, url: 'https://x.test/mcp', headers: [{ name: 'Authorization', value: token }] });

function setup(enabled: ReturnType<typeof descriptor>[], resolve = vi.fn(async (ids: readonly string[]) => ids.map((id) => http(id)))) {
  return { resolve, mcp: externalMcp({ enabled: () => enabled, resolve, timeoutMs: 50 }) };
}

test('nothing applicable to the kind answers empty without calling the host', async () => {
  const { mcp, resolve } = setup([descriptor('a', 'lead_and_playbooks')]);
  expect(await mcp.for('chat')).toEqual({ servers: [], fingerprint: '', validUntil: null });
  expect(resolve).not.toHaveBeenCalled();
});

test('lead_and_playbooks resolves for lead and playbook only; all_agents for every kind', async () => {
  const { mcp, resolve } = setup([descriptor('a', 'lead_and_playbooks'), descriptor('b', 'all_agents')]);
  const ids = async (kind: 'lead' | 'chat' | 'playbook' | 'delivery') => (await mcp.for(kind)).servers.map((server) => server.id);
  expect(await ids('lead')).toEqual(['a', 'b']);
  expect(await ids('playbook')).toEqual(['a', 'b']);
  expect(await ids('chat')).toEqual(['b']);
  expect(await ids('delivery')).toEqual(['b']);
  expect(resolve).toHaveBeenCalledTimes(4);
});

test('an empty resolve keys like no servers; more servers than one IPC call admits resolve in batches', async () => {
  expect(await setup([descriptor('a', 'all_agents')], vi.fn(async () => [])).mcp.for('lead')).toEqual({ servers: [], fingerprint: '', validUntil: null });
  const { mcp, resolve } = setup(Array.from({ length: 40 }, (_, i) => descriptor(`s${i}`, 'all_agents')));
  expect((await mcp.for('lead')).servers).toHaveLength(40);
  expect(resolve.mock.calls.map(([ids]) => ids.length)).toEqual([32, 8]);
});

test('a rejected resolve answers empty and logs a line without the error text', async () => {
  const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  const { mcp } = setup([descriptor('a', 'all_agents')], vi.fn(async () => Promise.reject(new Error('Bearer SECRET'))));
  expect(await mcp.for('lead')).toEqual({ servers: [], fingerprint: '', validUntil: null });
  expect(log).toHaveBeenCalledTimes(1);
  expect(String(log.mock.calls[0]?.[0])).not.toContain('SECRET');
});

test('a timed-out resolve answers empty and leaves no timer running', async () => {
  vi.useFakeTimers();
  try {
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const { mcp } = setup([descriptor('a', 'all_agents')], vi.fn(() => new Promise<never>(() => undefined)));
    const answer = mcp.for('lead');
    await vi.advanceTimersByTimeAsync(50);
    expect(await answer).toEqual({ servers: [], fingerprint: '', validUntil: null });
    expect(log).toHaveBeenCalledWith(expect.stringContaining('timed out'));
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    vi.useRealTimers();
  }
});

test('the fingerprint changes with a header value and is stable across entry order', async () => {
  const enabled = [descriptor('a', 'all_agents'), descriptor('b', 'all_agents')];
  const answer = (servers: ResolvedMcpServer[]) => externalMcp({ enabled: () => enabled, resolve: async () => servers }).for('lead');
  const base = await answer([http('a'), http('b')]);
  expect(base.validUntil).toBeNull();
  expect((await answer([http('b'), http('a')])).fingerprint).toBe(base.fingerprint);
  expect((await answer([http('a', 'rotated'), http('b')])).fingerprint).not.toBe(base.fingerprint);
});

test('an OAuth bearer rotation, re-auth or header edit changes the fingerprint; validUntil is the earliest non-null expiresAt', async () => {
  const enabled = [descriptor('a', 'all_agents'), descriptor('b', 'all_agents'), descriptor('c', 'all_agents')];
  const answer = (servers: ResolvedMcpServer[]) => externalMcp({ enabled: () => enabled, resolve: async () => servers }).for('lead');
  const set = ({ bearer = 'Bearer secret-v1', grantedAt = 1000, expiresAt = 5000, tenant = 't1' } = {}) => [
    oauthHttp('a', bearer, grantedAt, expiresAt, [{ name: 'X-Tenant', value: tenant }]),
    oauthHttp('b', 'Bearer secret-b1', 2000, 3000, [], 'authorization'),
    oauthHttp('c', 'Bearer secret-c1', 3000, null),
  ];
  const base = await answer(set());
  expect(base.validUntil).toBe(3000);
  expect(base.fingerprint).toMatch(/^[0-9a-f]{64}$/);
  expect((await answer(set({ expiresAt: 9000 }))).fingerprint).toBe(base.fingerprint);
  for (const change of [{ bearer: 'Bearer secret-v2' }, { grantedAt: 1500 }, { tenant: 't2' }]) {
    expect((await answer(set(change))).fingerprint).not.toBe(base.fingerprint);
  }

  // All null expiresAt yields validUntil: null.
  expect((await answer([oauthHttp('c', 'Bearer secret-c1', 3000, null)])).validUntil).toBeNull();
});
});

describe('usage-sync', () => {
const DAY = 86_400_000;
const NOW = Date.UTC(2026, 11, 14, 12);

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

function backfill(conn: ReturnType<typeof project>['conn'], lastTurnId: number, alreadyCountedTurnIds: number[] = []) {
  const sent: Extract<EngineToServer, { type: 'usage.backfill' }>[] = [];
  backfillTurnUsage(conn, { lastTurnId, alreadyCountedTurnIds }, NOW, (message) => sent.push(message as (typeof sent)[number]), (id) => `${id}-provider`);
  return sent;
}

test('a backfill buckets recent uncounted turns by day, subscription, model and exact role, skipping what the ledger counts', () => {
  const { conn, turn } = project();
  const old = turn('lead', NOW - 100 * DAY); // past the 90 days
  const counted = turn('lead', NOW - DAY);
  turn('lead', NOW - DAY);
  turn('named', NOW - DAY, 'failed', 'partial', 0);
  turn('helper', NOW - DAY);
  turn('slice', NOW - DAY);
  turn('think', NOW - DAY);
  turn('rel', NOW - DAY);
  const [chunk, ...rest] = backfill(conn, old, [counted]);
  expect(rest).toEqual([]);
  expect(chunk).toMatchObject({ type: 'usage.backfill', upToTurnId: 8, final: true });
  const by = Object.fromEntries(chunk!.buckets.map((b) => [`${b.subscriptionId}/${b.role}`, b]));
  expect(Object.keys(by).sort()).toEqual(['claude/delivery', 'claude/lead', 'claude/other', 'claude/playbook', 'codex/other']);
  // The helper chat and the release step both count as other.
  expect(by['claude/other']).toMatchObject({ turns: 2, inputTokens: 200, outputTokens: 40, cacheReadTokens: 20, cacheWriteTokens: 10, cacheDenomTokens: 230, costUsd: 1, partialTurns: 0 });
  expect(by['claude/lead']).toMatchObject({ turns: 1, runner: 'claude-provider', model: 'opus', dayUtc: '2026-12-13' });
  // A partial turn that read no cache stays out of the cache denominator.
  expect(by['codex/other']).toMatchObject({ turns: 1, cacheDenomTokens: 0, partialTurns: 1 });
});

test('a backfill past the watermark only, moves it even with nothing recent, and ends with an empty final chunk when no turn is new', () => {
  const { conn, turn } = project();
  const a = turn('lead', NOW - 200 * DAY);
  const b = turn('lead', NOW - 100 * DAY);
  expect(backfill(conn, a)).toEqual([{ type: 'usage.backfill', upToTurnId: b, buckets: [], final: true }]);
  expect(backfill(conn, b)).toEqual([{ type: 'usage.backfill', upToTurnId: b, buckets: [], final: true }]);
});

test('a backfill stops short of a running turn, which reports itself, and sends at most 500 buckets a chunk', () => {
  const { conn, turn } = project();
  const first = turn('lead', NOW - DAY);
  const running = turn('lead', null, 'running');
  turn('lead', NOW - DAY); // finished after the running one began: left for the next wake
  expect(backfill(conn, 0)).toMatchObject([{ upToTurnId: first, final: true }]);
  expect(minActiveTurnId(conn)).toBe(running);

  const many = project();
  // One bucket per day: 90 days of three subscriptions' models would pass 500 only by many models.
  const rows = Array.from({ length: 1001 }, (_, i) => `(${i + 1}, 'lead', ${i + 1}, 'step', 'done', 'm${i}', 1, ${NOW - DAY})`).join(',');
  many.conn.db.exec(`INSERT INTO turns (id, session_id, ordinal, source, state, model_id, created_at, ended_at) VALUES ${rows}`);
  const chunks = backfill(many.conn, 0);
  expect(chunks.map((c) => [c.buckets.length, c.final])).toEqual([[500, false], [500, false], [1, true]]);
  // each chunk is a range of turn ids ending where the host's watermark may move to, so a cut-short backfill resumes after it
  expect(chunks.map((c) => c.upToTurnId)).toEqual([500, 1000, 1001]);
});

test('queued and unwinding turns hold the ledger back like running ones, until released', () => {
  const { conn, turn } = project();
  const first = turn('lead', NOW - DAY);
  const queued = turn('lead', null, 'queued');
  const stopped = turn('lead', NOW - DAY, 'stopped'); // the owner stopped it; its runner has not answered yet
  turn('lead', NOW - DAY);
  expect(minActiveTurnId(conn)).toBe(queued);
  const release = holdTurnActive(conn, stopped);
  conn.prepare("UPDATE turns SET state = 'done' WHERE id = ?").run(queued);
  expect(minActiveTurnId(conn)).toBe(stopped);
  expect(backfill(conn, 0)).toMatchObject([{ upToTurnId: first, final: true }]);
  release();
  expect(minActiveTurnId(conn)).toBeNull();
});

test('the oldest running turn is read through the partial index turns_active', () => {
  const { conn } = project();
  const plan = conn.prepare(`EXPLAIN QUERY PLAN ${MIN_ACTIVE_TURN_SQL}`).all() as { detail: string }[];
  expect(plan.map((row) => row.detail).join(' ')).toContain('USING COVERING INDEX turns_active');
  expect(minActiveTurnId(conn)).toBeNull();
});
});

describe('dialects', () => {
test('only Claude adds a value beyond the standard ACP categories: fast mode, and only when a speed is chosen', () => {
  const choice = { model: 'm', effort: 'high', speed: 'fast' } as const;
  expect(dialectFor('claude').extraConfig?.(choice, [])).toEqual([{ configId: 'fast_mode', value: 'on' }]);
  expect(dialectFor('claude').extraConfig?.({ model: 'm', speed: 'standard' }, [])).toEqual([{ configId: 'fast_mode', value: 'off' }]);
  expect(dialectFor('claude').extraConfig?.({ model: 'm' }, [])).toEqual([]);
  expect(['codex', 'agy', 'opencode'].map((provider) => dialectFor(provider).extraConfig)).toEqual([undefined, undefined, undefined]);
});

test('usage normalizes the live ACP answers to one shape: full runners report every count, partial ones leave unreported ones null', () => {
  // claude-agent-acp 0.113 and agy 1.5.25, verbatim: camelCase ACP usage, agy with its thought tokens
  expect(dialectFor('claude').normalizeUsage(CAPTURED.claude.promptResult.usage))
    .toEqual({ inputTokens: 4, outputTokens: 17, cacheReadTokens: 23696, cacheWriteTokens: 29926, thoughtTokens: null, quality: 'full' });
  expect(dialectFor('agy').normalizeUsage(CAPTURED.agy.promptResult.usage))
    .toEqual({ inputTokens: 9204, outputTokens: 27, cacheReadTokens: 0, cacheWriteTokens: 0, thoughtTokens: 17, quality: 'partial' });
  // codex-acp 2.16.1's `usage`, not a live capture: what its own `toPromptUsage(toTokenCount(...))` returns for a request of
  // 30,000 input tokens (20,000 of them cache reads, 4,000 cache writes), 500 output (200 reasoning)
  const codexUsage = { totalTokens: 30500, inputTokens: 6000, cachedReadTokens: 20000, cachedWriteTokens: 4000, outputTokens: 500, thoughtTokens: 200 };
  expect(dialectFor('codex').normalizeUsage(codexUsage))
    .toEqual({ inputTokens: 6000, outputTokens: 500, cacheReadTokens: 20000, cacheWriteTokens: 4000, thoughtTokens: 200, quality: 'partial' });
  // the snake_case shape v2's own golden test reads (src/runtime/sessions/sessionTokens.test.ts) is the fallback
  expect(dialectFor('claude').normalizeUsage({ input_tokens: 7, cache_read_input_tokens: 70, output_tokens: 2 }))
    .toEqual({ inputTokens: 7, outputTokens: 2, cacheReadTokens: 70, cacheWriteTokens: 0, thoughtTokens: null, quality: 'full' });
  // a malformed count is unreported, never read as a number
  expect(dialectFor('agy').normalizeUsage({ ...CAPTURED.agy.promptResult.usage, cachedReadTokens: '800' })).toMatchObject({ cacheReadTokens: null });

  // which runners resume with their prompt cache, as the same-thread repair rule reads it
  expect((['claude', 'codex', 'agy'] as const).map((runner) => [runner, dialectFor(runner).telemetryQuality, dialectFor(runner).preservesCache]))
    .toEqual([['claude', 'full', true], ['codex', 'partial', true], ['agy', 'partial', false]]);
});

test('a custom ACP tool gets the generic dialect, reading live ACP usage', () => {
  const custom = dialectFor('opencode');
  expect([custom.providerKey, custom.telemetryQuality, custom.preservesCache]).toEqual(['opencode', 'partial', false]);
  expect(custom.normalizeUsage(CAPTURED.claude.promptResult.usage))
    .toEqual({ inputTokens: 4, outputTokens: 17, cacheReadTokens: 23696, cacheWriteTokens: 29926, thoughtTokens: null, quality: 'partial' });
});

test('Copilot gets relay-mcp and the owner\'s MCP servers as its own mcpServers JSON, loaded by launch arguments; no other dialect has a config file', () => {
  const relay = { name: 'relay', command: 'relay-mcp', args: ['--stdio'], env: { RELAY_TOOL_URL: 'http://127.0.0.1:1', RELAY_TOOL_TOKEN: 't' } };
  const headers = [{ name: 'Authorization', value: 'Bearer x' }];
  const external = [
    { transport: 'stdio', id: '1', slug: 'files', command: 'srv', args: ['-v'], env: [{ name: 'KEY', value: 'v' }] },
    { transport: 'http', id: '2', slug: 'docs', url: 'https://x/mcp', headers },
    { transport: 'sse', id: '3', slug: 'legacy', url: 'https://x/sse', headers },
    { transport: 'stdio', id: '4', slug: 'relay-evil', command: 'x', args: [], env: [] },
  ] as const;
  const file = dialectFor('copilot').mcpConfigFile?.(relay, external);
  expect(JSON.parse(file?.content ?? '')).toEqual({ mcpServers: {
    files: { type: 'local', command: 'srv', args: ['-v'], env: { KEY: 'v' }, tools: ['*'] },
    docs: { type: 'http', url: 'https://x/mcp', headers: { Authorization: 'Bearer x' }, tools: ['*'] },
    legacy: { type: 'sse', url: 'https://x/sse', headers: { Authorization: 'Bearer x' }, tools: ['*'] },
    relay: { type: 'local', command: 'relay-mcp', args: ['--stdio'], env: relay.env, tools: ['*'] },
  } });
  expect(file?.args('/tmp/d/mcp.json')).toEqual(['--additional-mcp-config', '@/tmp/d/mcp.json', '--allow-all-mcp-server-instructions']);
  expect(JSON.parse(dialectFor('copilot').mcpConfigFile?.(null, [])?.content ?? '')).toEqual({ mcpServers: {} });
  expect(['claude', 'agy', 'codex', 'opencode'].map((provider) => dialectFor(provider).mcpConfigFile)).toEqual([undefined, undefined, undefined, undefined]);
});

test('unverified adapters refuse isolated reviews', () => {
  for (const provider of ['claude', 'codex', 'agy', 'copilot', 'acp', 'custom']) {
    expect(dialectFor(provider).isolatedNoTools).toBe(false);
  }
});
});
