import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { LIFECYCLE_STATES } from '@relay-v3/contract';
import { afterEach, expect, test } from 'vitest';
import { migrate, openProjectDatabase, PROJECT_MIGRATIONS } from '../index';
import { count, migratedProjectDb, seedProject } from './fixture';

const TABLES = [
  ...['milestones', 'slices', 'slice_dependencies', 'slice_checklist', 'acceptance_checks'],
  ...['runs', 'step_dispatches', 'pipeline_runtime', 'pipeline_events'],
  ...['sessions', 'turns', 'items', 'item_blobs', 'agent_mail'],
  ...['worktrees', 'check_runs', 'file_changes', 'releases'],
  ...['knowledge_deliveries', 'investigations', 'decisions', 'proposals', 'baselines', 'standing_consents', 'active_processes', 'project_settings'],
];

let dir = '';
afterEach(() => rmSync(dir, { recursive: true, force: true }));

test('project.db migrates once, idempotently, into 26 strict tables that pass the integrity and foreign-key checks', () => {
  dir = mkdtempSync(join(tmpdir(), 'relay-project-'));
  const path = join(dir, 'project.db');

  openProjectDatabase(path).db.close();
  const conn = openProjectDatabase(path); // reopening applies nothing and keeps the one settings row
  expect(migrate(conn, PROJECT_MIGRATIONS)).toBe(0);

  const { db } = conn;
  seedProject(db);
  expect(db.prepare('SELECT version, name FROM schema_migrations').all()).toEqual([{ version: 1, name: 'initial' }]);
  expect(db.prepare('PRAGMA integrity_check').all()).toEqual([{ integrity_check: 'ok' }]);
  expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
  const tables = db.prepare("SELECT name, strict FROM pragma_table_list WHERE schema = 'main' AND name NOT LIKE 'sqlite_%' ORDER BY name").all();
  expect(tables).toEqual([...TABLES, 'schema_migrations'].sort().map((name) => ({ name, strict: 1 })));
  expect(db.prepare('SELECT id, worker_retention_days FROM project_settings').all()).toEqual([{ id: 1, worker_retention_days: 14 }]);
  expect(() => db.prepare('INSERT INTO project_settings (id) VALUES (2)').run()).toThrow(/CHECK/);

  // The frozen state CHECK names exactly the contract's states: a state the contract adds needs a numbered migration.
  const slicesSql = (db.prepare("SELECT sql FROM sqlite_schema WHERE name = 'slices'").get() as { sql: string }).sql;
  const checked = (/CHECK \(state IN \(([^)]*)\)\)/.exec(slicesSql)?.[1] ?? '').split(', ').map((state) => state.slice(1, -1));
  expect(checked).toEqual([...LIFECYCLE_STATES]);

  // A path is unique among live worktrees only: a removed one's path may be taken again.
  const addWorktree = "INSERT INTO worktrees (id, kind, path, base_commit, state, created_at) VALUES ('w2', 'build', '/wt/1', 'abc', 'ready', 2)";
  expect(() => db.exec(addWorktree)).toThrow(/UNIQUE/);
  db.exec("UPDATE worktrees SET removed_at = 2 WHERE id = 'w1'");
  db.exec(addWorktree);
  db.close();
});

test('foreign keys reject orphans, and deletes cascade, restrict or set null as each link declares', () => {
  const db = migratedProjectDb();
  seedProject(db);
  const rejects = (sql: string): void => expect(() => db.exec(sql), sql).toThrow(/FOREIGN KEY/);

  // An orphan is refused in every area.
  rejects("INSERT INTO slices (id, milestone_id, title, position, created_at, updated_at) VALUES ('x', 'missing', 'X', 9, 1, 1)");
  rejects("INSERT INTO step_dispatches (id, run_id, step_name, step_type, state, created_at, updated_at) VALUES ('x', 'missing', 'b', 'agent', 'new', 1, 1)");
  rejects("INSERT INTO turns (session_id, ordinal, source, state, created_at) VALUES ('missing', 1, 'agent', 'new', 1)");
  rejects("INSERT INTO file_changes (turn_id, path, at) VALUES (999, 'a.ts', 1)");
  rejects("INSERT INTO decisions (id, milestone_id, n, sentence, reason, created_at) VALUES ('x', 'missing', 1, 'S', 'R', 1)");

  // RESTRICT: a slice that has run, and a milestone with slices or a release, cannot be deleted.
  rejects("DELETE FROM slices WHERE id = 's1'");
  rejects("DELETE FROM milestones WHERE id = 'm1'");

  // SET NULL: removing a dispatch keeps the turns, sessions, events and processes it linked, unlinked.
  db.exec("DELETE FROM step_dispatches WHERE id = 'd1'");
  expect(count(db, 'turns', 'id = 1 AND dispatch_id IS NULL')).toBe(1);
  expect(count(db, 'sessions', "id = 'w' AND dispatch_id IS NULL")).toBe(1);
  expect(count(db, 'pipeline_runtime', "slice_id = 's1' AND replan_dispatch_id IS NULL")).toBe(1);
  expect(count(db, 'active_processes', 'pid = 4242 AND dispatch_id IS NULL')).toBe(1);
  db.exec("DELETE FROM investigations WHERE id = 'i1'");
  expect(count(db, 'decisions', "id = 'dc1' AND investigation_id IS NULL")).toBe(1);
  db.exec('DELETE FROM check_runs WHERE id = 1');
  expect(count(db, 'baselines', 'check_run_id IS NULL')).toBe(1);

  // CASCADE: a session takes its turns, their items, blobs, file changes and deliveries; mail it sent stays, unsigned.
  db.exec("DELETE FROM sessions WHERE id = 'w'");
  expect([count(db, 'turns'), count(db, 'items'), count(db, 'item_blobs'), count(db, 'file_changes'), count(db, 'knowledge_deliveries')]).toEqual([0, 0, 0, 0, 0]);
  expect(count(db, 'agent_mail', 'sender_session_id IS NULL')).toBe(1);
  expect(count(db, 'proposals', 'session_id IS NULL')).toBe(1);

  // Once its run is gone a slice may go, taking its plan detail, events and runtime; its dependents lose the edge.
  db.exec("DELETE FROM runs WHERE id = 'r1'");
  expect(count(db, 'worktrees', 'run_id IS NULL')).toBe(1);
  db.exec("DELETE FROM slices WHERE id IN ('s1', 's2')");
  const owned = ['slice_dependencies', 'slice_checklist', 'acceptance_checks', 'pipeline_events', 'pipeline_runtime'];
  expect(owned.map((table) => count(db, table))).toEqual([0, 0, 0, 0, 0]);
  rejects("DELETE FROM milestones WHERE id = 'm1'"); // its release still holds it
  db.exec("DELETE FROM releases WHERE id = 'rel1'");
  db.exec("DELETE FROM milestones WHERE id = 'm1'");
  expect(count(db, 'investigations') + count(db, 'decisions')).toBe(0);
  expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
});

/** Each hot lookup and the index its plan must use. */
const HOT_LOOKUPS: readonly (readonly [sql: string, index: string])[] = [
  ["SELECT id FROM slices WHERE state IN ('queued', 'active', 'awaiting_gate') ORDER BY state, updated_at", 'slices_active'],
  ['SELECT id FROM slices WHERE milestone_id = ? ORDER BY position', 'slices_milestone'],
  ['SELECT slice_id FROM pipeline_runtime WHERE merge_queue_seq IS NOT NULL ORDER BY merge_queue_seq LIMIT 1', 'pipeline_runtime_merge_queue'],
  ['SELECT slice_id FROM pipeline_runtime WHERE next_retry_at IS NOT NULL AND next_retry_at <= ?', 'pipeline_runtime_retry_due'],
  ['SELECT id FROM step_dispatches WHERE run_id = ? AND ended_at IS NULL ORDER BY updated_at', 'step_dispatches_active'],
  ['SELECT id FROM turns WHERE session_id = ? ORDER BY ordinal', 'sqlite_autoindex_turns_1'],
  ['SELECT id FROM turns WHERE dispatch_id = ? ORDER BY ordinal', 'turns_dispatch'],
  ['SELECT id FROM items WHERE session_id = ? AND ordinal > ? ORDER BY ordinal', 'sqlite_autoindex_items_1'],
  ['SELECT i.id FROM turns AS t JOIN items AS i ON i.turn_id = t.id WHERE t.dispatch_id = ?', 'items_turn'],
  ['SELECT 1 FROM item_blobs WHERE hash = ? LIMIT 1', 'item_blobs_hash'],
  ['SELECT id FROM agent_mail WHERE recipient_session_id = ? AND read_at IS NULL ORDER BY id', 'agent_mail_unread'],
  ["SELECT id, path FROM worktrees WHERE kind = 'look' AND state = ? AND removed_at IS NULL", 'worktrees_live'],
  ['SELECT id FROM worktrees WHERE path = ? AND removed_at IS NULL', 'worktrees_live_path'],
  ['SELECT 1 FROM check_runs WHERE output_hash = ? LIMIT 1', 'check_runs_output_hash'],
  ['SELECT pid FROM active_processes WHERE dispatch_id = ?', 'active_processes_dispatch'],
  ['SELECT id FROM releases WHERE idempotency_key = ?', 'sqlite_autoindex_releases_2'],
  ['SELECT id FROM sessions WHERE is_primary_lead = 1', 'sessions_primary_lead'],
];

test('hot lookups use their index with no table scan, every foreign key is indexed, and no table has a project column', () => {
  const db = migratedProjectDb();
  for (const [sql, index] of HOT_LOOKUPS) {
    const plan = (db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all() as { detail: string }[]).map((row) => row.detail).join('\n');
    expect(plan, sql).not.toMatch(/\bSCAN (?!CONSTANT)|AUTOMATIC/);
    expect(plan, sql).toMatch(new RegExp(`INDEX ${index}\\b`));
  }

  const columns = db
    .prepare("SELECT t.name AS tbl, c.name AS col FROM pragma_table_list AS t, pragma_table_info(t.name) AS c WHERE t.schema = 'main'")
    .all() as { tbl: string; col: string }[];
  expect(columns.filter(({ col }) => col === 'project')).toEqual([]);

  // Every foreign key leads an index (or the primary key), so a parent's delete never scans the child.
  const unindexed = db
    .prepare(
      `SELECT t.name AS tbl, fk."from" AS col FROM pragma_table_list AS t, pragma_foreign_key_list(t.name) AS fk
       WHERE t.schema = 'main' AND NOT EXISTS (
         SELECT 1 FROM pragma_index_list(t.name) AS il, pragma_index_info(il.name) AS ii
         WHERE il.partial = 0 AND ii.seqno = 0 AND ii.name = fk."from")
       AND NOT EXISTS (SELECT 1 FROM pragma_table_info(t.name) AS c WHERE c.name = fk."from" AND c.pk = 1)`,
    )
    .all();
  expect(unindexed).toEqual([]);
  db.close();
});
