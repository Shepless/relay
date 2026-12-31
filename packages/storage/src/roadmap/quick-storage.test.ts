import type { DatabaseSync } from 'node:sqlite';
import { expect, test } from 'vitest';
import { migrate } from '../migrations/runner';
import { PROJECT_MIGRATIONS } from '../migrations/project';
import { migratedProjectDb } from '../project/fixture';
import { RevisionConflict, RoadmapStore } from './store';
import { type Announced, plainConnection } from './fixture';

const BEFORE = PROJECT_MIGRATIONS.slice(0, 39);
const rows = (db: DatabaseSync, sql: string): unknown[] => db.prepare(sql).all();
const indexes = (db: DatabaseSync): string[] =>
  (rows(db, "SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'slices' AND sql IS NOT NULL ORDER BY name") as { name: string }[]).map((row) => row.name);
const INDEXES = ['owned_live_slices', 'slices_active', 'slices_done_recent', 'slices_held', 'slices_milestone', 'slices_open_pr', 'slices_queued_by', 'slices_queued_order', 'slices_release', 'slices_unreleased_completed'];
/** `later`: the indexes migrations after 040 add to `slices`. */
const healthy = (db: DatabaseSync, later = ['slices_active_quick', 'slices_archived', 'slices_batch', 'slices_batch_origin', 'slices_completed_recent', 'slices_hold_recent', 'slices_unpinned_apart', 'slices_unpinned_landed', 'slices_unpinned_recent']): void => {
  expect(rows(db, 'PRAGMA foreign_key_check')).toEqual([]);
  expect(rows(db, 'PRAGMA integrity_check')).toEqual([{ integrity_check: 'ok' }]);
  expect(rows(db, 'PRAGMA foreign_keys')).toEqual([{ foreign_keys: 1 }]);
  expect(indexes(db)).toEqual([...INDEXES, 'slices_standalone', ...later].sort());
  expect(rows(db, 'SELECT "notnull" AS required FROM pragma_table_info(\'slices\') WHERE name = \'milestone_id\'')).toEqual([{ required: 0 }]);
};

test('a populated 039 project keeps every slice, column, index and linked row', () => {
  const db = migratedProjectDb(BEFORE);
  db.exec(`
    INSERT INTO milestones (id, title, position, created_at, updated_at) VALUES ('m', 'M', 1, 1, 1);
    INSERT INTO slices (id, milestone_id, title, position, state, hold_code, hold_message, hold_since, cost_usd, pr_number, pr_state, spec_markdown, workflow_slug, created_at, updated_at)
      VALUES ('a', 'm', 'A', 1, 'active', 'stopped', 'Stopped', 3, 1.5, 7, 'open', 'Plan', 'feature', 1, 2), ('b', 'm', 'B', 2, 'planned', NULL, NULL, NULL, 0, NULL, NULL, '', NULL, 1, 1);
    INSERT INTO slice_dependencies (slice_id, depends_on_id) VALUES ('b', 'a');
    INSERT INTO slice_checklist (slice_id, position, text) VALUES ('a', 1, 'Do');
    INSERT INTO acceptance_checks (slice_id, check_key, position, text) VALUES ('a', 'k', 1, 'Works');
    INSERT INTO record_attachments (slice_id, path, created_at) VALUES ('a', 'reports/a.md', 1);
    INSERT INTO runs (id, slice_id, objective, pipeline_json, state, created_at, updated_at) VALUES ('r', 'a', 'o', '{}', 'running', 1, 1);
  `);
  const tables = ['slices', 'slice_dependencies', 'slice_checklist', 'acceptance_checks', 'record_attachments', 'runs'];
  const dump = (): unknown[] => tables.map((table) => rows(db, `SELECT * FROM ${table} ORDER BY 1`));
  const before = dump();
  expect(indexes(db)).toEqual(INDEXES);

  migrate(plainConnection(db), PROJECT_MIGRATIONS.slice(0, 40));

  expect(dump()).toEqual(before);
  healthy(db, []);
  // the rebuilt table is still what the other tables reference
  expect(() => db.exec("DELETE FROM slices WHERE id = 'a'")).toThrow('FOREIGN KEY');
  db.close();
});

test('a fresh database has the nullable parent, and standalone tasks have an index that lists them newest first', () => {
  const db = migratedProjectDb();
  healthy(db);
  const plan = rows(db, 'EXPLAIN QUERY PLAN SELECT id FROM slices INDEXED BY slices_standalone WHERE milestone_id IS NULL ORDER BY updated_at DESC, id DESC') as { detail: string }[];
  expect(plan.map((row) => row.detail)).toEqual([expect.stringContaining('USING INDEX slices_standalone')]);
  db.close();
});

function quickStore() {
  const db = migratedProjectDb();
  const announced: Announced[] = [];
  const store = new RoadmapStore(plainConnection(db, announced), () => 7);
  store.addMilestone({ id: 'm', title: 'M', position: 1 });
  store.addSlice({ id: 's', milestoneId: 'm', title: 'S', position: 1 });
  store.createQuickTask({ id: 'q', title: 'Fix the button', intent: '## Not a plan', lanes: ['web/'] });
  announced.length = 0;
  const slice = (id: string): unknown => db.prepare('SELECT milestone_id AS milestone, position, state, revision, slice_kind AS kind, workflow_slug AS workflow, spec_markdown AS spec FROM slices WHERE id = ?').get(id);
  return { db, store, announced, slice };
}

test('a standalone task is created, edited and removed without ever naming a milestone', () => {
  const { db, store, announced, slice } = quickStore();
  expect(slice('q')).toEqual({ milestone: null, position: 0, state: 'planned', revision: 1, kind: 'bugfix', workflow: 'quick', spec: '## Not a plan' });
  expect(rows(db, "SELECT id FROM acceptance_checks WHERE slice_id = 'q'")).toEqual([]);
  expect(store.updateSlice('q', 1, { title: 'Fix it' })).toBe(2);
  expect(store.attachRecord('slices', 'q', 2, 'reports/a.md')).toBe(3);
  store.removeSlice('q', 3);
  expect(announced.filter(([table]) => table === 'milestones')).toEqual([]);
});

test('standalone tasks stay out of dependency graphs and cannot be moved or assigned a milestone by an edit', () => {
  const { db, store, slice } = quickStore();
  const refused = /standalone quick task/;
  expect(() => store.addDependency('q', 1, 's')).toThrow(refused);
  expect(() => store.addDependency('s', 1, 'q')).toThrow(refused);
  const planned = { title: 'T', plan: '', kind: null, workflow: null };
  expect(() => store.addPlannedSlices('m', [{ ...planned, id: 'n', deps: ['q'] }])).toThrow(refused);
  expect(() => store.replan({ ...planned, id: 'q', deps: ['s'] }, () => null, 1)).toThrow(refused);
  expect(() => store.updateSlice('q', 1, { milestoneId: 'm' })).toThrow(refused);
  expect(() => store.moveSlice('q', 'm', undefined, () => 'm')).toThrow(refused);
  expect(slice('q')).toMatchObject({ milestone: null, revision: 1 });
  expect(rows(db, 'SELECT * FROM slice_dependencies')).toEqual([]);
  expect(rows(db, 'SELECT id FROM slices ORDER BY id')).toEqual([{ id: 'q' }, { id: 's' }]);
});

test('promotion creates the milestone and moves the task in one step, or does neither', () => {
  const { db, store, announced, slice } = quickStore();
  const milestone = { id: 'p', title: 'Promoted', position: 2 };
  const untouched = (): void => {
    expect(rows(db, "SELECT id FROM milestones WHERE id = 'p'")).toEqual([]);
    expect(slice('q')).toMatchObject({ milestone: null });
  };
  expect(() => store.promoteQuickTask('q', 9, milestone)).toThrow(RevisionConflict);
  expect(() => store.promoteQuickTask('s', 1, milestone)).toThrow('already in a milestone');
  db.exec("UPDATE slices SET state = 'active' WHERE id = 'q'");
  expect(() => store.promoteQuickTask('q', 1, milestone)).toThrow('only while planned');
  db.exec("UPDATE slices SET state = 'planned' WHERE id = 'q'");
  // a milestone that cannot be written leaves the task where it was
  expect(() => store.promoteQuickTask('q', 1, { ...milestone, title: '' })).toThrow('CHECK');
  untouched();
  expect(announced).toEqual([]);

  expect(store.promoteQuickTask('q', 1, milestone)).toBe(2);
  expect(slice('q')).toMatchObject({ milestone: 'p', position: 1, workflow: null, spec: '## Not a plan' });
  expect(announced).toEqual([['slices', 'q'], ['milestones', 'p']]);
  healthy(db);
});
