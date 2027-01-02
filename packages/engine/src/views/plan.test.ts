import type { ViewPatch } from '@relay-v3/contract';
import { openProjectDatabase, type SqlConnection } from '@relay-v3/storage';
import { withinBudget } from '@relay-v3/storage/testing';
import type { DatabaseSync } from 'node:sqlite';
import { expect, test } from 'vitest';
import { writeMove } from '../pipeline/fsm';
import { plainConnection } from '../pipeline/fixture';
import { LandingWatch } from '../pipeline/landing-watch';
import { ViewHub } from './hub';
import { planSource, quickTasksSource, roadmapMilestone, roadmapPlan } from './plan';

const MILESTONES = 10;
const SLICES_EACH = 30;

/**
 * The 300-slice benchmark project: milestones `m01`..`m10` (codes `M1`..`M10`), each with slices `mNN-s01`..`mNN-s30`,
 * all planned, each slice after the first depending on the one before it, with a two-sentence outcome, one acceptance check
 * (met on odd slices) and two tasks (the first done); each milestone has the `reports/spec.md` attachment; and `archived` archived milestones of 30 slices each between them.
 */
function benchmarkProject(archived = 0): ReturnType<typeof openProjectDatabase> {
  const conn = openProjectDatabase(':memory:', () => 1);
  const milestone = conn.db.prepare('INSERT INTO milestones (id, code, title, goal, position, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 1, 1)');
  const slice = conn.db.prepare('INSERT INTO slices (id, milestone_id, title, position, spec_markdown, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 1, 1)');
  const check = conn.db.prepare("INSERT INTO acceptance_checks (slice_id, check_key, position, text, met) VALUES (?, 'works', 0, 'It works', ?)");
  const task = conn.db.prepare('INSERT INTO slice_checklist (slice_id, position, text, done) VALUES (?, ?, ?, ?)');
  const dependency = conn.db.prepare('INSERT INTO slice_dependencies (slice_id, depends_on_id) VALUES (?, ?)');
  const attachment = conn.db.prepare("INSERT INTO record_attachments (milestone_id, path, note, created_at) VALUES (?, ?, 'Scope', 1)");
  const sliceId = (id: string, s: number): string => `${id}-s${String(s).padStart(2, '0')}`;
  conn.db.exec('BEGIN');
  for (let m = 1; m <= MILESTONES; m += 1) {
    const id = `m${String(m).padStart(2, '0')}`;
    milestone.run(id, `M${m}`, `Milestone ${m}`, `Goal ${m}`, m);
    attachment.run(id, 'reports/spec.md');
    for (let s = 1; s <= SLICES_EACH; s += 1) {
      slice.run(sliceId(id, s), id, `Slice ${s}`, s, `## Outcome\nSlice ${s} works. It is fast.\n\n## Notes\nNone.`);
      check.run(sliceId(id, s), s % 2);
      task.run(sliceId(id, s), 0, 'Build it', 1);
      task.run(sliceId(id, s), 1, 'Test it', 0);
      if (s > 1) dependency.run(sliceId(id, s), sliceId(id, s - 1));
    }
  }
  // Archived history (`a0001`..), sharing the live milestones' positions, each with a full set of slices the plan never shows.
  const old = conn.db.prepare('INSERT INTO milestones (id, title, position, archived_at, created_at, updated_at) VALUES (?, ?, ?, 1, 1, 1)');
  for (let a = 1; a <= archived; a += 1) {
    const id = `a${String(a).padStart(4, '0')}`;
    old.run(id, `Archived ${a}`, (a % MILESTONES) + 1);
    for (let s = 1; s <= SLICES_EACH; s += 1) slice.run(sliceId(id, s), id, `Slice ${s}`, s, '## Outcome\nShipped.');
  }
  conn.db.exec('COMMIT');
  return conn;
}

/** Queues slice `id` the way the pipeline does: one lifecycle move, announced on commit. */
const queue = (conn: SqlConnection, id: string): void =>
  void conn.transaction(() => writeMove(conn, { sliceId: id, event: 'queue', from: 'planned', to: 'queued', at: 2 }));

/**
 * The fastest of 5 warm runs of `work`, after 1 warm-up, each timed by the CPU this test's own thread spent on it: the
 * time other processes (a parallel check's other worktrees) or this process's GC threads kept it waiting never counts.
 */
function warmMs(work: () => unknown): number {
  work();
  return Math.min(...Array.from({ length: 5 }, () => {
    const started = process.threadCpuUsage();
    work();
    const { user, system } = process.threadCpuUsage(started);
    return (user + system) / 1000;
  }));
}

const PLAN_SCAN = { m: 'the plan view shows every live milestone, in order through milestones_active_position' };

test('the plan view rebuilds the 300-slice project in 1 query under 15 ms past 100x archived history, and a slice change re-reads only that slice', async () => {
  const conn = benchmarkProject(MILESTONES * 100);
  let db: DatabaseSync = conn.db;
  let lastSql = '';
  const source = planSource({ prepare: (sql) => db.prepare(lastSql = sql) });
  const counted = <T>(maxQueries: number, allowScans: Record<string, string>, work: () => T): Promise<T> =>
    withinBudget(conn.db, { maxQueries, allowScans }, (counting) => {
      db = counting;
      return work();
    });

  const before = await counted(1, PLAN_SCAN, () => source.load());
  const milestoneRead = (conn.db.prepare(`EXPLAIN QUERY PLAN ${lastSql}`).all() as { detail: string }[]).find((row) => / m\b/.test(row.detail));
  expect(milestoneRead?.detail).toMatch(/^SCAN m USING INDEX milestones_active_position$/);
  const warm = planSource(conn);
  expect(warmMs(() => warm.load())).toBeLessThan(15);
  expect(before.milestones.map((m) => m.slices.length)).toEqual(Array(MILESTONES).fill(SLICES_EACH));
  expect(before.milestones[2]).toMatchObject({ milestoneId: 'm03', code: 'M3', title: 'Milestone 3', purpose: 'Goal 3', status: 'scoped' });

  queue(plainConnection(conn.db), 'm03-s07');
  conn.db.exec("UPDATE slices SET queued_seq = 3 WHERE id = 'm03-s07'"); // its place in the queue, as the coordinator keeps it
  const changes = new Map([['slices', new Set(['m03-s07'])]]);
  const after = await counted(1, { json_each: 'walks only the changed slice ids' }, () => source.update(before, changes));

  const [changed, ...others] = [after.milestones[2], ...after.milestones.filter((_, i) => i !== 2)];
  expect(changed?.slices[6]).toEqual({
    sliceId: 'm03-s07', title: 'Slice 7', state: 'queued', hold: null, nextRetryAt: null, currentStep: null, workflowSlug: 'feature', releaseId: null, deps: ['m03-s06'],
    outcome: 'Slice 7 works.', checks: { met: 1, total: 1 }, tasks: { done: 1, total: 2 }, updatedAt: 2, queuedSeq: 3,
  });
  expect(changed?.status).toBe('active');
  expect(others.every((milestone) => before.milestones.includes(milestone))).toBe(true);
  expect(changed?.slices.filter((slice, i) => slice === before.milestones[2]?.slices[i])).toHaveLength(SLICES_EACH - 1);
});

test('a milestone carries its attachments in path order, none when it has none, and a change to them re-reads only that milestone', () => {
  const conn = benchmarkProject();
  const source = planSource(conn);
  const before = source.load();
  expect(before.milestones[0]?.attachments).toEqual([{ path: 'reports/spec.md', kind: 'report', note: 'Scope' }]);

  conn.db.exec(`DELETE FROM record_attachments WHERE milestone_id = 'm02';
    INSERT INTO record_attachments (milestone_id, path, note, created_at) VALUES ('m01', 'designs/home.html', '', 2), ('m01', 'qa/home.png', 'Before', 2);`);
  const after = source.update(before, new Map([['milestones', new Set(['m01', 'm02'])]]));

  expect(after.milestones[0]?.attachments).toEqual([
    { path: 'designs/home.html', kind: 'design', note: '' },
    { path: 'qa/home.png', kind: 'screenshot', note: 'Before' },
    { path: 'reports/spec.md', kind: 'report', note: 'Scope' },
  ]);
  expect(after.milestones[1]).not.toHaveProperty('attachments');
  expect(after.milestones.slice(2).every((milestone, i) => milestone === before.milestones[i + 2])).toBe(true);
  expect(source.update(after, new Map([['milestones', new Set(['m01'])]]))).toBe(after); // re-read, shows the same: nothing replaced
});

test('a milestone change re-reads only that milestone: added, renamed, archived, removed and moved-to keep plan order', () => {
  const conn = benchmarkProject();
  const source = planSource(conn);
  const before = source.load();
  conn.db.exec(`INSERT INTO milestones (id, title, position, created_at, updated_at) VALUES ('M5', 'Tied', 5, 1, 1);
    UPDATE milestones SET title = 'Renamed' WHERE id = 'm02';
    DELETE FROM slices WHERE milestone_id = 'm10'; DELETE FROM milestones WHERE id = 'm10';
    UPDATE slices SET milestone_id = 'm04', position = 0 WHERE id = 'm03-s01';
    UPDATE milestones SET archived_at = 2 WHERE id = 'm09';`);
  const gone = Array.from({ length: SLICES_EACH }, (_, i) => `m10-s${String(i + 1).padStart(2, '0')}`);

  const after = source.update(before, new Map([['milestones', new Set(['M5', 'm02', 'm09', 'm10'])], ['slices', new Set(['m03-s01', ...gone])]]));

  expect(after).toEqual(planSource(conn).load()); // `M5` sorts before `m05`, as SQLite's BINARY collation does
  expect(after.milestones.some((m) => m.milestoneId === 'm09')).toBe(false); // archived: out of the live plan
  const untouched = ['m01', 'm05', 'm06', 'm07', 'm08'];
  expect(after.milestones.filter((m) => untouched.includes(m.milestoneId)).every((m) => before.milestones.includes(m))).toBe(true);

  // The moved slice now lives in `m04`; a removed slice is no longer anywhere.
  queue(plainConnection(conn.db), 'm03-s01');
  const moved = source.update(after, new Map([['slices', new Set(['m03-s01', 'm10-s01'])]]));
  expect(moved.milestones.filter((m, i) => m !== after.milestones[i]).map((m) => m.milestoneId)).toEqual(['m04']);
});

test('roadmap.get answers archived milestones, slices and quick tasks newest first through their archived indexes, beside the live plan for all, and only the live plan reads nothing', async () => {
  const conn = benchmarkProject(2);
  conn.db.exec("UPDATE milestones SET archived_at = 5 WHERE id = 'a0001'");
  conn.db.exec("UPDATE slices SET archived_at = 7 WHERE id = 'm01-s02'");
  addQuick(conn, 'q-old', 'planned', 3, 'stopped');
  addQuick(conn, 'q-live', 'planned', 4);
  conn.db.exec("UPDATE slices SET archived_at = 8 WHERE id = 'q-old'");
  const read: string[] = [];
  const source = { prepare: (sql: string) => conn.db.prepare(read[read.push(sql) - 1] ?? sql) };
  const live = planSource(conn).load();
  expect(live.milestones[0]?.slices.map((slice) => slice.sliceId)).not.toContain('m01-s02');

  const only = await withinBudget(conn.db, { maxQueries: 2 }, () => roadmapPlan(source, 'only', () => live));
  const plans = read.flatMap((sql) => (conn.db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all() as { detail: string }[]).map((row) => row.detail));
  expect(plans).toContain('SEARCH m USING INDEX milestones_archived (archived_at>?)');
  expect(plans).toContain('SEARCH s USING INDEX slices_archived (archived_at>?)');
  // An archived slice of a live milestone is listed apart, so its live milestone never reads as archived.
  expect(only.milestones.map((m) => [m.milestoneId, m.archivedAt, m.slices.length])).toEqual([['a0001', 5, SLICES_EACH], ['a0002', 1, SLICES_EACH]]);
  expect(only.archivedSlices).toMatchObject([{ sliceId: 'm01-s02', milestoneId: 'm01', archivedAt: 7 }]);
  expect(only.archivedQuickTasks).toMatchObject([{ sliceId: 'q-old', archivedAt: 8, hold: { code: 'stopped' } }]);
  const all = roadmapPlan(source, 'all', () => live);
  expect(all.milestones.map((m) => m.milestoneId)).toEqual([...live.milestones.map((m) => m.milestoneId), 'a0001', 'a0002']);
  expect(all.milestones[0]).toBe(live.milestones[0]);
  expect(all.archivedSlices?.map((slice) => slice.sliceId)).toEqual(['m01-s02']);
  expect(all.archivedQuickTasks?.map((task) => task.sliceId)).toEqual(['q-old']);
  expect(await withinBudget(conn.db, { maxQueries: 0 }, () => roadmapPlan(source, 'active', () => live))).toBe(live);
  expect(roadmapMilestone(source, 'a0001')).toMatchObject({ milestoneId: 'a0001', archivedAt: 5 });
  expect(roadmapMilestone(source, 'm01')).toMatchObject({ milestoneId: 'm01', code: 'M1' });
  expect(roadmapMilestone(source, 'm01')?.archivedAt).toBeUndefined();
  expect(roadmapMilestone(source, 'missing')).toBeUndefined();
});

test('the hub pushes a view only when a commit touched what it shows, at the next rev', async () => {
  const conn = benchmarkProject();
  const sent: ViewPatch[] = [];
  const hub = new ViewHub(conn, { plan: () => planSource(conn) }, (patch) => sent.push(patch));
  hub.subscribe('sub-1', { name: 'plan', projectId: 'p1' });

  conn.transaction(() => conn.changed('chats', 'c1'));
  hub.flush();
  queue(conn, 'm01-s01');
  queue(conn, 'm01-s02');
  hub.flush();

  expect(sent.map(({ subId, rev }) => ({ subId, rev }))).toEqual([{ subId: 'sub-1', rev: 1 }, { subId: 'sub-1', rev: 2 }]);
  const plan = hub.value({ name: 'plan' });
  expect(plan.milestones[0]?.slices.slice(0, 3).map((slice) => slice.state)).toEqual(['queued', 'queued', 'planned']);
  const watch = new LandingWatch(conn, () => 17);
  expect(plan.milestones[0]?.landingResult).toBeUndefined();
  watch.finish(watch.open('m01'), { error: 'Conflict' });
  hub.flush();
  expect(hub.value({ name: 'plan' }).milestones[0]?.landingResult).toEqual({ status: 'failed', message: 'Landing failed: Conflict', finishedAt: 17 });
  watch.open('m01');
  watch.interrupted();
  hub.flush();
  const result = hub.value({ name: 'plan' }).milestones[0]?.landingResult;
  expect(result).toMatchObject({ status: 'interrupted', message: expect.stringContaining('unverified'), finishedAt: 17 });
  expect(result).toEqual(roadmapMilestone(conn, 'm01')?.landingResult);
  hub.close();
});

test('a milestone shows shipped once every slice is released, and a slice shows its hold, due retry, step, workflow and dependencies', () => {
  const conn = benchmarkProject();
  const source = planSource(conn);
  const before = source.load();
  const m01 = Array.from({ length: SLICES_EACH }, (_, i) => `m01-s${String(i + 1).padStart(2, '0')}`);
  conn.db.exec(`UPDATE slices SET state = 'released' WHERE milestone_id = 'm01';
    UPDATE slices SET state = 'active', current_step = 'review', workflow_slug = 'ui', hold_code = 'needs_decision',
      hold_message = 'Pick a chart library', hold_since = 7 WHERE id = 'm02-s03';
    UPDATE slices SET state = 'active' WHERE id = 'm02-s05';
    INSERT INTO pipeline_runtime (slice_id, next_retry_at, updated_at) VALUES ('m02-s05', 99, 1);
    INSERT INTO slice_dependencies (slice_id, depends_on_id) VALUES ('m02-s03', 'm01-s01');
    DELETE FROM slice_dependencies WHERE slice_id = 'm02-s05';`);

  const after = source.update(before, new Map([['slices', new Set([...m01, 'm02-s03', 'm02-s05'])]]));

  expect(after).toEqual(planSource(conn).load());
  expect(after.milestones.slice(0, 3).map((m) => m.status)).toEqual(['shipped', 'active', 'scoped']);
  expect(after.milestones[1]?.slices[2]).toMatchObject({
    hold: { code: 'needs_decision', reason: 'Pick a chart library', since: 7 }, nextRetryAt: null,
    currentStep: 'review', workflowSlug: 'ui', deps: ['m01-s01', 'm02-s02'],
  });
  expect(after.milestones[1]?.slices[4]).toMatchObject({ hold: null, nextRetryAt: 99, deps: [] });
  const untouched = after.milestones[1]?.slices.filter((slice, i) => slice === before.milestones[1]?.slices[i]);
  expect(untouched).toHaveLength(SLICES_EACH - 2);
  expect(after.milestones.slice(2).every((m, i) => m === before.milestones[i + 2])).toBe(true);
});

test('a slice row sums its stored checks and tasks, else its plan\'s, and an unchanged summary keeps the slice object', () => {
  const conn = benchmarkProject();
  const source = planSource(conn);
  const before = source.load();
  conn.db.exec(`UPDATE acceptance_checks SET met = 1 WHERE slice_id = 'm01-s02';
    UPDATE slice_checklist SET done = 1 WHERE slice_id = 'm01-s02';
    DELETE FROM acceptance_checks WHERE slice_id = 'm01-s03'; DELETE FROM slice_checklist WHERE slice_id = 'm01-s03';
    UPDATE slices SET spec_markdown = '## Outcome\n${'word '.repeat(40)}\n## Acceptance\n- [ ] A (proof: tests | id: a)\n- [x] B (proof: tests | id: b)\n## Tasks\n- [ ] One'
      WHERE id = 'm01-s03';`);

  const after = source.update(before, new Map([['slices', new Set(['m01-s02', 'm01-s03', 'm01-s04'])]]));

  expect(after).toEqual(planSource(conn).load());
  const [s02, s03, s04] = after.milestones[0]?.slices.slice(1, 4) ?? [];
  expect(s02).toMatchObject({ checks: { met: 1, total: 1 }, tasks: { done: 2, total: 2 } });
  expect(s03).toMatchObject({ checks: { met: 0, total: 2 }, tasks: { done: 0, total: 1 } });
  expect(s03?.outcome).toMatch(/^(word ){27}word…$/);
  expect(s04).toBe(before.milestones[0]?.slices[3]);
});

/** Adds standalone task `id`, in no milestone. */
const addQuick = (conn: SqlConnection, id: string, state: string, updatedAt: number, holdCode: string | null = null): void =>
  void conn.db.prepare(`INSERT INTO slices (id, title, position, state, workflow_slug, spec_markdown, hold_code, hold_message, hold_since, created_at, updated_at)
    VALUES (?, ?, 0, ?, 'quick', ?, ?, ?, ?, 1, ?)`)
    .run(id, `Task ${id}`, state, `Fix ${'it '.repeat(200)}`, holdCode, holdCode && 'held', holdCode && 5, updatedAt);

test('quick tasks list every unfinished task, the 50 newest finished and any a Prototype handed off, with the finished total', async () => {
  const conn = benchmarkProject();
  conn.db.exec('BEGIN');
  addQuick(conn, 'active', 'active', 1);
  addQuick(conn, 'queued', 'queued', 2);
  addQuick(conn, 'held', 'planned', 3, 'stopped');
  addQuick(conn, 'gone', 'planned', 4);
  conn.db.exec("UPDATE slices SET archived_at = 9 WHERE id = 'gone'"); // archived: out of the active list
  for (let n = 1; n <= 2_000; n += 1) addQuick(conn, `done${n}`, n % 2 ? 'completed' : 'released', 10 + n);
  conn.db.exec('COMMIT');
  let sql = '';
  // A Prototype handed off the oldest task, long since pushed past the newest 50.
  conn.db.exec(`INSERT INTO sessions (id, agent_name, runner_kind, state, created_at, updated_at) VALUES ('proto', 'Coder', 'claude', 'open', 1, 1);
    INSERT INTO worktree_sessions (session_id, slice_id, handed_off_at, created_at) VALUES ('proto', 'done1', 2, 1)`);
  const allowScans = {
    s: 'only the finished arm walks slices_standalone in order, stopping at its LIMIT (asserted below)',
    slices: 'the finished total, counted from its partial index once more than 50 have finished',
    worktree_sessions: 'one row per Prototype, as the worktrees view reads them',
  };
  const { tasks, finishedTotal } = await withinBudget(conn.db, { maxQueries: 3, allowScans }, (db) => quickTasksSource({
    prepare: (text) => {
      if (sql === '') sql = text;
      return db.prepare(text);
    },
  }).load());
  expect(finishedTotal).toBe(2_000);
  const details = (conn.db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all() as { detail: string }[]).map((row) => row.detail);
  expect(details.filter((detail) => /^SCAN s\b/.test(detail))).toEqual(['SCAN s USING INDEX slices_active_quick']);

  expect(tasks.map((task) => task.sliceId)).toEqual([...Array.from({ length: 50 }, (_, i) => `done${2_000 - i}`), 'done1', 'held', 'queued', 'active']);
  expect(tasks.at(-3)).toMatchObject({ hold: { code: 'stopped', reason: 'held', since: 5 }, workflowSlug: 'quick' });
  expect(tasks.at(-1)?.intent).toHaveLength(200);
});

test('quick tasks re-read only for standalone changes, and the milestone plan ignores them', () => {
  const conn = benchmarkProject();
  const plan = planSource(conn);
  const quick = quickTasksSource(conn);
  const [planned, none] = [plan.load(), quick.load()];
  const changed = (id: string) => new Map([['slices', new Set([id])]]);

  addQuick(conn, 'task', 'queued', 2);
  expect(plan.update(planned, changed('task'))).toBe(planned);
  expect(plan.load()).toEqual(planned);
  const one = quick.update(none, changed('task'));
  expect(one.tasks.map((task) => task.sliceId)).toEqual(['task']);
  expect(quick.update(one, changed('m01-s01'))).toBe(one);

  conn.db.exec("DELETE FROM slices WHERE id = 'task'");
  expect(plan.update(planned, changed('task'))).toBe(planned);
  expect(quick.update(one, changed('task')).tasks).toEqual([]);
});
