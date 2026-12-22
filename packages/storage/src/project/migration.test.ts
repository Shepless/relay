import { DatabaseSync } from 'node:sqlite';
import { expect, test } from 'vitest';
import { plainConnection } from '../global/fixture';
import { migrate, PROJECT_MIGRATIONS } from '../index';
import { migratedProjectDb, seedProject } from './fixture';

test('026 carries a 025 project over: slices in flight start with no repairs spent in either lane, and the lane is checked', () => {
  const db = migratedProjectDb(PROJECT_MIGRATIONS.slice(0, 25));
  seedProject(db);
  expect(migrate(plainConnection(db), PROJECT_MIGRATIONS)).toBe(PROJECT_MIGRATIONS.length - 25);
  expect(db.prepare('PRAGMA integrity_check').all()).toEqual([{ integrity_check: 'ok' }]);
  expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
  expect(db.prepare("SELECT check_repairs, review_repairs, repair_lane FROM pipeline_runtime WHERE slice_id = 's1'").get())
    .toEqual({ check_repairs: 0, review_repairs: 0, repair_lane: null });
  expect(() => db.exec("UPDATE pipeline_runtime SET check_repairs = -1 WHERE slice_id = 's1'")).toThrow(/CHECK/);
  expect(() => db.exec("UPDATE pipeline_runtime SET repair_lane = 'build' WHERE slice_id = 's1'")).toThrow(/CHECK/);
  db.exec("UPDATE pipeline_runtime SET review_repairs = 2, repair_lane = 'review' WHERE slice_id = 's1'");
  db.close();
});

test('027 carries a 026 project over: releases and their slice and run links survive the rebuild, and a train release needs no milestone', () => {
  const db = migratedProjectDb(PROJECT_MIGRATIONS.slice(0, 26));
  seedProject(db);
  db.exec("UPDATE runs SET release_id = 'rel1'; UPDATE project_settings SET merge_pull_requests = 1, release_by_itself = 1");
  expect(migrate(plainConnection(db), PROJECT_MIGRATIONS)).toBe(PROJECT_MIGRATIONS.length - 26);
  expect(db.prepare('PRAGMA integrity_check').all()).toEqual([{ integrity_check: 'ok' }]);
  expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
  expect(db.prepare('PRAGMA foreign_keys').get()).toEqual({ foreign_keys: 1 });
  expect(db.prepare("SELECT id, milestone_id FROM releases").all()).toEqual([{ id: 'rel1', milestone_id: 'm1' }]);
  expect(db.prepare("SELECT release_id FROM slices WHERE id = 's1'").get()).toEqual({ release_id: 'rel1' });
  expect(db.prepare("SELECT release_id FROM runs WHERE id = 'r1'").get()).toEqual({ release_id: 'rel1' });
  expect(db.prepare('SELECT delivery_mode, release_policy, pr_merge_mode, target_branch FROM project_settings').get())
    .toEqual({ delivery_mode: 'pull_request', release_policy: 'auto_on_milestone', pr_merge_mode: 'manual', target_branch: null });
  db.exec("INSERT INTO releases (id, milestone_id, idempotency_key, title, target, state, created_at, updated_at) VALUES ('train', NULL, 'train-1', 'Train', 'git-tag', 'pending', 2, 2)");
  const plan = (sql: string) => (db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all() as { detail: string }[]).map((row) => row.detail).join('\n');
  expect(plan("SELECT id FROM slices INDEXED BY slices_unreleased_completed WHERE state = 'completed' AND release_id IS NULL ORDER BY milestone_id, position, id")).toMatch(/USING (COVERING )?INDEX slices_unreleased_completed/);
  expect(plan("SELECT id, pr_number, delivery_branch FROM slices INDEXED BY slices_open_pr WHERE pr_state = 'open'")).toMatch(/USING INDEX slices_open_pr/);
  db.close();
});

test('029 carries a 028 project over: the check becomes the one root check, its column goes, and check runs gain a folder defaulting to the root', () => {
  const db = migratedProjectDb(PROJECT_MIGRATIONS.slice(0, 28));
  seedProject(db);
  db.exec("UPDATE project_settings SET check_command = '  npm run check  '");
  expect(migrate(plainConnection(db), PROJECT_MIGRATIONS)).toBe(PROJECT_MIGRATIONS.length - 28);
  expect(db.prepare('PRAGMA integrity_check').all()).toEqual([{ integrity_check: 'ok' }]);
  expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
  expect(db.prepare('SELECT position, cwd, command FROM project_checks').all()).toEqual([{ position: 0, cwd: '.', command: 'npm run check' }]);
  expect(db.prepare("SELECT 1 FROM pragma_table_info('project_settings') WHERE name = 'check_command'").all()).toEqual([]);
  expect(db.prepare('SELECT cwd FROM check_runs').all()).toEqual([{ cwd: '.' }]);
  db.exec("INSERT INTO check_runs (slice_id, command, outcome, cwd, created_at) VALUES ('s1', 'npm test', 'passed', 'game', 2)");
  expect(() => db.exec("INSERT INTO check_runs (slice_id, command, outcome, cwd, created_at) VALUES ('s1', 'npm test', 'passed', '../x', 2)")).toThrow(/CHECK/);
  db.close();
});

test.each([[null], ['   ']])('029 backfills no check from a project whose check was %j', (command) => {
  const db = migratedProjectDb(PROJECT_MIGRATIONS.slice(0, 28));
  db.prepare('UPDATE project_settings SET check_command = ?').run(command);
  migrate(plainConnection(db), PROJECT_MIGRATIONS);
  expect(db.prepare('SELECT count(*) AS n FROM project_checks').get()).toEqual({ n: 0 });
  db.close();
});

test('030 carries a 029 project over: attachments keep their ids and notes, and a qa jpg is now allowed', () => {
  const db = migratedProjectDb(PROJECT_MIGRATIONS.slice(0, 29));
  seedProject(db);
  db.exec("INSERT INTO record_attachments (id, slice_id, path, note, created_at) VALUES (7, 's1', 'qa/home.png', 'Before', 3)");
  expect(migrate(plainConnection(db), PROJECT_MIGRATIONS)).toBe(PROJECT_MIGRATIONS.length - 29);
  expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
  expect(db.prepare('SELECT id, slice_id, path, note FROM record_attachments').all()).toEqual([{ id: 7, slice_id: 's1', path: 'qa/home.png', note: 'Before' }]);
  db.exec("INSERT INTO record_attachments (slice_id, path, created_at) VALUES ('s1', 'qa/annotate-1.jpg', 4)");
  expect(() => db.exec("INSERT INTO record_attachments (slice_id, path, created_at) VALUES ('s1', 'qa/x.gif', 4)")).toThrow(/CHECK/);
  expect(db.prepare("SELECT name FROM sqlite_master WHERE tbl_name = 'record_attachments' AND type = 'index' AND name NOT LIKE 'sqlite_%' ORDER BY name").all())
    .toEqual([{ name: 'record_attachments_milestone' }, { name: 'record_attachments_path' }, { name: 'record_attachments_slice' }]);
  db.close();
});

test('a foreign-key-disabling migration that leaves a dangling reference rolls back entirely and turns foreign keys back on', () => {
  const db = new DatabaseSync(':memory:');
  db.exec('PRAGMA foreign_keys = ON');
  const conn = plainConnection(db);
  const parent = { version: 1, name: 'parent', sql: 'CREATE TABLE parent (id TEXT PRIMARY KEY) STRICT' };
  migrate(conn, [parent]);
  const dangling = {
    version: 2,
    name: 'dangling',
    disableForeignKeys: true,
    sql: "CREATE TABLE child (parent_id TEXT NOT NULL REFERENCES parent(id) ON DELETE CASCADE) STRICT; INSERT INTO child VALUES ('missing')",
  };
  expect(() => migrate(conn, [parent, dangling])).toThrow(/002_dangling left 1 foreign key violations/);
  expect(db.prepare("SELECT name FROM sqlite_master WHERE name = 'child'").all()).toEqual([]);
  expect(db.prepare('SELECT version FROM schema_migrations').all()).toEqual([{ version: 1 }]);
  expect(db.prepare('PRAGMA foreign_keys').get()).toEqual({ foreign_keys: 1 });
  db.close();
});

test('033 makes architecture opt-in: defaults to 0 without snapshots, backfills 1 when snapshots exist, and checks 0/1', () => {
  const empty = migratedProjectDb(PROJECT_MIGRATIONS.slice(0, 32));
  expect(migrate(plainConnection(empty), PROJECT_MIGRATIONS)).toBe(PROJECT_MIGRATIONS.length - 32);
  expect(empty.prepare('PRAGMA integrity_check').all()).toEqual([{ integrity_check: 'ok' }]);
  expect(empty.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
  expect(empty.prepare('SELECT architecture_enabled AS enabled FROM project_settings WHERE id = 1').get()).toEqual({ enabled: 0 });
  expect(() => empty.exec('UPDATE project_settings SET architecture_enabled = 2 WHERE id = 1')).toThrow(/CHECK/);
  empty.close();

  const existing = migratedProjectDb(PROJECT_MIGRATIONS.slice(0, 32));
  existing.prepare(`INSERT INTO architecture_snapshots
    (id, commit_sha, window_days, file_count, health_pct, watch_pct, trouble_pct, trouble_count, watch_count, cycle_count, outdated_doc_count, snapshot_json, scanned_at)
    VALUES ('snap-1', 'abc1234', 30, 1, 100, 0, 0, 0, 0, 0, 0, '{}', 1)`).run();
  expect(migrate(plainConnection(existing), PROJECT_MIGRATIONS)).toBe(PROJECT_MIGRATIONS.length - 32);
  expect(existing.prepare('PRAGMA integrity_check').all()).toEqual([{ integrity_check: 'ok' }]);
  expect(existing.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
  expect(existing.prepare('SELECT architecture_enabled AS enabled FROM project_settings WHERE id = 1').get()).toEqual({ enabled: 1 });
  existing.close();
});

test('034 adds finding_count (backfilled from snapshot_json) and indexes architecture_snapshots by (window_days, scanned_at DESC, id DESC)', () => {
  const db = migratedProjectDb(PROJECT_MIGRATIONS.slice(0, 33));
  const insert = db.prepare(`INSERT INTO architecture_snapshots
    (id, commit_sha, window_days, file_count, health_pct, watch_pct, trouble_pct, trouble_count, watch_count, cycle_count, outdated_doc_count, snapshot_json, scanned_at)
    VALUES (?, 'abc1234', ?, 10, 90, 5, 5, 1, 1, 0, 0, ?, ?)`);
  insert.run('s-with-findings', 30, JSON.stringify({ findings: [{ key: 'a' }, { key: 'b' }, { key: 'c' }] }), 100);
  insert.run('s-empty', 7, '{}', 200);
  expect(migrate(plainConnection(db), PROJECT_MIGRATIONS)).toBe(PROJECT_MIGRATIONS.length - 33);
  expect(db.prepare('PRAGMA integrity_check').all()).toEqual([{ integrity_check: 'ok' }]);
  expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
  expect(db.prepare('SELECT id, finding_count AS findingCount FROM architecture_snapshots ORDER BY id').all()).toEqual([
    { id: 's-empty', findingCount: 0 },
    { id: 's-with-findings', findingCount: 3 },
  ]);
  expect(() => db.exec("UPDATE architecture_snapshots SET finding_count = -1 WHERE id = 's-empty'")).toThrow(/CHECK/);
  const plan = (sql: string) => (db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all() as { detail: string }[]).map((row) => row.detail).join('\n');
  expect(plan('SELECT scanned_at, finding_count FROM architecture_snapshots WHERE window_days = 30 ORDER BY scanned_at DESC, id DESC LIMIT 12'))
    .toContain('SEARCH architecture_snapshots USING INDEX architecture_snapshots_window_scanned');
  db.close();
});

test('035 turns the daily architecture refresh on by default, unstarted, checks 0/1 and migrates once', () => {
  const db = migratedProjectDb(PROJECT_MIGRATIONS.slice(0, 34));
  expect(migrate(plainConnection(db), PROJECT_MIGRATIONS)).toBe(PROJECT_MIGRATIONS.length - 34);
  expect(migrate(plainConnection(db), PROJECT_MIGRATIONS)).toBe(0);
  expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
  expect(db.prepare('SELECT architecture_auto_refresh AS enabled, architecture_last_auto_refresh_at AS lastAt FROM project_settings WHERE id = 1').get())
    .toEqual({ enabled: 1, lastAt: null });
  expect(() => db.exec('UPDATE project_settings SET architecture_auto_refresh = 2 WHERE id = 1')).toThrow(/CHECK/);
  db.close();
});
