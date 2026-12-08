import { withinBudget } from '@relay-v3/storage/testing';
import { expect, test } from 'vitest';
import { RevisionConflict, RoadmapStore } from '../index';
import { count } from '../project/fixture';
import { type Announced, plainConnection, roadmapDb } from './fixture';

test('row-level CRUD on the five roadmap tables writes only its own rows and announces each one on commit', async () => {
  const db = roadmapDb();
  const announced: Announced[] = [];
  const clock = () => 7;

  // No statement may scan a table. 16 edits: BEGIN and COMMIT round each, one statement per row it writes (a part
  // edit also advances its slice), one read of the milestone a moving slice leaves, one read of a removed slice's
  // dependents, and a removed milestone's five: its releases, its slices, their outside dependents, the records its
  // delete cascades to, and the delete of its slices.
  await withinBudget(db, { maxQueries: 60 }, (counted) => {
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
    store.removeMilestone('m11', 2);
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
