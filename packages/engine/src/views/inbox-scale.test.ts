import type { InboxCursor } from '@relay-v3/contract';
import { withinBudget } from '@relay-v3/storage/testing';
import type { DatabaseSync } from 'node:sqlite';
import { afterAll, beforeAll, expect, test } from 'vitest';
import { testEngine } from './fixture';
import { inboxHeadSource, inboxSource } from './inbox';

let engine: ReturnType<typeof testEngine>;

/**
 * 12,000 finished builds (half released), 60 held ones, and 3,000 done and 200 snoozed Inbox items. The newest 200
 * finished builds are done, so the live list has to read past them.
 */
beforeAll(() => {
  engine = testEngine();
  engine.conn.db.exec(`
    CREATE TEMP TABLE n AS WITH RECURSIVE n(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM n WHERE n < 12000) SELECT n FROM n;
    INSERT INTO releases (id, idempotency_key, title, target, state, created_at, updated_at, released_at) VALUES ('old', 'old', 'R', 'none', 'released', 1, 1, 1);
    INSERT INTO slices (id, title, position, state, release_id, created_at, updated_at)
      SELECT printf('f%05d', n), 'Built', n, iif(n % 2, 'completed', 'released'), iif(n % 2, NULL, 'old'), 1, n FROM n;
    INSERT INTO slices (id, title, position, state, hold_code, hold_message, hold_since, created_at, updated_at)
      SELECT 'h' || n, 'Held', n, 'active', 'needs_decision', 'Pick', n, 1, 1 FROM n WHERE n <= 60;
    INSERT INTO inbox_state (kind, entity_id, occurrence, archived_at)
      SELECT 'completion', printf('f%05d', n), CAST(n AS TEXT), n FROM n WHERE n > 11800 OR n <= 2800;
    INSERT INTO inbox_state (kind, entity_id, occurrence, snoozed_until)
      SELECT 'completion', printf('f%05d', n), CAST(n AS TEXT), 100000 + n FROM n WHERE n BETWEEN 3001 AND 3200`);
});
afterAll(async () => {
  await engine.remove();
});

/** The one scan allowed: the list of ids a lookup is handed, at most a page long. */
const allowScans = { json_each: 'the at most 50 ids of one set-aside page' };
const read = <T>(maxQueries: number, work: (db: DatabaseSync) => T) => withinBudget(engine.conn.db, { maxQueries, allowScans }, work);

test('the Project Inbox over 12,000 finished builds reads a bounded page of each list by index', async () => {
  // nine sources, two more pages past the done builds, two set-aside pages with a lookup each, and the answered questions
  const inbox = await read(16, (db) => inboxSource(db, () => 1000).load());
  const finished = inbox.items.filter((item) => item.kind === 'completion');
  expect([finished.length, finished[0]?.entityId]).toEqual([25, 'f11800']);
  expect(inbox.items.filter((item) => item.kind === 'slice')).toHaveLength(50);
  expect([inbox.done.length, inbox.snoozed.length]).toEqual([50, 50]);

  const cursor = (source: InboxCursor['source']) => inbox.more.find((more) => more.source === source)!;
  const older = await read(1, (db) => inboxSource(db, () => 1000, cursor('completion')).load());
  expect(older.items[0]?.entityId).toBe('f11775');
  const moreDone = await read(2, (db) => inboxSource(db, () => 1000, cursor('archived')).load());
  expect(moreDone.done[0]?.item.entityId).toBe('f11950');
});

test('the head the host keeps is read within the same bounds, and counts all the held builds', async () => {
  // the eleven source pages, and one count for the held builds past their page
  const head = await read(12, (db) => inboxHeadSource(db, () => 1000).load());
  expect(head.items).toHaveLength(50);
  expect(head.counts.needs).toBe(60);
});
