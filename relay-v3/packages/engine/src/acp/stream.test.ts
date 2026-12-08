import { BlobStore, sweepOrphanBlobs } from '@relay-v3/storage';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, test } from 'vitest';
import { testClock, testProject } from '../pipeline/fixture';
import { SessionRecords } from './records';
import { TurnStream } from './stream';

const dirs: string[] = [];
afterEach(() => void dirs.splice(0).forEach((dir) => rmSync(dir, { recursive: true, force: true })));

test('a long reply streamed in many revisions is kept inline as it streams and written to blobs/ once, leaving no orphan', () => {
  const conn = testProject();
  const dir = mkdtempSync(join(tmpdir(), 'turn-stream-'));
  dirs.push(dir);
  const blobs = new BlobStore(join(dir, 'blobs'));
  const clock = testClock();
  const records = new SessionRecords(conn, blobs, { sessionId: 'chat', agentName: 'Lead', runner: 'claude', model: 'opus', effort: null, speed: null, dispatchId: null }, clock.now);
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
