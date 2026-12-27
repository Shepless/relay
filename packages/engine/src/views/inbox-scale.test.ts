import type { InboxCursor } from '@relay-v3/contract';
import { withinBudget } from '@relay-v3/storage/testing';
import type { DatabaseSync } from 'node:sqlite';
import { afterAll, beforeAll, expect, test } from 'vitest';
import { testEngine } from './fixture';
import { inboxHeadSource, inboxSource } from './inbox';

let engine: ReturnType<typeof testEngine>;

/**
 * 12,000 finished quick tasks (half shipped), 12,000 failed Playbook runs, 60 held builds, and 3,000 done and 200
 * snoozed Inbox items. The newest 200 finished tasks are done, so the live list has to read past them.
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
    INSERT INTO runs (id, objective, pipeline_json, state, workflow_kind, created_at, updated_at, ended_at)
      SELECT printf('r%05d', n), 'o', '{}', 'failed', 'thinking', 1, n, n FROM n;
    INSERT INTO inbox_state (kind, entity_id, occurrence, archived_at)
      SELECT 'completion', printf('f%05d', n), n || ':ready', n FROM n WHERE n > 11800 OR n <= 2800;
    INSERT INTO inbox_state (kind, entity_id, occurrence, snoozed_until)
      SELECT 'completion', printf('f%05d', n), n || ':ready', 100000 + n FROM n WHERE n BETWEEN 3001 AND 3200`);
});
afterAll(async () => {
  await engine.remove();
});

/** The scans allowed: the list of ids a lookup is handed, at most a page long. */
const allowScans = { json_each: 'the at most 50 ids of one set-aside page', w: 'the same ids, matched as slices and as milestones' };
const read = <T>(maxQueries: number, work: (db: DatabaseSync) => T) => withinBudget(engine.conn.db, { maxQueries, allowScans }, work);

test('the Project Inbox over 12,000 finished tasks and 12,000 failed runs reads a bounded page of each list by index', async () => {
  // fourteen sources, three more pages past the done and shipped tasks, two set-aside pages with a lookup each, the answered questions, and one count each for the held builds, failed runs and done tasks
  const inbox = await read(25, (db) => inboxSource(db, () => 13000).load());
  const finished = inbox.items.filter((item) => item.kind === 'completion');
  expect([finished.length, finished[0]?.entityId]).toEqual([50, 'f11799']);
  expect(inbox.items.filter((item) => item.kind === 'slice')).toHaveLength(50);
  expect(inbox.items.filter((item) => item.kind === 'playbook')).toHaveLength(50);
  expect([inbox.done.length, inbox.snoozed.length]).toEqual([25, 25]); // the shipped half of each page has no card to restore
  expect(inbox.counts.high).toBe(12060);

  const cursor = (source: InboxCursor['source']) => inbox.more.find((more) => more.source === source)!;
  const older = await read(2, (db) => inboxSource(db, () => 13000, cursor('completion')).load());
  expect(older.items[0]?.entityId).toBe('f11699');
  const moreDone = await read(2, (db) => inboxSource(db, () => 13000, cursor('archived')).load());
  expect(moreDone.done[0]?.item.entityId).toBe('f11949');
});

test('the head the host keeps is read within the same bounds, and counts every High item exactly', async () => {
  // the fourteen source pages, three more past the done and shipped tasks, and one count each for the held builds, failed runs and done tasks
  const head = await read(20, (db) => inboxHeadSource(db, () => 13000).load());
  expect(head.counts).toMatchObject({ high: 12060 });
  expect(head.items.filter((item) => item.priority === 'high')).toHaveLength(100);
});
