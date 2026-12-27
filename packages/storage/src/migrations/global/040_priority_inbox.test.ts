import { RPC_CATALOG } from '@relay-v3/contract';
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

  migrate(plainConnection(db), GLOBAL_MIGRATIONS.slice(0, 40));

  expect(db.prepare('SELECT entity_id AS id, priority FROM inbox_head ORDER BY id').all()).toEqual([
    { id: 'a', priority: 'high' }, { id: 'b', priority: 'high' }, { id: 'c', priority: 'normal' }, { id: 'd', priority: 'low' },
  ]);
  expect(db.prepare('SELECT needs_count AS needs, high_count AS high FROM inbox_head_meta').all()).toEqual([{ needs: 2, high: null }]);
  expect(storeAt(db, { now: 0 }).settings.get().notifyEvents).toMatchObject({ highSignIn: true, highQuestion: true });
  expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
  const plan = db.prepare("EXPLAIN QUERY PLAN DELETE FROM host_inbox_state WHERE project_id = 'p1'").all() as { detail: string }[];
  expect(plan.map(({ detail }) => detail)).toEqual([expect.stringContaining('host_inbox_state_project')]);
});

test('041 drops the buckets, keeps a head saved in the current shape, and forgets one saved before it', () => {
  const db = migratedGlobalDb(GLOBAL_MIGRATIONS.slice(0, 40));
  const project = db.prepare('INSERT INTO projects (id, name, path, position, created_at, title, updated_at) VALUES (?, ?, ?, ?, 1, ?, 1)');
  for (const [at, id] of ['old', 'current'].entries()) project.run(id, id, `/w/${id}`, at, id);
  db.exec("INSERT INTO inbox_head_meta (project_id, synced_at, high_count) VALUES ('old', 5, NULL), ('current', 5, 1)");
  const card = JSON.stringify({ badge: 'Question', canDismiss: false, canSnooze: true, alertKey: 'highQuestion', actions: [{ verb: 'open', label: 'Open' }] });
  const insert = db.prepare(`INSERT INTO inbox_head (project_id, kind, entity_id, bucket, priority, occurrence, occurred_at, title, capability_json)
    VALUES (?, 'question', 'q', 'needs_you', 'high', '1', 1, 't', ?)`);
  insert.run('old', null);
  insert.run('current', card);

  migrate(plainConnection(db), GLOBAL_MIGRATIONS);

  expect(storeAt(db, { now: 0 }).inboxHead.listAll(0)).toMatchObject([{ projectId: 'current', counts: { high: 1 }, items: [{ entityId: 'q', priority: 'high', badge: 'Question' }] }]);
  expect(db.prepare('SELECT project_id AS id FROM inbox_head').all()).toEqual([{ id: 'current' }]);
  expect(db.prepare("SELECT name FROM pragma_table_info('inbox_head') WHERE name = 'bucket'").all()).toEqual([]);
  expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
});

test('an upgraded host loses the retired alert types: stored head rows go, and saved switches for them are ignored', () => {
  const db = migratedGlobalDb(GLOBAL_MIGRATIONS.slice(0, 42));
  db.exec("INSERT INTO projects (id, name, path, position, created_at, title, updated_at) VALUES ('p1', 'A', '/w/a', 0, 1, 'A', 1)");
  db.exec("INSERT INTO inbox_head_meta (project_id, synced_at, high_count) VALUES ('p1', 5, 1)");
  const insert = db.prepare(`INSERT INTO inbox_head (project_id, kind, entity_id, priority, occurrence, occurred_at, title, capability_json)
    VALUES ('p1', 'chat', ?, ?, '1', 1, 't', ?)`);
  insert.run('kept', 'high', JSON.stringify({ alertKey: 'highReminder' }));
  insert.run('gone', 'normal', JSON.stringify({ alertKey: 'normalReply' }));
  db.prepare('UPDATE settings SET notify_inbox_json = ?').run(JSON.stringify({ normalReply: true, lowShipped: true, highQuestion: false }));

  migrate(plainConnection(db), GLOBAL_MIGRATIONS);

  expect(db.prepare('SELECT entity_id AS id FROM inbox_head').all()).toEqual([{ id: 'kept' }]);
  const { settings } = storeAt(db, { now: 0 });
  const upgraded = settings.get();
  expect(RPC_CATALOG['global.settings.get'].output.safeParse({ settings: upgraded }).ok).toBe(true);
  expect(upgraded.notifyEvents).toMatchObject({ highQuestion: false, highApproval: true });
  expect(upgraded.notifyEvents).not.toHaveProperty('normalReply');
  settings.set({ notify: false });
  expect(JSON.parse((db.prepare('SELECT notify_inbox_json AS json FROM settings').get() as { json: string }).json)).toEqual({ highQuestion: false });
});
