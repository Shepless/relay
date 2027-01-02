import { DEFAULT_WORKFLOW_TEMPLATES, type EngineToServer, type MilestoneId, type ReviewVerdict, type RpcName, type RunId, type SliceId, type TriggerId, viewPatch, type ViewPatch, type Workflow } from '@relay-v3/contract';
import { BlobStore, importV2Setup, openProjectDatabase, type SqlConnection } from '@relay-v3/storage';
import { withinBudget, writeV2Home, writeV2Packs } from '@relay-v3/storage/testing';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it, test, vi } from 'vitest';
import { openRuns } from '../_helpers/assembled';
import { commit, sh, tempRepo } from '../_helpers/git';
import { legacyCheckedTemplate, plainConnection, workflow } from '../_helpers/pipeline';
import { rpc, testEngine } from '../_helpers/views';
import { ArchitectureService } from '../../src/architecture/service';
import { writeMove } from '../../src/pipeline/fsm';
import { LandingWatch } from '../../src/pipeline/landing-watch';
import { ReminderEngine } from '../../src/pipeline/reminders';
import { TriggerEngine, type TriggerItem } from '../../src/pipeline/triggers';
import { composeTools } from '../../src/tools/actions';
import { assembleLeadTools } from '../../src/tools/lead-tools';
import { HostBridge } from '../../src/tools/preview';
import type { ToolCaller, ToolHandler } from '../../src/tools/server';
import { type Changes, ViewHub } from '../../src/views/hub';
import { planSource, quickTasksSource, roadmapMilestone, roadmapPlan } from '../../src/views/plan';
import { roadmapScopeSource } from '../../src/views/roadmap-scope';
import { searchRoadmap } from '../../src/views/roadmap-search';
import { EngineSession } from '../../src/views/session';
import { settingsHandlers } from '../../src/views/settings-handlers';
import { mergeProgressOf, projectTrack } from '../../src/views/track';
import { triggersSource } from '../../src/views/triggers-view';

describe('plan', () => {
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
});

describe('roadmap-scope', () => {
const made: ReturnType<typeof testEngine>[] = [];
afterEach(async () => {
  for (const engine of made.splice(0)) await engine.remove();
});

const id = (kind: string, n: number): string => `00000000-0000-4000-8${kind}-${String(n).padStart(12, '0')}`;
const slice = (n: number) => id('001', n) as SliceId;
const run = (n: number) => id('002', n);
/** `M1` holds the card's slices; `M2` is shown on its own; `M3` is never shown. */
const [M1, M2, M3] = [1, 2, 3].map((n) => id('003', n) as MilestoneId) as [MilestoneId, MilestoneId, MilestoneId];
const MISSING_SLICE = slice(999);
const MISSING_MILESTONE = id('003', 999) as MilestoneId;
const allowScans = { json_each: 'walks only the card\'s own ids' };

const settle = (): Promise<void> => new Promise(setImmediate);
type Scope = Extract<ViewPatch['view'], { name: 'roadmapScope' }>['value'];
/** Each card value pushed, checked against the contract. */
const scopes = (sent: EngineToServer[]): Scope[] => sent.flatMap((message) => {
  const view = message.type === 'view.patch' ? viewPatch.parse(message).view : null;
  return view?.name === 'roadmapScope' ? [view.value] : [];
});
const last = (sent: EngineToServer[]): Scope => scopes(sent).at(-1) ?? { milestones: [], slices: [] };

function engineOf(): ReturnType<typeof testEngine> {
  const engine = testEngine();
  made.push(engine);
  engine.conn.db.exec(`INSERT INTO milestones (id, code, title, position, created_at, updated_at) VALUES
    ('${M1}', 'M1', 'Cards', 1, 1, 1), ('${M2}', NULL, 'Later', 2, 1, 1), ('${M3}', 'M3', 'Other', 3, 1, 1);`);
  return engine;
}

/** `n` planned slices in `milestone`, numbered from `from`, each of workflow `slug`. */
function seedSlices(engine: ReturnType<typeof testEngine>, milestone: string, from: number, n: number, slug = 'feature', state = 'planned'): void {
  const rows = Array.from({ length: n }, (_, i) => `('${slice(from + i)}', '${milestone}', 'Slice ${from + i}', ${from + i}, '${state}', '${slug}',
    '## Outcome\nCard ${from + i} shows.\n\n## Acceptance\n- [ ] It shows (proof: tests | id: c${from + i})', ${from + i}, ${from + i})`);
  engine.conn.db.exec(`INSERT INTO slices (id, milestone_id, title, position, state, workflow_slug, spec_markdown, created_at, updated_at)
    VALUES ${rows.join(', ')};`);
}

/** A run of slice `n` on the feature workflow, its build done, its test failed then repaired, its test running again. */
function seedRun(engine: ReturnType<typeof testEngine>, n: number): void {
  const workflow = JSON.stringify(legacyCheckedTemplate('feature'));
  engine.conn.db.exec(`UPDATE slices SET state = 'active', current_step = 'test' WHERE id = '${slice(n)}';
    INSERT INTO runs (id, slice_id, objective, pipeline_json, state, created_at, updated_at) VALUES ('${run(n)}', '${slice(n)}', 'x', '${workflow}', 'running', 100, 100);
    INSERT INTO step_dispatches (id, run_id, step_name, step_type, attempt, state, outcome, created_at, updated_at, ended_at) VALUES
      ('b${n}', '${run(n)}', 'build', 'agent', 1, 'done', 'succeeded', 100, 110, 110),
      ('t${n}', '${run(n)}', 'test', 'command', 1, 'done', 'failed', 110, 120, 120),
      ('r${n}', '${run(n)}', 'repair', 'repair', 1, 'done', 'succeeded', 120, 130, 130),
      ('u${n}', '${run(n)}', 'test', 'command', 2, 'running', NULL, 130, 130, NULL);`);
}

test('a card of 1, 20 or 50 slices loads in at most 4 indexed statements, and commits it does not show cost no reload', async () => {
  const engine = engineOf();
  seedSlices(engine, M1, 1, 50);
  for (let n = 1; n <= 50; n += 2) seedRun(engine, n);
  seedSlices(engine, M3, 100, 2);
  seedRun(engine, 100);
  engine.conn.db.exec(`UPDATE project_settings SET github_pr_alerts = 0;
    UPDATE slices SET milestone_id = NULL WHERE id = '${slice(101)}';
    UPDATE milestones SET pr_number = 41, pr_url = 'https://github.com/o/r/pull/41', pr_state = 'open' WHERE id = '${M1}';
    UPDATE slices SET pr_number = 42, pr_url = 'https://github.com/o/r/pull/42', pr_state = 'closed' WHERE id = '${slice(1)}';`);
  const addFix = engine.conn.prepare(`INSERT INTO external_links
    (id, provider, scope_id, kind, remote_id, external_key, url, title_cache, slice_id, pr_number, pr_branch, updated_at)
    VALUES (?1, 'github', 'o/r', 'pr_fix', ?2, '#' || ?2, 'https://github.com/o/r/pull/' || ?2, 'Fix', ?3, ?2, 'topic', ?4)`);
  addFix.run('fix', 43, slice(2), 1);
  const milestonePr = { milestoneId: M1, prNumber: 41, prUrl: 'https://github.com/o/r/pull/41', prState: 'open' };
  const checkLinks = (slices: readonly { sliceId: SliceId }[]) => {
    expect(slices[0]).toMatchObject({ sliceId: slice(1), prNumber: 42, prUrl: 'https://github.com/o/r/pull/42', prState: 'closed' });
    if (slices.length === 1) return;
    expect(slices[1]).toMatchObject({ sliceId: slice(2), relatedPrNumber: 43 });
    expect(slices[1]).not.toHaveProperty('prNumber');
    expect(slices[1]).not.toHaveProperty('prState');
    expect(slices[2]).toMatchObject({ sliceId: slice(3) });
    expect(slices[2]).not.toHaveProperty('prNumber');
    expect(slices[2]).not.toHaveProperty('relatedPrNumber');
  };
  const plan = await withinBudget(engine.conn.db, { maxQueries: 1, allowScans: { m: 'all live milestones in plan order' } },
    (db) => planSource({ prepare: (sql) => db.prepare(sql) }).load());
  const parent = plan.milestones[0];
  expect(parent).toMatchObject(milestonePr);
  checkLinks(parent?.slices ?? []);
  const sourceOn = (db: typeof engine.conn.db, n: number) => roadmapScopeSource(
    { prepare: (sql) => db.prepare(sql) }, { sliceIds: Array.from({ length: n }, (_, i) => slice(i + 1)), milestoneIds: [M2] }, () => null,
  );

  for (const n of [1, 20, 50]) {
    const scope = await withinBudget(engine.conn.db, { maxQueries: 4, allowScans }, (db) => sourceOn(db, n).load());
    expect(scope.slices).toHaveLength(n);
    checkLinks(scope.slices);
    expect(scope.slices.every((child) => child.milestoneId === M1)).toBe(true);
    expect(scope.milestones[0]).toMatchObject(milestonePr);
    expect(scope.milestones.map((milestone) => milestone.milestoneId)).toEqual([M1, M2]);
  }

  const plans = planSource(engine.conn);
  const cards = sourceOn(engine.conn.db, 20);
  const quick = quickTasksSource(engine.conn);
  const before = { plan: plans.load(), card: cards.load(), quick: quick.load() };
  addFix.run('newer', 44, slice(2), 2);
  addFix.run('standalone', 45, slice(101), 3);
  const links: Changes = new Map([['external_links', new Set(['newer', 'standalone'])]]);
  for (const source of [plans, cards, quick]) expect(source.tables.has('external_links')).toBe(true);
  expect(plans.update(before.plan, links).milestones[0]?.slices[1]?.relatedPrNumber).toBe(44);
  expect(cards.update(before.card, links).slices[1]?.relatedPrNumber).toBe(44);
  expect(quick.update(before.quick, links).tasks[0]).toMatchObject({ sliceId: slice(101), relatedPrNumber: 45, prState: null });

  // Changes outside the card: one probe per indirect table, never a reload.
  const unrelated: Changes = new Map<string, ReadonlySet<string | number>>([
    ['milestones', new Set([M3])], ['slices', new Set([slice(100)])], ['runs', new Set([run(100)])],
    ['step_dispatches', new Set(['b100'])], ['check_runs', new Set([7])], ['external_links', new Set(['standalone'])],
  ]);
  await withinBudget(engine.conn.db, { maxQueries: 4 + 5, allowScans }, (db) => {
    const source = sourceOn(db, 50);
    const current = source.load();
    expect(source.update(current, unrelated)).toBe(current);
  });
});

test('each slice shows its workflow\'s enabled steps: a run\'s own, else the host\'s workflow, else the built-in one', async () => {
  const engine = engineOf();
  seedSlices(engine, M1, 1, 1, 'docs');
  seedSlices(engine, M1, 2, 1, 'feature');
  seedSlices(engine, M1, 3, 1, 'lean');
  seedSlices(engine, M1, 4, 1, 'feature');
  seedRun(engine, 4);
  engine.conn.db.exec(`UPDATE step_dispatches SET runner_kind = 'codex', model_id = 'live-model', effort = 'high' WHERE id = 'u4'`);
  seedSlices(engine, M1, 5, 1, 'feature', 'completed');
  engine.conn.db.exec(`INSERT INTO runs (id, slice_id, objective, pipeline_json, state, created_at, updated_at, ended_at)
    VALUES ('${run(5)}', '${slice(5)}', 'migrated', '{}', 'completed', 50, 60, 60);`);
  await engine.session.receive({ type: 'view.sub', subId: 's1', view: {
    name: 'roadmapScope', projectId: 'p1', sliceIds: [1, 2, 3, 4, 5].map(slice), milestoneIds: [],
  } });
  const names = (scope: Scope) => scope.slices.map((s) => s.steps.map((step) => `${step.name}:${step.status}`));

  expect(last(engine.sent).slices[3]).toMatchObject({ activeRunner: 'codex', activeModel: 'live-model', activeEffort: 'high' });
  expect(names(last(engine.sent))).toEqual([
    ['build:pending', 'merge:pending'], // docs: no review, and its optional check is off
    ['build:pending', 'review:pending', 'merge:pending'],
    [], // a workflow the host has not sent yet is never invented
    ['build:succeeded', 'test:running', 'review:pending', 'repair:succeeded', 'merge:pending'], // a repair once it ran
    ['build:succeeded', 'review:succeeded', 'merge:succeeded'], // a migrated run with no readable workflow
  ]);

  // The host's workflows arrive: slices with no run yet take its steps, the running one keeps its run's.
  const docs = DEFAULT_WORKFLOW_TEMPLATES.docs;
  const lean = { ...docs, id: 'w-lean', slug: 'lean', title: 'Lean', builtIn: false, steps: [docs.steps[0], docs.steps[2]] };
  await engine.session.receive({ type: 'snapshot.workflows', workflows: [lean], catalog: [] });
  await settle();
  const after = names(last(engine.sent));
  expect(after[2]).toEqual(['build:pending', 'merge:pending']);
  expect(after[3]).toEqual(['build:succeeded', 'test:running', 'review:pending', 'repair:succeeded', 'merge:pending']);

  engine.conn.transaction(() => {
    engine.conn.prepare(`UPDATE step_dispatches SET state = 'done', outcome = 'succeeded', ended_at = 150 WHERE id = 'u4'`).run();
    engine.conn.changed('step_dispatches', 'u4');
  });
  await settle();
  expect(last(engine.sent).slices[3]).not.toHaveProperty('activeModel');
});

test('a card follows transitions, merges and its milestones\' counts live, and leaves out ids that are gone', async () => {
  const engine = engineOf();
  const { conn, session, sent } = engine;
  seedSlices(engine, M1, 1, 2);
  seedSlices(engine, M2, 10, 2);
  seedSlices(engine, M3, 20, 1);
  await session.receive({ type: 'view.sub', subId: 's1', view: {
    name: 'roadmapScope', projectId: 'p1', sliceIds: [slice(1), MISSING_SLICE], milestoneIds: [M2, MISSING_MILESTONE],
  } });
  const first = last(sent);
  expect(first.slices.map((s) => [s.sliceId, s.checks, s.outcome])).toEqual([[slice(1), { met: 0, total: 1 }, 'Card 1 shows.']]);
  expect(first.milestones.map(({ milestoneId, status, stateCounts }) => [milestoneId, status, stateCounts.total, stateCounts.planned]))
    .toEqual([[M1, 'scoped', 2, 2], [M2, 'scoped', 2, 2]]);

  // The slice runs and merges; a slice of the standalone milestone is queued.
  conn.transaction(() => {
    conn.prepare(`UPDATE slices SET state = 'active', current_step = 'merge' WHERE id = ?`).run(slice(1));
    conn.changed('slices', slice(1));
    conn.prepare(`INSERT INTO runs (id, slice_id, objective, pipeline_json, state, created_at, updated_at) VALUES (?, ?, 'x', ?, 'running', 100, 100)`)
      .run(run(1), slice(1), JSON.stringify(DEFAULT_WORKFLOW_TEMPLATES.feature));
    conn.changed('runs', run(1));
    conn.prepare(`INSERT INTO step_dispatches (id, run_id, step_name, step_type, attempt, state, created_at, updated_at)
      VALUES ('m1', ?, 'merge', 'merge', 1, 'running', 140, 140)`).run(run(1));
    conn.changed('step_dispatches', 'm1');
  });
  await settle();
  expect(last(sent).slices[0]?.timing).toEqual({ createdAt: 1, startedAt: 100, endedAt: null, mergeMs: null, currentStepStartedAt: 140 });

  conn.transaction(() => {
    conn.prepare(`UPDATE step_dispatches SET state = 'done', outcome = 'succeeded', ended_at = 150 WHERE id = 'm1'`).run();
    conn.changed('step_dispatches', 'm1');
    conn.prepare(`UPDATE slices SET state = 'queued' WHERE id = ?`).run(slice(10));
    conn.changed('slices', slice(10));
  });
  await settle();
  const merged = last(sent);
  expect(merged.slices[0]?.timing).toMatchObject({ mergeMs: 10, currentStepStartedAt: null });
  expect(merged.milestones[1]).toMatchObject({ milestoneId: M2, status: 'active', stateCounts: { planned: 1, queued: 1 } });

  // A commit to a milestone the card does not show pushes nothing.
  const pushed = scopes(sent).length;
  conn.transaction(() => {
    conn.prepare(`UPDATE slices SET state = 'queued' WHERE id = ?`).run(slice(20));
    conn.changed('slices', slice(20));
  });
  await settle();
  expect(scopes(sent)).toHaveLength(pushed);
});

test('a card shows each slice\'s hold, due retry and gate wait, and its milestones\' counts never overlap and sum to the total', () => {
  const engine = engineOf();
  const states = ['planned', 'queued', 'active', 'active', 'active', 'active', 'active', 'planned', 'completed', 'released'];
  states.forEach((state, i) => seedSlices(engine, M1, i + 1, 1, 'feature', state));
  const hold = (n: number, code: string) => `UPDATE slices SET hold_code = '${code}', hold_message = 'Why ${n}', hold_since = ${n} WHERE id = '${slice(n)}';`;
  engine.conn.db.exec(`INSERT INTO pipeline_runtime (slice_id, next_retry_at, updated_at) VALUES ('${slice(4)}', 500, 1);
    ${hold(5, 'waiting_owner')} ${hold(6, 'needs_decision')} ${hold(7, 'quota')} ${hold(8, 'stopped')}`);

  const gated = { slug: 'feature', steps: DEFAULT_WORKFLOW_TEMPLATES.feature.steps.map((step) => ({ ...step, enabled: true })) };

  const scope = roadmapScopeSource(engine.conn, { sliceIds: [slice(4), slice(5), slice(6)], milestoneIds: [] }, () => [gated]).load();

  // Only the gate hold puts the gate step at `waiting`; another owner hold leaves it to come.
  expect(scope.slices.map(({ hold, nextRetryAt, steps }) => ({ hold, nextRetryAt, gate: steps.find((step) => step.type === 'gate')?.status }))).toEqual([
    { hold: null, nextRetryAt: 500, gate: 'pending' },
    { hold: { code: 'waiting_owner', reason: 'Why 5', since: 5 }, nextRetryAt: null, gate: 'waiting' },
    { hold: { code: 'needs_decision', reason: 'Why 6', since: 6 }, nextRetryAt: null, gate: 'pending' },
  ]);
  expect(scope.milestones[0]?.stateCounts).toEqual({
    total: 10, planned: 1, queued: 1, active: 2, waitingOwner: 2, stopped: 1, held: 1, completed: 1, released: 1,
  });
});

test('a standalone quick task loads with no milestone, beside milestone slices', () => {
  const engine = engineOf();
  seedSlices(engine, M1, 1, 1);
  engine.conn.db.exec(`INSERT INTO slices (id, title, position, spec_markdown, created_at, updated_at) VALUES ('${slice(2)}', 'Quick fix', 0, 'x', 1, 1)`);

  const scope = roadmapScopeSource(engine.conn, { sliceIds: [slice(1), slice(2)], milestoneIds: [] }, () => null).load();

  expect(scope.slices.map((s) => [s.sliceId, s.milestoneId])).toEqual([[slice(2), null], [slice(1), M1]]);
  expect(scope.milestones.map((m) => m.milestoneId)).toEqual([M1]);
});
});

describe('roadmap-search', () => {
const made: ReturnType<typeof testEngine>[] = [];
afterEach(async () => {
  for (const engine of made.splice(0)) await engine.remove();
});

const id = (kind: string, n: number): string => `00000000-0000-4000-8${kind}-${String(n).padStart(12, '0')}`;
const [LIVE, NO_CODE, ARCHIVED] = [1, 2, 3].map((n) => id('003', n));
const slice = (n: number): string => id('001', n);
/** A title substring match walks the live roadmap: its milestones by their partial index, never the archived ones. */
const allowScans = {
  milestones: 'live milestones only, in order, through the partial milestones_active_position index',
  found: 'the live candidates just numbered, filtered once',
  slices: 'standalone quick tasks only, through the partial slices_standalone index',
};

/** `LIVE` (M36) holds 30 slices; `NO_CODE` (a blank code), ahead of it, one; `ARCHIVED` (M35) one titled like the live ones. */
function seeded(): ReturnType<typeof testEngine> {
  const engine = testEngine();
  made.push(engine);
  const slices = Array.from({ length: 30 }, (_, i) => `('${slice(i + 1)}', '${LIVE}', 'Mention ${i + 1}', ${i + 1}, 'x', 1, 1)`);
  engine.conn.db.exec(`INSERT INTO milestones (id, code, title, position, archived_at, created_at, updated_at) VALUES
      ('${LIVE}', 'M36', 'Chat mentions', 2, NULL, 1, 1), ('${NO_CODE}', '', 'Follow M36/30 up 100%', 0, NULL, 1, 1), ('${ARCHIVED}', 'M35', 'Old mentions', 1, 5, 1, 1);
    INSERT INTO slices (id, milestone_id, title, position, spec_markdown, created_at, updated_at) VALUES ${slices.join(', ')},
      ('${slice(99)}', '${NO_CODE}', 'Unnumbered', 1, 'x', 1, 1), ('${slice(98)}', '${ARCHIVED}', 'Mention gone', 1, 'x', 1, 1);`);
  return engine;
}

test('code prefix hits rank first, archived milestones and their slices never show, and LIKE wildcards are literal', async () => {
  const engine = seeded();
  const { candidates } = await rpc(engine, 'roadmap.search', { query: ' m36/0 ' });
  expect(candidates.map((c) => c.code)).toEqual(['M36/01', 'M36/02', 'M36/03', 'M36/04', 'M36/05', 'M36/06', 'M36/07', 'M36/08', 'M36/09']);
  expect(candidates[6]).toEqual({ kind: 'slice', sliceId: slice(7), milestoneId: LIVE, code: 'M36/07', title: 'Mention 7' });

  // A title hit follows the code hits though its milestone comes first; the archived M35 and its slice are never offered.
  expect((await rpc(engine, 'roadmap.search', { query: 'M36/3' })).candidates).toEqual([
    { kind: 'slice', sliceId: slice(30), milestoneId: LIVE, code: 'M36/30', title: 'Mention 30' },
    { kind: 'milestone', milestoneId: NO_CODE, code: null, title: 'Follow M36/30 up 100%' },
  ]);
  expect((await rpc(engine, 'roadmap.search', { query: 'M35' })).candidates).toEqual([]);
  expect((await rpc(engine, 'roadmap.search', { query: 'gone' })).candidates).toEqual([]);
  expect((await rpc(engine, 'roadmap.search', { query: '0%' })).candidates.map((c) => c.milestoneId)).toEqual([NO_CODE]);
});

test('a search answers at most 20 rows in one statement through milestones_active_position, never reading plans', async () => {
  const engine = seeded();
  const { candidates } = await withinBudget(engine.conn.db, { maxQueries: 1, allowScans }, (db) =>
    searchRoadmap({ prepare: (sql) => db.prepare(sql) }, { query: '', limit: 500 }));
  expect(candidates).toHaveLength(20);
  // An empty query is plain roadmap order: the uncoded milestone and its slice lead, with no code made from a blank one.
  expect(candidates.slice(0, 3).map((c) => [c.milestoneId, c.code])).toEqual([[NO_CODE, null], [NO_CODE, null], [LIVE, 'M36']]);

  const statements: string[] = [];
  searchRoadmap({ prepare: (text) => { statements.push(text); return engine.conn.db.prepare(text); } }, { query: 'x' });
  expect(statements.join()).not.toContain('spec_markdown');
  const plan = engine.conn.db.prepare(`EXPLAIN QUERY PLAN ${statements[0] ?? ''}`).all('x%', '%x%', 20) as { detail: string }[];
  expect(plan.map((row) => row.detail).join('\n')).toMatch(/USING INDEX milestones_active_position/);
});

test('standalone quick tasks are found by title with no milestone or code, after the roadmap, newest first', async () => {
  const engine = seeded();
  engine.conn.db.exec(`INSERT INTO slices (id, title, position, spec_markdown, created_at, updated_at) VALUES
    ('${slice(70)}', 'Mention older task', 0, 'x', 1, 2), ('${slice(71)}', 'Mention newer task', 0, 'x', 1, 3);`);
  const { candidates } = await rpc(engine, 'roadmap.search', { query: 'task' });
  expect(candidates).toEqual([
    { kind: 'slice', sliceId: slice(71), milestoneId: null, code: null, title: 'Mention newer task' },
    { kind: 'slice', sliceId: slice(70), milestoneId: null, code: null, title: 'Mention older task' },
  ]);
  const mixed = (await rpc(engine, 'roadmap.search', { query: 'Mention 1' })).candidates;
  expect(mixed.every((c) => c.milestoneId === LIVE)).toBe(true);
});
});

describe('track', () => {
type Attempt = { readonly outcome: string | null; readonly verdict?: ReviewVerdict | null; readonly elapsedMs?: number | null };

const ok = (elapsedMs: number | null = 10): Attempt => ({ outcome: 'succeeded', elapsedMs });
const fail = (elapsedMs: number | null = 10): Attempt => ({ outcome: 'failed', elapsedMs });
const running: Attempt = { outcome: null, elapsedMs: null };

function jsonOf(workflow: Pick<Workflow, 'steps'>): string {
  return JSON.stringify(workflow);
}

const feature = legacyCheckedTemplate('feature');
const gatedFeature = { ...feature, steps: feature.steps.map((step) => (step.step_type === 'gate' ? { ...step, enabled: true } : step)) };
const reviewOnly = {
  steps: feature.steps.filter((step) => step.step_name !== 'test'),
};

function toAttempts(map: Readonly<Record<string, Attempt>>) {
  return Object.fromEntries(Object.entries(map).map(([step, a]) => [step, { outcome: a.outcome, verdict: a.verdict ?? null, elapsedMs: a.elapsedMs ?? null }]));
}

describe('projectTrack', () => {
  it('returns an empty track when the pipeline snapshot has no steps', () => {
    expect(projectTrack({ pipeline: null, attempts: {}, currentStep: 'build', origin: null, scopeWarned: false, stopped: false }))
      .toEqual({ stepNames: [], stepOutcomes: {}, stepDurationsMs: [], stepTypes: {} });
    expect(projectTrack({ pipeline: '{}', attempts: toAttempts({ build: ok() }), currentStep: 'build', origin: null, scopeWarned: false, stopped: false }))
      .toEqual({ stepNames: [], stepOutcomes: {}, stepDurationsMs: [], stepTypes: {} });
  });

  it.each([
    {
      name: 'first pass with no origin',
      workflow: feature,
      attempts: { build: ok(5), test: running },
      currentStep: 'test',
      origin: null,
      stepNames: ['build', 'test', 'review', 'merge'],
      stepOutcomes: { build: 'succeeded' },
      stepDurationsMs: [5, null, null, null],
      stepIndex: 2,
      loopBack: undefined,
    },
    {
      name: 'repair return during test drops stale review outcome',
      workflow: feature,
      attempts: { build: ok(5), test: running, review: { outcome: 'succeeded', verdict: 'changes_needed', elapsedMs: 7 }, repair: ok(9) },
      currentStep: 'test',
      origin: 'repair',
      stepNames: ['build', 'test', 'review', 'repair', 'merge'],
      stepOutcomes: { build: 'succeeded', repair: 'succeeded' },
      stepDurationsMs: [5, null, null, 9, null],
      stepIndex: 2,
      loopBack: { from: 'repair', to: 'test' },
    },
    {
      name: 'repair return during review points arrow at review',
      workflow: feature,
      attempts: { build: ok(5), test: ok(6), review: running, repair: ok(9) },
      currentStep: 'review',
      origin: 'repair',
      stepNames: ['build', 'test', 'review', 'repair', 'merge'],
      stepOutcomes: { build: 'succeeded', test: 'succeeded', repair: 'succeeded' },
      stepDurationsMs: [5, 6, null, 9, null],
      stepIndex: 3,
      loopBack: { from: 'repair', to: 'review' },
    },
    {
      name: 'repair return post-origin at merge omits loopBack',
      workflow: feature,
      attempts: { build: ok(5), test: ok(6), review: ok(7), repair: ok(9), merge: running },
      currentStep: 'merge',
      origin: 'repair',
      stepNames: ['build', 'test', 'review', 'repair', 'merge'],
      stepOutcomes: { build: 'succeeded', test: 'succeeded', review: 'succeeded', repair: 'succeeded' },
      stepDurationsMs: [5, 6, 7, 9, null],
      stepIndex: 5,
      loopBack: undefined,
    },
    {
      name: 'review-only workflow points loopBack to review',
      workflow: reviewOnly,
      attempts: { build: ok(5), review: running, repair: ok(9) },
      currentStep: 'review',
      origin: 'repair',
      stepNames: ['build', 'review', 'repair', 'merge'],
      stepOutcomes: { build: 'succeeded', repair: 'succeeded' },
      stepDurationsMs: [5, null, 9, null],
      stepIndex: 2,
      loopBack: { from: 'repair', to: 'review' },
    },
    {
      name: 'gate revise during build points loopBack.to to build',
      workflow: gatedFeature,
      attempts: { build: running, test: ok(6), review: ok(7) },
      currentStep: 'build',
      origin: 'human_gate',
      stepNames: ['build', 'test', 'review', 'human_gate', 'merge'],
      stepOutcomes: { human_gate: 'succeeded' },
      stepDurationsMs: [null, null, null, null, null],
      stepIndex: 1,
      loopBack: { from: 'human_gate', to: 'build' },
    },
    {
      name: 'gate revise during repair points loopBack.to to repair',
      workflow: gatedFeature,
      attempts: { build: ok(5), test: ok(6), review: ok(7), repair: running },
      currentStep: 'repair',
      origin: 'human_gate',
      stepNames: ['build', 'test', 'review', 'repair', 'human_gate', 'merge'],
      stepOutcomes: { build: 'succeeded', test: 'succeeded', review: 'succeeded', human_gate: 'succeeded' },
      stepDurationsMs: [5, 6, 7, null, null, null],
      stepIndex: 4,
      loopBack: { from: 'human_gate', to: 'repair' },
    },
    {
      name: 'gate revise post-origin at merge omits loopBack',
      workflow: gatedFeature,
      attempts: { build: ok(5), test: ok(6), review: ok(7), merge: running },
      currentStep: 'merge',
      origin: 'human_gate',
      stepNames: ['build', 'test', 'review', 'human_gate', 'merge'],
      stepOutcomes: { build: 'succeeded', test: 'succeeded', review: 'succeeded', human_gate: 'succeeded' },
      stepDurationsMs: [5, 6, 7, null, null],
      stepIndex: 5,
      loopBack: undefined,
    },
    {
      name: 'live replan appends after merge and omits loopBack when origin is absent',
      workflow: gatedFeature,
      attempts: { build: ok(5), test: fail(6), repair: fail(8), replan: running },
      currentStep: 'replan',
      origin: null,
      stepNames: ['build', 'test', 'review', 'human_gate', 'merge', 'replan'],
      stepOutcomes: { build: 'succeeded', test: 'failed' },
      stepDurationsMs: [5, 6, null, null, null, null],
      stepIndex: 6,
      loopBack: undefined,
    },
    {
      name: 'carried replan sits before merge and loops back to build then test',
      workflow: feature,
      attempts: { build: running, replan: ok(12) },
      currentStep: 'build',
      origin: 'replan',
      stepNames: ['build', 'test', 'review', 'replan', 'merge'],
      stepOutcomes: { replan: 'succeeded' },
      stepDurationsMs: [null, null, null, 12, null],
      stepIndex: 1,
      loopBack: { from: 'replan', to: 'build' },
    },
    {
      name: 'carried replan post-origin at merge omits loopBack',
      workflow: feature,
      attempts: { build: ok(5), test: ok(6), review: ok(7), replan: ok(12), merge: running },
      currentStep: 'merge',
      origin: 'replan',
      stepNames: ['build', 'test', 'review', 'replan', 'merge'],
      stepOutcomes: { build: 'succeeded', test: 'succeeded', review: 'succeeded', replan: 'succeeded' },
      stepDurationsMs: [5, 6, 7, 12, null],
      stepIndex: 5,
      loopBack: undefined,
    },
    {
      name: 'resolve_conflict running sits before merge and hides merge conflict failure and loopBack',
      workflow: feature,
      attempts: { build: ok(5), test: ok(6), review: ok(7), repair: ok(8), merge: fail(3), resolve_conflict: running },
      currentStep: 'resolve_conflict',
      origin: 'repair',
      stepNames: ['build', 'test', 'review', 'repair', 'resolve_conflict', 'merge'],
      stepOutcomes: { build: 'succeeded', test: 'succeeded', review: 'succeeded', repair: 'succeeded' },
      stepDurationsMs: [5, 6, 7, 8, null, null],
      stepIndex: 5,
      loopBack: undefined,
    },
    {
      name: 'resolve_conflict re-testing preserves downstream review, repair, and enabled gate',
      workflow: gatedFeature,
      attempts: { build: ok(5), test: running, review: ok(7), repair: ok(8), merge: fail(3), resolve_conflict: ok(9) },
      currentStep: 'test',
      origin: 'resolve_conflict',
      stepNames: ['build', 'test', 'review', 'repair', 'human_gate', 'resolve_conflict', 'merge'],
      stepOutcomes: { build: 'succeeded', review: 'succeeded', repair: 'succeeded', human_gate: 'succeeded', resolve_conflict: 'succeeded' },
      stepDurationsMs: [5, null, 7, 8, null, 9, null],
      stepIndex: 2,
      loopBack: { from: 'resolve_conflict', to: 'test' },
    },
    {
      name: 'resolve_conflict post-origin at merge omits loopBack',
      workflow: feature,
      attempts: { build: ok(5), test: ok(6), review: ok(7), repair: ok(8), resolve_conflict: ok(9), merge: running },
      currentStep: 'merge',
      origin: 'resolve_conflict',
      stepNames: ['build', 'test', 'review', 'repair', 'resolve_conflict', 'merge'],
      stepOutcomes: { build: 'succeeded', test: 'succeeded', review: 'succeeded', repair: 'succeeded', resolve_conflict: 'succeeded' },
      stepDurationsMs: [5, 6, 7, 8, 9, null],
      stepIndex: 6,
      loopBack: undefined,
    },
    {
      name: 'in-scope rebase_repair re-testing preserves review and repair',
      workflow: feature,
      attempts: { build: ok(5), test: running, review: ok(7), repair: ok(8), merge: fail(3), rebase_repair: ok(11) },
      currentStep: 'test',
      origin: 'rebase_repair',
      scopeWarned: false,
      stepNames: ['build', 'test', 'review', 'repair', 'rebase_repair', 'merge'],
      stepOutcomes: { build: 'succeeded', review: 'succeeded', repair: 'succeeded', rebase_repair: 'succeeded' },
      stepDurationsMs: [5, null, 7, 8, 11, null],
      stepIndex: 2,
      loopBack: { from: 'rebase_repair', to: 'test' },
    },
    {
      name: 'scope-warned rebase_repair re-testing omits review while keeping repair',
      workflow: feature,
      attempts: { build: ok(5), test: running, review: ok(7), repair: ok(8), merge: fail(3), rebase_repair: ok(11) },
      currentStep: 'test',
      origin: 'rebase_repair',
      scopeWarned: true,
      stepNames: ['build', 'test', 'review', 'repair', 'rebase_repair', 'merge'],
      stepOutcomes: { build: 'succeeded', repair: 'succeeded', rebase_repair: 'succeeded' },
      stepDurationsMs: [5, null, null, 8, 11, null],
      stepIndex: 2,
      loopBack: { from: 'rebase_repair', to: 'test' },
    },
    {
      name: 'scope-warned rebase_repair re-running review points arrow at review',
      workflow: feature,
      attempts: { build: ok(5), test: ok(6), review: running, repair: ok(8), merge: fail(3), rebase_repair: ok(11) },
      currentStep: 'review',
      origin: 'rebase_repair',
      scopeWarned: true,
      stepNames: ['build', 'test', 'review', 'repair', 'rebase_repair', 'merge'],
      stepOutcomes: { build: 'succeeded', test: 'succeeded', repair: 'succeeded', rebase_repair: 'succeeded' },
      stepDurationsMs: [5, 6, null, 8, 11, null],
      stepIndex: 3,
      loopBack: { from: 'rebase_repair', to: 'review' },
    },
    {
      name: 'both merge recoveries stay ordered before merge and arrow uses latest origin',
      workflow: feature,
      attempts: { build: ok(5), test: running, review: ok(7), repair: ok(8), resolve_conflict: ok(9), rebase_repair: ok(11), merge: fail(3) },
      currentStep: 'test',
      origin: 'rebase_repair',
      scopeWarned: false,
      stepNames: ['build', 'test', 'review', 'repair', 'resolve_conflict', 'rebase_repair', 'merge'],
      stepOutcomes: { build: 'succeeded', review: 'succeeded', repair: 'succeeded', resolve_conflict: 'succeeded', rebase_repair: 'succeeded' },
      stepDurationsMs: [5, null, 7, 8, 9, 11, null],
      stepIndex: 2,
      loopBack: { from: 'rebase_repair', to: 'test' },
    },
    {
      name: 'stopped slice omits loopBack while preserving surviving outcomes',
      workflow: feature,
      attempts: { build: ok(5), test: fail(6), review: ok(7), repair: ok(9) },
      currentStep: 'test',
      origin: 'repair',
      stopped: true,
      stepNames: ['build', 'test', 'review', 'repair', 'merge'],
      stepOutcomes: { build: 'succeeded', test: 'failed', repair: 'succeeded' },
      stepDurationsMs: [5, 6, null, 9, null],
      stepIndex: 2,
      loopBack: undefined,
    },
    {
      name: 'unknown origin omits loopBack',
      workflow: feature,
      attempts: { build: ok(5), test: running },
      currentStep: 'test',
      origin: 'deleted_step',
      stepNames: ['build', 'test', 'review', 'merge'],
      stepOutcomes: { build: 'succeeded' },
      stepDurationsMs: [5, null, null, null],
      stepIndex: 2,
      loopBack: undefined,
    },
  ] as const)('$name', (tc) => {
    const result = projectTrack({
      pipeline: jsonOf(tc.workflow),
      attempts: toAttempts(tc.attempts),
      currentStep: tc.currentStep,
      origin: tc.origin,
      scopeWarned: 'scopeWarned' in tc ? tc.scopeWarned : false,
      stopped: 'stopped' in tc ? tc.stopped : false,
    });
    expect(result.stepNames).toEqual(tc.stepNames);
    expect(result.stepOutcomes).toEqual(tc.stepOutcomes);
    expect(result.stepDurationsMs).toEqual(tc.stepDurationsMs);
    expect(result.stepIndex).toBe(tc.stepIndex);
    expect(result.stepTotal).toBe(tc.stepNames.length);
    expect(result.loopBack).toEqual(tc.loopBack);
  });

  it('places check_repair and post_rebase_repair before merge, and a merge paused on sign-off is not failed', () => {
    const track = projectTrack({
      pipeline: jsonOf(feature), attempts: toAttempts({ build: ok(5), test: ok(6), review: ok(7), check_repair: ok(8), post_rebase_repair: ok(9), merge: fail(3) }),
      currentStep: 'merge', origin: 'post_rebase_repair', scopeWarned: false, stopped: false,
    });
    expect(track.stepNames).toEqual(['build', 'test', 'review', 'check_repair', 'post_rebase_repair', 'merge']);
    expect(track.stepOutcomes.merge).toBe('failed');
    expect(projectTrack({
      pipeline: jsonOf(feature), attempts: toAttempts({ build: ok(5), test: ok(6), review: ok(7), merge: fail(3) }),
      currentStep: 'merge', origin: null, scopeWarned: false, stopped: false, awaitingSignOff: true,
    }).stepOutcomes).not.toHaveProperty('merge');
  });
});

describe('mergeProgressOf', () => {
  const base = { pipeline: jsonOf(feature), currentStep: 'merge', held: false, waitingForTestSlot: false, ahead: 2, phase: null, batch: null, followerOf: null };
  it('reports queue position, an open phase, a batch follower, and nothing when held, waiting for a slot or elsewhere', () => {
    expect(mergeProgressOf(base)).toEqual({ mergeActivity: { phase: 'queued', count: 2 } });
    expect(mergeProgressOf({ ...base, phase: 'batch_checking', batch: ['a', 'b'] })).toEqual({ mergeActivity: { phase: 'batch_checking', count: 2 } });
    expect(mergeProgressOf({ ...base, followerOf: 3 })).toEqual({ mergeActivity: { phase: 'batch_checking', count: 3 } });
    expect(mergeProgressOf({ ...base, phase: 'landing', batch: ['a', 'b'] })).toEqual({ mergeActivity: { phase: 'landing' } });
    expect(mergeProgressOf({ ...base, held: true })).toEqual({});
    expect(mergeProgressOf({ ...base, waitingForTestSlot: true })).toEqual({});
    expect(mergeProgressOf({ ...base, currentStep: 'build' })).toEqual({});
  });
});
});

describe('triggers-view', () => {
const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

const T0 = Date.UTC(2026, 11, 10, 0, 30);
const settle = () => vi.advanceTimersByTimeAsync(1);
const CHAT = "INSERT INTO sessions (id, agent_name, runner_kind, title, state, created_at, updated_at) VALUES (?, 'Reviewer', 'claude', 'Ship notes', 'idle', 1, 1)";

function engine({ beforeStart, open = openProjectDatabase }: { open?: typeof openProjectDatabase; beforeStart?: (conn: ReturnType<typeof openProjectDatabase>) => void } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'relay-triggers-view-'));
  const conn = open(join(dir, 'project.db'), () => 1);
  vi.useFakeTimers({ now: T0 });
  cleanups.push(() => { vi.useRealTimers(); });
  const blobs = new BlobStore(join(dir, 'blobs'));
  beforeStart?.(conn);
  const architecture = new ArchitectureService({
    conn, blobs, projectDir: dir, repoDir: dir, recordsDir: join(dir, 'records'),
    snapshots: () => ({ config: null, workflows: null, quota: null }),
    strictLease: async (work) => work(),
    now: () => T0,
  });
  const sent: EngineToServer[] = [];
  const playbooks = openRuns(conn, T0);
  const triggers = new TriggerEngine({ readBlob: () => '',
    conn, playbooks, workflows: () => [workflow('research')], now: () => T0,
    every: () => () => undefined,
  });
  const reminders = new ReminderEngine({ conn, now: () => T0, setTimer: () => () => undefined });
  const session = new EngineSession({
    conn, blobs,
    send: (message) => sent.push(message), triggers, reminders, architecture, version: '3.0.0', onClosed: () => undefined, now: () => T0, summaryDebounceMs: 0,
  });
  cleanups.push(async () => {
    await session.drain();
    rmSync(dir, { recursive: true, force: true });
  });
  let callId = 0;
  const rpc = async (name: RpcName, input: unknown): Promise<unknown> => {
    callId += 1;
    await session.receive({ type: 'rpc.call', callId, call: { name, input } });
    const answer = sent.findLast((m) => (m.type === 'rpc.answer' || m.type === 'rpc.error') && m.callId === callId);
    if (answer?.type !== 'rpc.answer') throw new Error(JSON.stringify(answer));
    return answer.answer.output;
  };
  const view = (): unknown => sent.findLast((m) => m.type === 'view.patch')?.view;
  return { conn, blobs, session, triggers, reminders, architecture, sent, rpc, view };
}

test('the triggers view reads again for a trigger write or a run a trigger started, and runs no query for any other run', () => {
  const OURS = randomUUID() as RunId;
  const item = { triggerId: randomUUID() as TriggerId, lastRunId: OURS } as TriggerItem;
  const list = vi.fn(() => [item]);
  const source = triggersSource({ list }, { architecture: () => null, reminders: () => [] });
  const first = source.load();
  expect(source.update(first, new Map([['runs', new Set([randomUUID()])]]))).toBe(first);
  source.update(first, new Map([['runs', new Set([OURS])]]));
  expect(list).toHaveBeenCalledTimes(2);
});

test('the view lists the milestone architecture schedule only while System Architecture is on, and reminders live until cancelled', async () => {
  const e = engine();
  const chat = randomUUID();
  e.conn.prepare(CHAT).run(chat);
  await e.session.receive({ type: 'view.sub', subId: 't', view: { name: 'triggers', projectId: 'p1' } });
  expect(e.view()).toEqual({ name: 'triggers', value: { triggers: [], unreadCount: 0, architectureSchedule: null, reminders: [] } });

  await e.rpc('architecture.act', { op: 'configure', expectedRev: 0, enabled: true, afterMilestone: false });
  const { reminderId } = e.reminders.set(chat, { note: 'Report back', afterSeconds: 60 });
  await settle();
  expect(e.view()).toMatchObject({ value: {
    architectureSchedule: { afterMilestone: false, active: false, lastCompleteRunId: null, upgradeNotice: null },
    reminders: [{ reminderId, sessionId: chat, sessionTitle: 'Ship notes', note: 'Report back', cron: null, dueAt: T0 + 60_000, enabled: true }],
  } });

  await e.rpc('architecture.act', { op: 'configure', expectedRev: T0, enabled: true, afterMilestone: true });
  await settle();
  expect(e.view()).toMatchObject({ value: {
    architectureSchedule: { afterMilestone: true, active: true, lastCompleteRunId: null, upgradeNotice: null },
  } });

  expect(await e.rpc('triggers.cancelReminder', { reminderId })).toEqual({ ok: true });
  await e.rpc('architecture.act', { op: 'configure', expectedRev: T0 + 1, enabled: false, afterMilestone: false });
  await settle();
  expect(e.view()).toMatchObject({ value: { architectureSchedule: null, reminders: [] } });
});

test('clearing sent reminders removes them from the live view and keeps pending ones', async () => {
  const e = engine();
  const chat = randomUUID();
  e.conn.prepare(CHAT).run(chat);
  const { reminderId } = e.reminders.set(chat, { note: 'Pending', afterSeconds: 60 });
  e.conn.prepare("INSERT INTO chat_reminders (id, session_id, note, enabled, created_at, updated_at) VALUES ('sent', ?, 'Sent', 0, 1, 1)").run(chat);
  await e.session.receive({ type: 'view.sub', subId: 't', view: { name: 'triggers', projectId: 'p1' } });
  expect(e.view()).toMatchObject({ value: { reminders: [{ reminderId }, { reminderId: 'sent' }] } });

  expect(await e.rpc('triggers.clearSentReminders', {})).toEqual({ ok: true });
  await settle();
  expect(e.view()).toMatchObject({ value: { reminders: [{ reminderId }] } });
});
});

describe('imported-setup', () => {
const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

// The live v3-architecture README's head, here verified at the repository's HEAD.
const v3Architecture = (head: string): string => '---\ntitle: v3-architecture\ndescription: "Relay v3\'s locked architecture."\n'
  + `include: [relay-v3]\neveryone: true\nverified: ${head}\n---\n# v3-architecture\n\n<!-- Contents below are kept up to date by Relay -->\n\n## Contents\n`;
// The live v2 `project_state` schema, with a release recipe row as v2 keeps it.
const PROJECT_STATE = (recipe: string): string => `CREATE TABLE project_state (key TEXT PRIMARY KEY, json TEXT NOT NULL, at INTEGER NOT NULL);
INSERT INTO project_state VALUES ('release.recipe:/home/relay/Development/relay', '{"recipe":${recipe},"from":"Lead set it","savedAt":1}', 1);`;

/**
 * A v2 home with project `p1`'s two packs (one verified at a commit the repository does not have) and release
 * recipe `recipe` (none saved when null), imported.
 */
function imported(recipe: string | null = '{"kind":"tag"}'): { v3: string; repo: string } {
  const { root, repo, cleanup } = tempRepo();
  cleanups.push(cleanup);
  const v2 = writeV2Home(root);
  const records = join(v2, 'projects', 'p1', 'records');
  writeV2Packs(join(records, 'knowledge'), {
    'v3-architecture': { 'README.md': v3Architecture(sh(repo, 'rev-parse', 'HEAD')), 'architecture.md': '# Relay v3 architecture (locked)\n' },
    'engine-notes': { 'README.md': '---\ntitle: Engine notes\ninclude: [relay-v3/packages/engine]\nverified: 0114675\n---\n# Engine notes\n' },
  });
  const store = new DatabaseSync(join(v2, 'projects', 'p1', 'relay.db'));
  if (recipe !== null) store.exec(PROJECT_STATE(recipe));
  store.close();
  const v3 = join(root, 'v3');
  importV2Setup({ v2Home: v2, v3Home: v3, projectId: 'p1', now: () => 5000 });
  return { v3, repo };
}

const lead: ToolCaller = { role: 'lead', sessionId: 'lead', dispatchId: null };

function leadToolsOver(repo: string, engine: ReturnType<typeof testEngine>): Record<string, ToolHandler> {
  const bridge = new HostBridge((message) => { throw new Error(`no host for ${message.type}`); });
  return composeTools(assembleLeadTools({
    reminders: new ReminderEngine({ conn: engine.conn, blobs: engine.blobs, now: () => 42 }),
    conn: engine.conn, blobs: engine.blobs, repoDir: repo, recordsDir: join(engine.dir, 'records'),
    post: () => false, snapshots: () => engine.session.snapshots, now: () => 42, bridge, projectId: 'p1',
    procedures: { answer: (name, input) => engine.session.answer(name, input) },
    worktrees: { remove: () => Promise.resolve(), toolsEnv: () => Promise.resolve({}) },
  }).handlers);
}

test('imported knowledge areas land as Living Docs', () => {
  const { v3 } = imported();
  const docs = join(v3, 'projects', 'p1', 'records', 'docs');
  expect(readdirSync(docs).sort()).toEqual(['engine-notes.md', 'v3-architecture.md']);
  expect(readFileSync(join(docs, 'v3-architecture.md'), 'utf8')).toContain('alwaysInclude: true');
  expect(readFileSync(join(docs, 'v3-architecture.md'), 'utf8')).toContain('# Relay v3 architecture (locked)');
});

/** The imported project's engine, with no local registry configured unless a test sets one. */
function importedEngine(recipe: string | null): { repo: string; engine: ReturnType<typeof testEngine>; tools: Record<string, ToolHandler> } {
  const { v3, repo } = imported(recipe);
  const engine = testEngine({}, undefined, undefined, undefined, join(v3, 'projects', 'p1'));
  cleanups.push(engine.remove);
  return { repo, engine, tools: leadToolsOver(repo, engine) };
}

/** Lead's `integration` `bind` of the deployment Area. */
const binder = (tools: Record<string, ToolHandler>) => async (args: Record<string, unknown>): Promise<unknown> => {
  const handler = tools['integration'];
  if (!handler) throw new Error('Lead has no integration tool');
  return (await handler({ action: 'bind', area: 'deployment', ...args }, lead)) as unknown;
};

const storedRecipe = (engine: ReturnType<typeof testEngine>): unknown =>
  (engine.conn.db.prepare('SELECT release_target AS target FROM project_settings').get() as { target: string | null }).target;
const NONE = { integrationKey: 'relay', mode: 'none' } as const;

test('an explicit none, imported or saved, reads as Relay\'s none and suppresses detection; only NULL detects', async () => {
  const { repo, engine, tools } = importedEngine('{"kind":"none"}');
  // The repository suggests a release command and has a version tag, but the owner said none.
  commit(repo, { 'package.json': JSON.stringify({ name: 'app', scripts: { release: 'ship' } }) });
  sh(repo, 'tag', 'v1.0.0');
  const deployment = async (): Promise<unknown> => (await settingsHandlers(engine.conn, repo, undefined, undefined, {})['integrations.bindings']({ op: 'get' })).deployment;
  expect(storedRecipe(engine)).toBe('{"kind":"none"}');
  expect(await deployment()).toEqual({ target: NONE, source: 'saved', problem: null });

  // Nothing saved: the repository's own release script is found, every read, until Lead binds the deployment.
  engine.conn.db.exec('UPDATE project_settings SET release_target = NULL');
  expect(await deployment()).toEqual({ target: { integrationKey: 'relay', mode: 'command', command: 'npm run release' }, source: 'detected', problem: null });
  expect(storedRecipe(engine)).toBeNull();
  await binder(tools)({ integrationKey: 'relay', mode: 'none' });
  expect(await deployment()).toEqual({ target: NONE, source: 'saved', problem: null });

  // A v2 project that saved no recipe stays NULL, so it is detected.
  const fresh = importedEngine(null);
  expect(storedRecipe(fresh.engine)).toBeNull();
});

test('integration bind validates a registry deployment\'s registry, image, Dockerfile and build context against the repository', async () => {
  const { repo, engine, tools } = importedEngine('{"kind":"tag"}');
  commit(repo, { 'api/Dockerfile': 'FROM node\n', 'api/index.js': '' });
  const outside = mkdtempSync(join(tmpdir(), 'relay-outside-'));
  cleanups.push(() => rmSync(outside, { recursive: true, force: true }));
  mkdirSync(join(outside, 'ctx'));
  symlinkSync(join(outside, 'ctx'), join(repo, 'linked'));
  const bind = binder(tools);
  const registry = { integrationKey: 'local-docker', registry: 'https://localhost:5000/', image: '/team/api/' };
  const stored = (): unknown => JSON.parse((engine.conn.db.prepare("SELECT config_json AS config FROM project_integrations WHERE area = 'deployment'").get() as { config: string }).config);

  expect(await bind({ ...registry, dockerfile: 'api/Dockerfile', context: 'api' })).toMatchObject({
    deployment: { target: { integrationKey: 'local-docker', registry: 'localhost:5000', image: 'team/api', dockerfile: 'api/Dockerfile', context: 'api' }, source: 'saved', problem: null },
  });
  expect(stored()).toEqual({ registry: 'localhost:5000', image: 'team/api', dockerfile: 'api/Dockerfile', context: 'api' });

  await expect(bind({ ...registry, context: 'linked' })).rejects.toThrow('build context linked is not inside the repository');
  await expect(bind({ ...registry, context: join(repo, 'api') })).rejects.toThrow('is not inside the repository');
  await expect(bind({ ...registry, context: 'api/Dockerfile' })).rejects.toThrow('has no folder api/Dockerfile');
  await expect(bind({ ...registry, context: 'missing' })).rejects.toThrow('has no folder missing');
  await expect(bind({ ...registry, dockerfile: 'api' })).rejects.toThrow('has no file api');
  await expect(bind({ ...registry, registry: 'reg.local/team' })).rejects.toThrow('host[:port]');
  await expect(bind({ ...registry, image: 'team/api:latest' })).rejects.toThrow('repository path');
  await expect(bind({ integrationKey: 'local-docker', image: 'team/api' })).rejects.toThrow('registry');
  // Nothing refused was written.
  expect(stored()).toMatchObject({ context: 'api' });
});

test('reading an imported recipe\'s bindings is a fixed few primary-key queries and touches neither the repository nor git', async () => {
  const { engine } = importedEngine('{"kind":"tag"}');
  // A repository that does not exist: any fs or git call would fail or find nothing.
  const gone = join(engine.dir, 'no-such-repository');
  const read = async (): Promise<unknown> => (await withinBudget(engine.conn.db, { maxQueries: 5 }, (db) =>
    settingsHandlers(plainConnection(db), gone, undefined, undefined, { RELAY_REGISTRY: 'localhost:5000' })['integrations.bindings']({ op: 'get' }))).deployment;
  expect(await read()).toEqual({ target: { integrationKey: 'relay', mode: 'tag' }, source: 'saved', problem: null });
  engine.conn.db.exec(`UPDATE project_settings SET release_target = '{"kind":"none"}'`);
  expect(await read()).toEqual({ target: NONE, source: 'saved', problem: null });
});
});
