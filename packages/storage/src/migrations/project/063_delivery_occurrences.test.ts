import { expect, test } from 'vitest';
import { plainConnection } from '../../global/fixture';
import { migrate, PROJECT_MIGRATIONS } from '../../index';
import { migratedProjectDb, seedProject } from '../../project/fixture';

test('migration-063-occurrences restores only open waves and orders repeated checks and waits', ({ onTestFinished }) => {
  const db = migratedProjectDb(PROJECT_MIGRATIONS.slice(0, 62));
  onTestFinished(() => db.close());
  const conn = plainConnection(db);
  seedProject(db);
  db.exec(`
    UPDATE runs SET state = 'awaiting_gate';
    UPDATE releases SET state = 'awaiting_gate';
    INSERT INTO baselines (commit_id, check_run_id, outcome, created_at) VALUES
      ('latest', NULL, 'failed', 2), ('first', NULL, 'failed', 1), ('second', NULL, 'failed', 1);
    INSERT INTO slices (id, title, position, state, queued_by_session_id, created_at, updated_at) VALUES
      ('past', 'Past', 3, 'completed', NULL, 1, 1),
      ('owner', 'Owner', 4, 'completed', NULL, 1, 1),
      ('lead', 'Lead', 5, 'active', 'lead', 1, 1),
      ('sibling', 'Sibling', 6, 'completed', 'lead', 1, 1),
      ('quota', 'Quota', 7, 'active', NULL, 1, 1),
      ('blocked', 'Blocked', 8, 'queued', NULL, 1, 1),
      ('indirect', 'Indirect', 9, 'queued', NULL, 1, 1);
    INSERT INTO slice_dependencies (slice_id, depends_on_id) VALUES ('blocked','s2'), ('indirect','blocked');
    UPDATE slices SET hold_code = 'quota', hold_message = 'Limit', hold_since = 1 WHERE id = 'quota';
    INSERT INTO pipeline_events (slice_id, kind, to_state, at, data_json) VALUES
      ('past','queued','queued',1,NULL), ('s1','queued','queued',1,NULL),
      ('blocked','queued','queued',1,NULL), ('indirect','queued','queued',1,NULL),
      ('past','complete','completed',1,NULL), ('s1','gate','active',1,'{"step":"review"}'),
      ('lead','queued','queued',1,'{"batch":8}'), ('sibling','queued','queued',1,'{"batch":8}'),
      ('s1','step','active',1,NULL), ('owner','queued','queued',1,NULL),
      ('owner','complete','completed',1,NULL), ('sibling','complete','completed',1,NULL),
      ('s1','hold','active',1,NULL), ('lead','hold','active',1,NULL),
      ('s1','carry_on','active',1,NULL), ('lead','carry_on','active',1,NULL),
      ('quota','queued','queued',1,NULL), ('quota','hold','active',1,NULL), ('s1','gate','active',1,NULL);
    UPDATE slices SET hold_code = 'waiting_owner', hold_message = 'Review', hold_since = 1 WHERE id = 's1';
  `);

  const through063 = PROJECT_MIGRATIONS.slice(0, 63);
  expect(migrate(conn, through063)).toBe(1);
  expect(migrate(conn, through063)).toBe(0);
  // Both origins have the same indistinguishable hold/carry_on history. Neither loses its finished sibling.
  expect(db.prepare(`SELECT group_concat(id, ',' ORDER BY id) AS members FROM slices
    WHERE batch_id IS NOT NULL GROUP BY batch_id ORDER BY members`).all()).toEqual([
    { members: 'lead,sibling' }, { members: 'owner,quota,s1' },
  ]);
  expect(db.prepare('SELECT 1 FROM domain_events').get()).toBeUndefined();

  for (const [table, id, leave, enter] of [
    ['slices', 'quota', 'hold_code = NULL, hold_message = NULL, hold_since = NULL', "hold_code = 'quota', hold_message = 'Limit', hold_since = 1"],
    ['runs', 'r1', "state = 'active'", "state = 'awaiting_gate'"],
    ['releases', 'rel1', "state = 'running'", "state = 'awaiting_gate'"],
  ] as const) {
    const read = db.prepare(`SELECT wait_generation FROM ${table} WHERE id = ?`);
    db.prepare(`UPDATE ${table} SET updated_at = 9, ${enter} WHERE id = ?`).run(id);
    expect(read.get(id)).toEqual({ wait_generation: 1 });
    db.prepare(`UPDATE ${table} SET ${leave} WHERE id = ?`).run(id);
    db.prepare(`UPDATE ${table} SET ${enter} WHERE id = ?`).run(id);
    expect(read.get(id)).toEqual({ wait_generation: 2 });
    expect(() => db.exec(`UPDATE ${table} SET wait_generation = -1`)).toThrow(/CHECK/);
  }

  expect(db.prepare('SELECT commit_id FROM baselines ORDER BY accepted_order').all().map(row => row.commit_id))
    .toEqual(['first', 'second', 'abc', 'latest']);
  const accept = db.prepare(`INSERT INTO baselines (commit_id, outcome, created_at) VALUES (?, ?, 1)
    ON CONFLICT(commit_id) DO UPDATE SET outcome = excluded.outcome, created_at = excluded.created_at`);
  accept.run('a', 'failed');
  accept.run('b', 'failed');
  accept.run('a', 'passed');
  const latest = 'SELECT commit_id, accepted_order FROM baselines WHERE accepted_order > 0 ORDER BY accepted_order DESC LIMIT 1';
  expect(db.prepare(latest).get()).toEqual({ commit_id: 'a', accepted_order: 7 });
  expect(() => db.exec('UPDATE baselines SET accepted_order = -1')).toThrow(/CHECK/);
  expect(() => db.exec("UPDATE slices SET batch_id = ''")).toThrow(/CHECK/);
  const land = db.prepare("UPDATE milestones SET landing_status = ?, landing_message = 'Result', landing_finished_at = ?");
  for (const status of ['succeeded', 'failed', 'interrupted']) land.run(status, 0);
  expect(() => land.run('unknown', 0)).toThrow(/CHECK/);
  expect(() => land.run('failed', -1)).toThrow(/CHECK/);
  expect(() => land.run('failed', null)).toThrow(/CHECK/);

  for (const [index, sql] of [
    ['baselines_accepted_order', latest],
    ['slices_batch', "SELECT id FROM slices WHERE batch_id = 'batch'"],
    ['slices_batch_origin', 'SELECT batch_id FROM slices WHERE queued_by_session_id IS NULL AND batch_id IS NOT NULL'],
  ] as const) {
    const plan = db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all().map(row => row.detail).join('\n');
    expect(plan).toMatch(new RegExp(`SEARCH \\w+ USING (COVERING )?INDEX ${index}\\b`));
    expect(plan).not.toMatch(/SCAN|TEMP B-TREE|AUTOMATIC/);
  }
  expect(db.prepare('PRAGMA integrity_check').all()).toEqual([{ integrity_check: 'ok' }]);
  expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
});
