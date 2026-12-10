import type { RpcOutput } from '@relay-v3/contract';
import { openProjectDatabase } from '@relay-v3/storage';
import { withinBudget } from '@relay-v3/storage/testing';
import { expect, test } from 'vitest';
import { ChatReads } from './chat-reads';

const SESSION = 'chat-10k';
const ITEMS = 10_000;
type Transcript = RpcOutput<'chat.transcript'>;

/** A chat of 10,000 items in 3,334 exchanges (owner message, reasoning, answer), each row counted as it is read. */
function tenThousandItemChat() {
  const conn = openProjectDatabase(':memory:', () => 1);
  conn.db.exec(`INSERT INTO sessions (id, agent_name, runner_kind, state, created_at, updated_at) VALUES ('${SESSION}', 'Lead', 'claude', 'idle', 1, 1)`);
  const turn = conn.db.prepare(`INSERT INTO turns (id, session_id, ordinal, source, state, created_at) VALUES (?, '${SESSION}', ?, 'owner', 'done', 1)`);
  const item = conn.db.prepare(`INSERT INTO items (session_id, turn_id, item_key, ordinal, kind, payload_json, created_at, updated_at)
    VALUES ('${SESSION}', ?, ?, ?, ?, '{"text":"x"}', 1, 1)`);
  const KINDS = ['user_message', 'reasoning', 'assistant_message'];
  conn.transaction(() => {
    for (let n = 1; n <= Math.ceil(ITEMS / 3); n += 1) turn.run(n, n);
    for (let n = 1; n <= ITEMS; n += 1) item.run(Math.ceil(n / 3), `k${n}`, n, KINDS[(n - 1) % 3] ?? '');
  });
  return conn;
}

/** The fastest of 5 warm runs of `work`, after 1 warm-up: one scheduler preemption cannot fail a latency budget. */
function warmMs(work: () => unknown): number {
  work();
  return Math.min(...Array.from({ length: 5 }, () => {
    const started = performance.now();
    work();
    return performance.now() - started;
  }));
}

const ordinals = (page: Transcript): number[] => page.items?.map((shown) => shown.ordinal) ?? [];
const range = (from: number, to: number): number[] => Array.from({ length: to - from + 1 }, (_, i) => from + i);
// Any SCAN of `items` fails the budget; `json_each` walks only the page's own turn ids.
const allowScans = { json_each: 'walks only the page\'s turn ids' };

test('a 10,000-item chat opens tail-first in <= 10 ms, pages older in <= 5 ms and jumps around a match in <= 10 ms, each one bounded page with no SCAN of items', async () => {
  const conn = tenThousandItemChat();
  const reads = (db: typeof conn.db) => new ChatReads({ prepare: (sql) => db.prepare(sql) }, () => '');
  const live = reads(conn.db);

  // Tail-first open: the newest 100, which begin at an exchange's owner message (ordinal 9901), never ordinal 1.
  const tail = await withinBudget(conn.db, { maxQueries: 2, allowScans }, (db) => reads(db).tailItems(SESSION, 100));
  expect([ordinals(tail), tail.hasMoreBefore]).toEqual([range(9901, ITEMS), true]);
  expect(warmMs(() => live.tailItems(SESSION, 100))).toBeLessThanOrEqual(10);

  // An older page: the 100 before the tail's oldest item, and nothing else.
  const older = await withinBudget(conn.db, { maxQueries: 3, allowScans }, (db) => reads(db).transcriptPage(SESSION, { before: 9901 }));
  expect([ordinals(older), older.hasMoreBefore, older.hasMoreAfter]).toEqual([range(9801, 9900), true, true]);
  expect(warmMs(() => live.transcriptPage(SESSION, { before: 9901 }))).toBeLessThanOrEqual(5);

  // A search jump far back reads only the page around the match.
  const around = await withinBudget(conn.db, { maxQueries: 3, allowScans }, (db) => reads(db).transcriptPage(SESSION, { around: 42, limit: 20 }));
  expect([ordinals(around), around.hasMoreBefore, around.hasMoreAfter]).toEqual([range(32, 51), true, true]);
  expect(warmMs(() => live.transcriptPage(SESSION, { around: 42, limit: 20 }))).toBeLessThanOrEqual(10);
});
