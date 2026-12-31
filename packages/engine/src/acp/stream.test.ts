import { BlobStore, sweepOrphanBlobs } from '@relay-v3/storage';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, test, vi } from 'vitest';
import { testClock, testProject } from '../pipeline/fixture';
import { SessionRecords } from './records';
import { IsolatedAnswer, TurnStream } from './stream';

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
