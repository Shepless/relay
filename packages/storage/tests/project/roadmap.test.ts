import { withinBudget } from '@relay-v3/storage/testing';
import type { DatabaseSync } from 'node:sqlite';
import { describe, expect, test } from 'vitest';
import { readEffectiveAttachments, RevisionConflict, RoadmapStore } from '../../src/index';
import { PROJECT_MIGRATIONS } from '../../src/migrations/project';
import { migrate } from '../../src/migrations/runner';
import { count, migratedProjectDb } from '../../src/project/fixture';
import { type Announced, plainConnection, roadmapDb } from '../../src/roadmap/fixture';

describe('Roadmap store', () => {
  test('row-level CRUD on the five roadmap tables writes only its own rows and announces each one on commit', async () => {
    const db = roadmapDb();
    const announced: Announced[] = [];
    const clock = () => 7;

    // No statement may scan a table (a dependency edit walks only the ids it names). 16 edits: BEGIN and COMMIT round each, one statement per row it writes (a part
    // edit also advances its slice), one read of the milestone a moving slice leaves, a removed slice's read and its
    // dependents' revision bump, and a removed milestone's five: its releases, its slices, their outside dependents, the records its
    // delete cascades to, and the delete of its slices. Adding, moving and removing a slice each bump its milestones once, and adding a dependency
    // reads that neither end is a standalone task.
    await withinBudget(db, { maxQueries: 65, allowScans: { json_each: 'the ids of one dependency edit' } }, (counted) => {
      const store = new RoadmapStore(plainConnection(counted, announced), clock);
      store.addMilestone({ id: 'm11', code: 'M11', title: 'Export', position: 11, goal: 'Write records' });
      expect(store.updateMilestone('m11', 1, { title: 'Exports' })).toBe(2);
      store.addSlice({ id: 'x1', milestoneId: 'm11', title: 'One', position: 1, lanes: ['a/'] });
      let revision = store.addDependency('x1', 1, 's001');
      const task = store.addChecklistItem('x1', revision, { text: 'Do it', position: 1 });
      revision = store.updateChecklistItem('x1', task.revision, task.id, { done: true });
      const check = store.addAcceptanceCheck('x1', revision, { key: 'k', text: 'Proved', position: 1 });
      revision = store.updateAcceptanceCheck('x1', check.revision, check.id, { met: true, proof: 'manual' });
      revision = store.updateSlice('x1', revision, { specMarkdown: 'Plan' });
      expect(revision).toBe(7);
      revision = store.updateSlice('x1', revision, { milestoneId: 'm01', position: 2 });
      revision = store.removeChecklistItem('x1', revision, task.id);
      revision = store.removeAcceptanceCheck('x1', revision, check.id);
      revision = store.removeDependency('x1', revision, 's001');
      store.removeSlice('x1', revision);
      store.removeMilestone('m11', 4); // renamed, then joined and left by x1
    });

    expect(announced).toEqual([
      ['milestones', 'm11'],
      ['milestones', 'm11'],
      ['slices', 'x1'], ['milestones', 'm11'],
      ['slices', 'x1'], // a dependency is part of its slice
      ['slice_checklist', 301], ['slices', 'x1'],
      ['slice_checklist', 301], ['slices', 'x1'],
      ['acceptance_checks', 301], ['slices', 'x1'],
      ['acceptance_checks', 301], ['slices', 'x1'],
      ['slices', 'x1'], // a plan edit leaves the milestone's index alone
      ['slices', 'x1'], ['milestones', 'm01'], ['milestones', 'm11'], // a move re-announces both indexes
      ['slice_checklist', 301], ['slices', 'x1'],
      ['acceptance_checks', 301], ['slices', 'x1'],
      ['slices', 'x1'],
      ['slices', 'x1'], ['milestones', 'm01'],
      ['milestones', 'm11'],
    ]);
    expect([count(db, 'slices'), count(db, 'milestones'), count(db, 'slice_checklist'), count(db, 'acceptance_checks')]).toEqual([300, 10, 300, 300]);
    expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
  });

  test('a stale-revision edit throws a typed conflict and leaves the newer change, and every part of it, unwritten', () => {
    const db = roadmapDb();
    const store = new RoadmapStore(plainConnection(db));
    const conflict = (edit: () => unknown): RevisionConflict => {
      try {
        edit();
      } catch (error) {
        if (error instanceof RevisionConflict) return error;
        throw error;
      }
      throw new Error('the edit was not refused');
    };

    // Two editors read s001 at revision 1; the first one's edit lands.
    expect(store.updateSlice('s001', 1, { title: 'First' })).toBe(2);

    const stale = conflict(() => store.updateSlice('s001', 1, { title: 'Second' }));
    expect([stale.table, stale.id, stale.expected, stale.actual]).toEqual(['slices', 's001', 1, 2]);
    // A part edit against the stale revision is refused whole: no task is added.
    expect(conflict(() => store.addChecklistItem('s001', 1, { text: 'Late', position: 2 })).actual).toBe(2);
    expect(conflict(() => store.removeSlice('s001', 1)).actual).toBe(2);
    expect(db.prepare("SELECT title, revision FROM slices WHERE id = 's001'").get()).toEqual({ title: 'First', revision: 2 });
    expect(count(db, 'slice_checklist', "slice_id = 's001'")).toBe(1);

    // An edit of a row that is gone names no revision.
    store.removeSlice('s002', 1);
    expect(conflict(() => store.updateSlice('s002', 1, { title: 'Back' })).actual).toBeNull();
  });

  test('only a planned slice is removed, and each slice that loses a dependency to a removal advances its revision', () => {
    const db = roadmapDb();
    const store = new RoadmapStore(plainConnection(db));
    const revisionOf = (id: string) => (db.prepare('SELECT revision FROM slices WHERE id = ?').get(id) as { revision: number }).revision;

    db.exec("UPDATE slices SET state = 'queued' WHERE id = 's001'");
    expect(() => store.removeSlice('s001', 1)).toThrow('is queued: only a planned slice can be removed');
    expect(count(db, 'slices', "id = 's001'")).toBe(1);

    store.addDependency('s003', 1, 's002'); // s002 is in m02, s003 in m03
    store.removeSlice('s002', 1);
    expect(revisionOf('s003')).toBe(3);

    store.addDependency('s005', 1, 's004'); // another milestone's slice, removed with its milestone m04
    store.removeMilestone('m04', 1);
    expect(revisionOf('s005')).toBe(3);
  });

  test('a slice joining or leaving a milestone advances its revision, so a removal at the earlier one is refused whole', () => {
    const db = roadmapDb();
    const store = new RoadmapStore(plainConnection(db));
    const revisions = () => db.prepare("SELECT revision FROM milestones WHERE id IN ('m01', 'm02') ORDER BY id").all().map((row) => row.revision);

    store.addSlice({ id: 'new', milestoneId: 'm01', title: 'Late', position: 999 });
    expect(revisions()).toEqual([2, 1]);
    expect(() => store.removeMilestone('m01', 1)).toThrow(RevisionConflict);
    expect(count(db, 'slices', "milestone_id = 'm01'")).toBe(31);

    store.updateSlice('new', 1, { milestoneId: 'm02' });
    expect(revisions()).toEqual([3, 2]);
    store.updateSlice('new', 2, { milestoneId: 'm02', title: 'Renamed' }); // no change of membership
    expect(revisions()).toEqual([3, 2]);
    store.removeSlice('new', 3);
    expect(revisions()).toEqual([3, 3]);
  });

  test('editing one slice of 300 is one indexed statement in its transaction and takes under 10 ms', async () => {
    const db = roadmapDb();
    // BEGIN IMMEDIATE, one UPDATE by primary key, COMMIT.
    await withinBudget(db, { maxQueries: 3 }, (counted) =>
      new RoadmapStore(plainConnection(counted)).updateSlice('s150', 1, { title: 'Renamed', specMarkdown: 'New plan' }));
    expect(db.prepare("SELECT title, revision FROM slices WHERE id = 's150'").get()).toEqual({ title: 'Renamed', revision: 2 });

    // Latency: the fastest of 5 warm edits after 1 warm-up, outside the counting proxy, so one preemption cannot fail it.
    const store = new RoadmapStore(plainConnection(db));
    let revision = store.updateSlice('s150', 2, { title: 'Warm' });
    const elapsed = Math.min(...Array.from({ length: 5 }, (_, i) => {
      const started = performance.now();
      revision = store.updateSlice('s150', revision, { title: `Edit ${i}`, specMarkdown: 'New plan' });
      return performance.now() - started;
    }));
    expect(elapsed).toBeLessThan(10);
  });

  test('archiving a milestone is refused while a slice is queued or active or a release is open, and sets or clears archived_at otherwise', async () => {
    const db = roadmapDb();
    const store = new RoadmapStore(plainConnection(db), () => 9);
    const archivedAt = (id: string): unknown => (db.prepare('SELECT archived_at FROM milestones WHERE id = ?').get(id) as { archived_at: unknown }).archived_at;
    const release = (id: string, milestoneId: string, state: string): void => {
      db.prepare(`INSERT INTO releases (id, milestone_id, idempotency_key, title, target, state, created_at, updated_at, released_at)
      VALUES (?, ?, ?, 'R', 'main', ?, 1, 1, ?)`).run(id, milestoneId, id, state, state === 'released' ? 1 : null);
    };

    // m01 has an active slice, m02 a queued one: neither archives, and nothing is written.
    db.exec("UPDATE slices SET state = 'active' WHERE id = 's001'; UPDATE slices SET state = 'queued' WHERE id = 's002'");
    expect(() => store.archiveMilestone('m01', 1, true)).toThrow(/1 queued or active slices and 0 open releases/);
    expect(() => store.archiveMilestone('m02', 1, true)).toThrow(/1 queued or active slices/);
    // m03..m05 and m08 each have an open release, one not yet started (`pending`) included.
    for (const [i, [milestone, state]] of [['m03', 'awaiting_gate'], ['m04', 'running'], ['m05', 'held'], ['m08', 'pending']].entries()) {
      release(`r${i}`, milestone!, state!);
      expect(() => store.archiveMilestone(milestone!, 1, true), state).toThrow(/0 queued or active slices and 1 open releases/);
    }
    // A train release (no milestone of its own) that is still open holds the milestone whose slices it pinned.
    db.exec("INSERT INTO releases (id, milestone_id, idempotency_key, title, target, state, created_at, updated_at) VALUES ('train', NULL, 'train', 'T', 'main', 'running', 1, 1)");
    db.exec("UPDATE slices SET release_id = 'train' WHERE milestone_id = 'm07'");
    expect(() => store.archiveMilestone('m07', 1, true)).toThrow(/0 queued or active slices and 1 open releases/);
    db.exec("UPDATE slices SET release_id = NULL WHERE milestone_id = 'm07'; DELETE FROM releases WHERE id = 'train'");
    expect(db.prepare('SELECT count(*) AS n, max(revision) AS revision FROM milestones WHERE archived_at IS NOT NULL OR revision > 1').get())
      .toEqual({ n: 0, revision: null });

    // m06 shipped (released slices, a released release) and m07 is all planned: both archive with one indexed guard read.
    db.exec("UPDATE slices SET state = 'released' WHERE milestone_id = 'm06'");
    release('r6', 'm06', 'released');
    await withinBudget(db, { maxQueries: 4 }, (counted) => {
      expect(new RoadmapStore(plainConnection(counted), () => 9).archiveMilestone('m06', 1, true)).toBe(2);
    });
    expect(store.archiveMilestone('m07', 1, true)).toBe(2);
    expect([archivedAt('m06'), archivedAt('m07')]).toEqual([9, 9]);

    // Bringing one back is never refused and clears archived_at; a stale revision is a typed conflict.
    expect(store.archiveMilestone('m07', 2, false)).toBe(3);
    expect(archivedAt('m07')).toBeNull();
    expect(() => store.archiveMilestone('m07', 2, true)).toThrow(RevisionConflict);
  });

  test('archiving a slice is refused while it is queued, active or in an open release, keeps its runs, and drops the dependencies on and of it', () => {
    const db = roadmapDb();
    const announced: Announced[] = [];
    const store = new RoadmapStore(plainConnection(db, announced), () => 9);
    const row = (id: string): unknown => db.prepare('SELECT archived_at, revision FROM slices WHERE id = ?').get(id);
    db.exec("UPDATE slices SET state = 'queued' WHERE id = 's001'; UPDATE slices SET state = 'active' WHERE id = 's002'");
    expect(() => store.archiveSlice('s001', 1, true)).toThrow(/is queued/);
    expect(() => store.archiveSlice('s002', 1, true)).toThrow(/is active/);
    db.exec("INSERT INTO releases (id, milestone_id, idempotency_key, title, target, state, created_at, updated_at) VALUES ('r1', NULL, 'r1', 'T', 'main', 'running', 1, 1)");
    db.exec("UPDATE slices SET state = 'completed', release_id = 'r1' WHERE id = 's001'");
    expect(() => store.archiveSlice('s001', 1, true)).toThrow(/open release/);
    expect([row('s001'), row('s002')]).toEqual([{ archived_at: null, revision: 1 }, { archived_at: null, revision: 1 }]);

    // A completed slice with a run archives; s003 depended on it and s004 is what it depended on: both links go.
    db.exec("UPDATE slices SET release_id = NULL WHERE id = 's001'; DELETE FROM slice_dependencies");
    db.exec("INSERT INTO slice_dependencies (slice_id, depends_on_id) VALUES ('s003', 's001'), ('s001', 's004')");
    db.exec("INSERT INTO runs (id, slice_id, objective, pipeline_json, state, created_at, updated_at) VALUES ('run1', 's001', 'o', '{}', 'passed', 1, 1)");
    announced.length = 0;
    expect(store.archiveSlice('s001', 1, true)).toBe(2);
    expect(row('s001')).toEqual({ archived_at: 9, revision: 2 });
    expect(db.prepare('SELECT count(*) AS n FROM slice_dependencies').get()).toEqual({ n: 0 });
    expect(db.prepare("SELECT count(*) AS n FROM runs WHERE slice_id = 's001'").get()).toEqual({ n: 1 });
    expect(row('s003')).toEqual({ archived_at: null, revision: 2 });
    expect(announced).toEqual(expect.arrayContaining([['slices', 's001'], ['slices', 's003'], ['slices', 's004']]));

    expect(store.archiveSlice('s001', 2, false)).toBe(3);
    expect(row('s001')).toEqual({ archived_at: null, revision: 3 });
    expect(() => store.archiveSlice('s001', 2, true)).toThrow(RevisionConflict);

    // A planned slice archives, and so does a released one whose release has shipped; archiving it again changes nothing.
    expect(store.archiveSlice('s003', 2, true)).toBe(3);
    db.exec("INSERT INTO releases (id, milestone_id, idempotency_key, title, target, state, created_at, updated_at, released_at) VALUES ('r2', NULL, 'r2', 'T', 'main', 'released', 1, 1, 5)");
    db.exec("UPDATE slices SET state = 'released', release_id = 'r2' WHERE id = 's002'");
    expect(store.archiveSlice('s002', 1, true)).toBe(2);
    expect(store.archiveSlice('s002', 2, true)).toBe(2);
    expect([row('s002'), row('s003')]).toEqual([{ archived_at: 9, revision: 2 }, { archived_at: 9, revision: 3 }]);
  });

  test('an annotation screenshot attaches as a jpg', () => {
    const store = new RoadmapStore(plainConnection(roadmapDb()), () => 5);
    expect(store.attachRecord('slices', 's001', 1, 'qa/annotate-1.jpg')).toBe(2);
    expect(() => store.attachRecord('slices', 's001', 2, 'qa/annotate-1.gif')).toThrow(/qa\/<name>\.jpg/);
  });

  test('records attach to a milestone or a slice under its revision, notes upsert in place, and a slice inherits its milestone\'s without copies, its own path winning', async () => {
    const db = roadmapDb();
    const announced: Announced[] = [];
    const store = new RoadmapStore(plainConnection(db, announced), () => 5);

    // BEGIN, the owner's revision bump, the upsert, COMMIT: no scan.
    await withinBudget(db, { maxQueries: 4 }, (counted) =>
      expect(new RoadmapStore(plainConnection(counted, announced), () => 5).attachRecord('milestones', 'm01', 1, 'designs/home.html')).toBe(2));
    expect(store.attachRecord('milestones', 'm01', 2, 'reports/spec.md', 'Scope')).toBe(3);
    expect(store.attachRecord('slices', 's001', 1, 'designs/home.html', 'Mobile variant')).toBe(2);
    expect(store.attachRecord('slices', 's001', 2, 'qa/home.png')).toBe(3);
    // Attaching again only replaces the note: still one row for the path.
    expect(store.attachRecord('slices', 's001', 3, 'qa/home.png', 'Before')).toBe(4);
    expect(count(db, 'record_attachments')).toBe(4);
    expect(announced.slice(0, 2)).toEqual([['record_attachments', 1], ['milestones', 'm01']]);
    expect(announced.slice(-2)).toEqual([['record_attachments', 4], ['slices', 's001']]);

    // A stale revision, a non-record path or an over-long note writes nothing.
    expect(() => store.attachRecord('slices', 's001', 3, 'reports/late.md')).toThrow(RevisionConflict);
    expect(() => store.attachRecord('slices', 's001', 4, 'designs/../secret.html')).toThrow(/not a project file/);
    expect(() => store.attachRecord('slices', 's001', 4, 'reports/a.md', 'n'.repeat(281))).toThrow(/at most 280/);
    expect(() => store.detachRecord('milestones', 'm01', 3, 'qa/none.png')).toThrow(/not attached/);
    expect([count(db, 'record_attachments'), (db.prepare("SELECT revision FROM milestones WHERE id = 'm01'").get() as { revision: number }).revision]).toEqual([4, 3]);

    // s001 sees its own two, then m01's spec; m01's home design is overridden by s001's. s011 (also m01) inherits both.
    const prepared: string[] = [];
    const reads = await withinBudget(db, { maxQueries: 2 }, (counted) => {
      const reader = { prepare: (sql: string) => (prepared.push(sql), counted.prepare(sql)) };
      return [readEffectiveAttachments(reader, 's001'), readEffectiveAttachments(reader, 's011')];
    });
    expect(reads).toEqual([
      [
        { path: 'designs/home.html', kind: 'design', note: 'Mobile variant', source: 'slice' },
        { path: 'qa/home.png', kind: 'screenshot', note: 'Before', source: 'slice' },
        { path: 'reports/spec.md', kind: 'report', note: 'Scope', source: 'milestone' },
      ],
      [
        { path: 'designs/home.html', kind: 'design', note: '', source: 'milestone' },
        { path: 'reports/spec.md', kind: 'report', note: 'Scope', source: 'milestone' },
      ],
    ]);
    const plan = (db.prepare(`EXPLAIN QUERY PLAN ${prepared[0] ?? ''}`).all() as { detail: string }[]).map((row) => row.detail).join('\n');
    expect(plan).not.toMatch(/TEMP B-TREE|AUTOMATIC/);

    // Detaching the slice's override uncovers the milestone's again.
    expect(store.detachRecord('slices', 's001', 4, 'designs/home.html')).toBe(5);
    expect(readEffectiveAttachments(plainConnection(db), 's001').map(({ path, source }) => `${source}:${path}`))
      .toEqual(['slice:qa/home.png', 'milestone:designs/home.html', 'milestone:reports/spec.md']);
  });

  test('a Living Doc and an upload attach, inherit and detach like any record, while an upload\'s .relay-media sidecar is refused', () => {
    const db = roadmapDb();
    const store = new RoadmapStore(plainConnection(db), () => 5);
    expect(store.attachRecord('milestones', 'm01', 1, 'docs/house-rules.md', 'Always')).toBe(2);
    expect(store.attachRecord('milestones', 'm01', 2, 'uploads/Brief 1.pdf')).toBe(3);
    expect(() => store.attachRecord('milestones', 'm01', 3, 'uploads/Brief 1.pdf.relay-media')).toThrow(/not a project file/);

    expect(readEffectiveAttachments(plainConnection(db), 's001').map(({ path, kind, source }) => [path, kind, source]))
      .toEqual([['docs/house-rules.md', 'doc', 'milestone'], ['uploads/Brief 1.pdf', 'upload', 'milestone']]);
    expect(store.detachRecord('milestones', 'm01', 3, 'uploads/Brief 1.pdf')).toBe(4);
    expect(readEffectiveAttachments(plainConnection(db), 's001').map(({ path }) => path)).toEqual(['docs/house-rules.md']);
  });

  test('a planned slice is added, replanned and moved with its revisions, its milestones\' revisions and their notifications', () => {
    const db = roadmapDb();
    const announced: Announced[] = [];
    const store = new RoadmapStore(plainConnection(db, announced), () => 7);
    const revisions = (): unknown[] => db.prepare(`SELECT revision FROM slices WHERE id = 'x1'
    UNION ALL SELECT revision FROM milestones WHERE id IN ('m01', 'm02')`).all().map((row) => row.revision);
    const planned = { id: 'x1', title: 'One', plan: '## Tasks\n\n- [ ] Do it\n', kind: null, workflow: null, deps: ['s001'] };

    store.addPlannedSlices('m01', [planned]);
    store.replan({ ...planned, title: 'Two', deps: [] }, () => 'm01', 1);
    expect(revisions()).toEqual([2, 2, 1]);
    announced.length = 0;
    expect(store.moveSlice('x1', 'm02', 's002', () => 'm01')).toBe(3); // s002 is at position 2

    expect(revisions()).toEqual([3, 3, 2]);
    expect(announced.filter(([table]) => table === 'milestones')).toEqual([['milestones', 'm01'], ['milestones', 'm02']]);
    expect(() => store.addPlannedSlices('m01', [{ ...planned, id: 'x2' }], () => { throw new Error('refused'); })).toThrow('refused');
    expect(count(db, 'slices')).toBe(301);
  });

  test('of two replans opened at the same revision, the stale second one is refused and writes nothing', () => {
    const db = roadmapDb();
    const store = new RoadmapStore(plainConnection(db));
    const planned = { id: 'x1', title: 'One', plan: '## Tasks\n\n- [ ] Do it\n', kind: null, workflow: null, deps: [] };
    const stored = (): unknown => ({
      ...db.prepare("SELECT title, revision FROM slices WHERE id = 'x1'").get(),
      tasks: db.prepare("SELECT text FROM slice_checklist WHERE slice_id = 'x1'").all().map((row) => row.text),
      deps: db.prepare("SELECT depends_on_id FROM slice_dependencies WHERE slice_id = 'x1'").all().map((row) => row.depends_on_id),
    });
    store.addPlannedSlices('m01', [planned]);
    store.replan({ ...planned, title: 'First' }, () => 'm01', 1);

    const second = { ...planned, title: 'Second', plan: '## Tasks\n\n- [ ] Other\n', deps: ['s001'] };
    expect(() => store.replan(second, () => 'm01', 1)).toThrow(RevisionConflict);
    expect(stored()).toEqual({ title: 'First', revision: 2, tasks: ['Do it'], deps: [] });
  });
});

describe('Quick slice storage', () => {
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
});
