import { expect, test } from 'vitest';
import { migratedGlobalDb, plainConnection, storeAt } from '../../global/fixture';
import { migrate } from '../runner';
import { GLOBAL_MIGRATIONS } from './index';

test('040 gives stored heads a priority, keeps every row, and starts High alerts on and the rest off', () => {
  const db = migratedGlobalDb(GLOBAL_MIGRATIONS.slice(0, 39));
  db.exec("INSERT INTO projects (id, name, path, position, created_at, title, updated_at) VALUES ('p1', 'A', '/w/a', 0, 1, 'A', 1)");
  db.exec("INSERT INTO inbox_head_meta (project_id, synced_at, needs_count) VALUES ('p1', 5, 2)");
  const insert = db.prepare(`INSERT INTO inbox_head (project_id, kind, entity_id, bucket, occurrence, occurred_at, title, snoozed_until)
    VALUES ('p1', 'question', ?, ?, '1', 1, 't', ?)`);
  insert.run('a', 'needs_you', null);
  insert.run('b', 'needs_you', 900);
  insert.run('c', 'ready_to_land', null);
  insert.run('d', 'activity', null);

  migrate(plainConnection(db), GLOBAL_MIGRATIONS);

  expect(db.prepare('SELECT entity_id AS id, priority FROM inbox_head ORDER BY id').all()).toEqual([
    { id: 'a', priority: 'high' }, { id: 'b', priority: 'high' }, { id: 'c', priority: 'normal' }, { id: 'd', priority: 'low' },
  ]);
  const store = storeAt(db, { now: 0 });
  expect(store.inboxHead.listAll(0)[0]!.counts).toEqual({ needs: 2, ready: 0, unread: 0 });
  expect(store.settings.get().notifyEvents).toMatchObject({ highSignIn: true, highQuestion: true, normalReply: false, lowShipped: false });
  expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
  const plan = db.prepare("EXPLAIN QUERY PLAN DELETE FROM host_inbox_state WHERE project_id = 'p1'").all() as { detail: string }[];
  expect(plan.map(({ detail }) => detail)).toEqual([expect.stringContaining('host_inbox_state_project')]);
});
