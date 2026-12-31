import type { InboxCursor } from '@relay-v3/contract';
import { withinBudget } from '@relay-v3/storage/testing';
import { afterAll, beforeAll, expect, test } from 'vitest';
import { testEngine } from './fixture';
import { inboxHeadSource, inboxSource } from './inbox';
import type { Conn } from './inbox-source';

let engine: ReturnType<typeof testEngine>;

/**
 * 12,000 failed Playbook runs, 60 held builds, and 3,000 put away and 200 snoozed runs. The newest 200 runs are put away,
 * so the live list has to read past them.
 */
beforeAll(() => {
  engine = testEngine();
  engine.conn.db.exec(`
    CREATE TEMP TABLE n AS WITH RECURSIVE n(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM n WHERE n < 12000) SELECT n FROM n;
    INSERT INTO baselines (commit_id, outcome, created_at)
      SELECT 'commit' || n, iif(n = 12000, 'failed', 'passed'), n FROM n ORDER BY n;
    INSERT INTO slices (id, title, position, state, hold_code, hold_message, hold_since, created_at, updated_at)
      SELECT 'h' || n, 'Held', n, 'active', 'needs_decision', 'Pick', n, 1, 1 FROM n WHERE n <= 60;
    INSERT INTO runs (id, objective, pipeline_json, state, workflow_kind, created_at, updated_at, ended_at)
      SELECT printf('r%05d', n), 'o', '{}', 'failed', 'thinking', 1, n, n FROM n;
    INSERT INTO inbox_state (kind, entity_id, occurrence, archived_at)
      SELECT 'playbook', printf('r%05d', n), 'Failed:' || n, n FROM n WHERE n > 11800 OR n <= 2800;
    INSERT INTO inbox_state (kind, entity_id, occurrence, snoozed_until)
      SELECT 'playbook', printf('r%05d', n), 'Failed:' || n, 100000 + n FROM n WHERE n BETWEEN 3001 AND 3200`);
});
afterAll(async () => {
  await engine.remove();
});

/** The scans allowed: the list of ids a lookup is handed, at most a page long. */
const allowScans = { json_each: 'the at most 50 ids of one set-aside page' };
function read<T>(maxQueries: number, indexes: string[], work: (db: Conn) => T) {
  return withinBudget(engine.conn.db, { maxQueries, allowScans }, db => {
    const plans: string[] = [];
    const result = work({
      prepare(sql) {
        const plan = engine.conn.db.prepare('EXPLAIN QUERY PLAN ' + sql).all().map(row => row.detail).join('\n');
        expect(plan).not.toContain('TEMP B-TREE');
        plans.push(plan);
        return db.prepare(sql);
      },
    });
    for (const index of indexes) expect(plans.join('\n')).toMatch(new RegExp(`SEARCH .* INDEX ${index}\\b`));
    return result;
  });
}

const history = ['baselines_accepted_order', 'runs_thinking_recent', 'slices_hold_recent'];

test('the Project Inbox over 12,000 failed runs reads a bounded page of each list by index', async () => {
  const inbox = await read(13, [...history, 'inbox_state_snooze'], (db) => inboxSource(db, () => 13000).load());
  expect(inbox.items[0]?.kind).toBe('baseline');
  const failed = inbox.items.filter((item) => item.kind === 'playbook');
  expect([failed.length, failed[0]?.entityId]).toEqual([50, 'r11800']);
  expect(inbox.items.filter((item) => item.kind === 'slice')).toHaveLength(50);
  expect(inbox.snoozed).toHaveLength(50);
  expect(inbox.counts.high).toBe(8861 /* 9,000 not put away, less 200 snoozed, plus 60 held builds and one broken baseline */);

  const cursor = (source: InboxCursor['source']) => inbox.more.find((more) => more.source === source)!;
  const older = await read(2, ['runs_thinking_recent'], (db) => inboxSource(db, () => 13000, cursor('failedPlaybook')).load());
  expect(older.items[0]?.entityId).toBe('r11750');
  const later = await read(3, ['inbox_state_snooze'], (db) => inboxSource(db, () => 13000, cursor('snoozed')).load());
  expect(later.snoozed[0]?.item.entityId).toBe('r03051');
});

test('the head the host keeps is read within the same bounds, and counts every High item exactly', async () => {
  const head = await read(10, history, (db) => inboxHeadSource(db, () => 13000).load());
  expect(head.items[0]?.kind).toBe('baseline');
  expect(head.counts).toMatchObject({ high: 8861 });
  expect(head.items.filter((item) => item.priority === 'high')).toHaveLength(101);
});
