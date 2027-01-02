import { type MilestoneId, type SliceId, type ViewPatch, type EngineToServer, type RpcOutput } from '@relay-v3/contract';
import { importV2Setup, openProjectDatabase, type SqlConnection } from '@relay-v3/storage';
import { withinBudget, writeV2Home, writeV2Packs } from '@relay-v3/storage/testing';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { commit, sh, tempRepo, addOrigin, fakeGitHub, testWorktrees } from '../_helpers/git';
import { legacyCheckedTemplate, plainConnection } from '../_helpers/pipeline';
import { testEngine, rpc } from '../_helpers/views';
import { writeMove } from '../../src/pipeline/fsm';
import { LandingWatch } from '../../src/pipeline/landing-watch';
import { ReminderEngine } from '../../src/pipeline/reminders';
import { composeTools } from '../../src/tools/actions';
import { assembleLeadTools } from '../../src/tools/lead-tools';
import { HostBridge } from '../../src/tools/preview';
import type { ToolCaller, ToolHandler } from '../../src/tools/server';
import { type Changes, ViewHub } from '../../src/views/hub';
import { planSource, quickTasksSource, roadmapMilestone } from '../../src/views/plan';
import { roadmapScopeSource } from '../../src/views/roadmap-scope';
import { settingsHandlers } from '../../src/views/settings-handlers';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { type RunCommand } from '../../src/git/github';
import { RELEASES, RUNS } from '../../src/views/project-handlers';
import { leasedBy, type LeaseClient } from '../../src/views/session';
import { workRailSource } from '../../src/views/work-rail';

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
const allowScans = { json_each: 'walks only the card\'s own ids' };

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

});

describe('project-handlers', () => {
const made: { remove: () => void | Promise<void> }[] = [];
afterEach(async () => {
  for (const entry of made.splice(0).reverse()) await entry.remove();
});

const SLICE = '00000000-0000-4000-8000-0000000000a1' as SliceId;
const SPARE = '00000000-0000-4000-8000-0000000000a2' as SliceId;
const RUN = '00000000-0000-4000-8000-0000000000b1';

function engineOf(): ReturnType<typeof testEngine> {
  const engine = testEngine();
  made.push(engine);
  return engine;
}

/** The values pushed to subscription `subId`. */
const patches = (sent: EngineToServer[], subId: string) =>
  sent.flatMap((message) => (message.type === 'view.patch' && message.subId === subId ? [message.view.value] : []));
const settle = (): Promise<void> => new Promise(setImmediate);

const SEED = `INSERT INTO milestones (id, title, position, created_at, updated_at) VALUES ('m1', 'Views', 1, 1, 1);
  INSERT INTO slices (id, milestone_id, title, position, state, spec_markdown, created_at, updated_at)
    VALUES ('${SLICE}', 'm1', 'Chats', 1, 'active', '# Chats', 1, 1),
      ('${SPARE}', 'm1', 'Spare', 2, 'planned', '', 1, 1);
  UPDATE slices SET hold_code = 'check_did_not_run', hold_message = 'The tests did not run', hold_since = 7,
    hold_detail_json = '{"code":"check_did_not_run","stepName":"tests","lastError":"npm missing"}' WHERE id = '${SLICE}';
  INSERT INTO pipeline_runtime (slice_id, next_retry_at, updated_at) VALUES ('${SLICE}', 40, 1);
  INSERT INTO slice_checklist (slice_id, position, text) VALUES ('${SLICE}', 1, 'Read'), ('${SLICE}', 2, 'Write');
  INSERT INTO acceptance_checks (id, slice_id, check_key, position, text) VALUES (1, '${SLICE}', 'c1', 1, 'Reads'), (2, '${SLICE}', 'c2', 2, 'Writes');
  INSERT INTO pipeline_events (slice_id, kind, to_state, at) VALUES ('${SLICE}', 'move', 'queued', 5), ('${SLICE}', 'move', 'active', 6);
  INSERT INTO runs (id, slice_id, objective, pipeline_json, state, created_at, updated_at) VALUES ('${RUN}', '${SLICE}', 'Chats', '{}', 'running', 1, 1);
  INSERT INTO step_dispatches (id, run_id, step_name, step_type, attempt, runner_kind, model_id, workflow_slug, workflow_kind, outcome,
      cost_usd, active_ms, state, verdict, created_at, updated_at, ended_at)
    VALUES ('d1', '${RUN}', 'build', 'agent', 1, 'claude', 'opus', 'feature', 'delivery', 'succeeded', 0.5, 1000, 'done', NULL, 10, 20, 20),
      ('d0', '${RUN}', 'review', 'review', 1, NULL, NULL, 'feature', 'delivery', 'succeeded', 0, 0, 'done', NULL, 22, 24, 24),
      ('d2', '${RUN}', 'review', 'review', 2, NULL, NULL, 'feature', 'delivery', NULL, 0, 0, 'running', 'approve', 25, 25, NULL);
  UPDATE step_dispatches SET worker_id = 'w1', effort = 'high', input_tokens = 120, output_tokens = 30, cache_read_tokens = 10, cache_write_tokens = 5, thought_tokens = 2,
    telemetry_quality = 'partial',
    config_json = '{"handoff":{"kind":"plan","tokens":9,"preview":"Do the build","fromStep":null,"inlineText":"Do the build in full"}}' WHERE id = 'd1';
  INSERT INTO check_runs (id, slice_id, dispatch_id, acceptance_check_id, command, outcome, passed, failed, created_at)
    VALUES (1, '${SLICE}', 'd1', 1, 'npm test', 'passed', 3, 0, 15);
  UPDATE step_dispatches SET head_commit = 'b1d0c0de' WHERE id = 'd1';
  INSERT INTO sessions (id, agent_name, runner_kind, dispatch_id, state, created_at, updated_at) VALUES
    ('sess-build', 'builder', 'claude', 'd1', 'ended', 11, 20), ('sess-review-1', 'reviewer', 'codex', 'd0', 'ended', 23, 24),
    ('sess-review-2', 'reviewer', 'claude', 'd2', 'active', 26, 26);`;

test('migration 005 adds the settings columns and the release and run indexes, with no orphans and no table scans', () => {
  const { conn } = engineOf();
  const columns = (conn.db.prepare("SELECT name FROM pragma_table_info('project_settings')").all() as { name: string }[]).map((row) => row.name);
  expect(columns).toEqual(expect.arrayContaining(['release_by_itself', 'merge_pull_requests']));
  expect(conn.db.prepare("SELECT strict FROM pragma_table_list WHERE name = 'project_settings'").get()).toEqual({ strict: 1 });
  expect(() => conn.db.exec('UPDATE project_settings SET release_by_itself = 2')).toThrow(/CHECK/);
  expect(conn.db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
  // The index each list reads its rows through; every other statement is proved by the budget test below.
  const plan = (sql: string): string => (conn.db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all() as { parent: number; detail: string }[])
    .flatMap((row) => (row.parent === 0 ? [row.detail] : [])).join('\n');
  for (const [sql, index] of [[RELEASES.open, 'releases_open'], [RELEASES.shipped, 'releases_recent'], [RUNS.all, 'runs_created'], [RUNS.running, 'runs_open'],
    [RUNS.session, 'runs_session'], [RUNS.slice, 'runs_slice'], [RUNS.one, 'sqlite_autoindex_runs_1']] as const) {
    expect(plan(sql), index).toContain(index);
    expect(plan(sql), index).not.toMatch(/^SCAN \w+$|TEMP B-TREE FOR ORDER BY/m);
  }
  const fullPlan = (sql: string): string => (conn.db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all() as { detail: string }[])
    .map((row) => row.detail).join('\n');
  for (const [sql, index] of [[RELEASES.open, 'releases_open'], [RELEASES.shipped, 'releases_recent']] as const) {
    const details = fullPlan(sql);
    expect(details, index).toContain('runs_release');
    expect(details, index).not.toMatch(/^SCAN (?:runs|step_dispatches|[ndu])(?: |$)/m);
  }
  expect(plan('SELECT 1 FROM runs WHERE lead_session_id = ?')).toContain('runs_session');
  expect((conn.db.prepare("SELECT name FROM pragma_index_list('runs')").all() as { name: string }[]).map((row) => row.name)).not.toContain('runs_lead_session');
});

test('release.pullRequests settles open pull requests GitHub merged or closed, roadmap.get and the plan view carry the PR and branch fields, and release.settings only probes GitHub', async () => {
  const { root, repo, cleanup } = tempRepo();
  made.push({ remove: cleanup });
  addOrigin(root, repo);
  const engine = engineOf();
  engine.conn.db.exec(`${SEED};
    UPDATE slices SET delivery_branch = 'relay/chats', pr_number = 11, pr_url = 'u11', pr_state = 'open' WHERE id = '${SLICE}';
    UPDATE slices SET pr_number = 12, pr_url = 'u12', pr_state = 'open' WHERE id = '${SPARE}';
    UPDATE milestones SET branch_name = 'relay/milestone-m1', pr_number = 13, pr_url = 'u13', pr_state = 'open' WHERE id = 'm1'`);
  const headRefOid = sh(repo, 'rev-parse', 'main');
  const row = (number: number, state: string) => ({
    number, url: `u${number}`, state, headRefName: number === 11 ? 'relay/chats' : `h${number}`, headRefOid,
    baseRefName: 'main', mergeCommit: state === 'MERGED' ? { oid: headRefOid } : null,
  });
  let listed: Awaited<ReturnType<RunCommand>> = { ok: true, stdout: JSON.stringify([row(11, 'MERGED'), row(12, 'CLOSED'), row(13, 'OPEN')]) };
  const github = fakeGitHub((args) => (args === 'auth status' ? { ok: true, stdout: '' }
    : args.startsWith('pr list --state open') ? { ok: true, stdout: '[]' } : args.startsWith('pr list --state all') ? listed : undefined));
  const merged: unknown[] = [];
  const handlers = settingsHandlers(engine.conn, repo, github.run, undefined, process.env, testWorktrees(engine.conn, root, repo), (found) => merged.push(found));
  await engine.session.receive({ type: 'view.sub', subId: 'plan', view: { name: 'plan', projectId: 'p1' } });
  const delivery = (plan: RpcOutput<'roadmap.get'>) => plan.milestones.map(({ branchName, prNumber, prUrl, prState, slices }) => ({
    branchName, prNumber, prUrl, prState,
    slices: slices.map(({ deliveryBranch, prNumber: number, prState: state, landedBranch }) => ({ deliveryBranch, prNumber: number, prState: state, landedBranch })),
  }));
  expect(delivery(await rpc(engine, 'roadmap.get', {}))).toEqual([{ branchName: 'relay/milestone-m1', prNumber: 13, prUrl: 'u13', prState: 'open', slices: [
    { deliveryBranch: 'relay/chats', prNumber: 11, prState: 'open', landedBranch: undefined },
    { deliveryBranch: undefined, prNumber: 12, prState: 'open', landedBranch: undefined },
  ] }]);

  // Choosing pull requests checks GitHub can open them, but settles none of them.
  await handlers['release.settings']({ op: 'set', changes: { deliveryMode: 'pull_request' } });
  expect(github.calls.filter((call) => call.includes('--state all'))).toEqual([]);
  // A mode given beside the older alias wins, so no GitHub check refuses it.
  const calls = github.calls.length;
  expect((await handlers['release.settings']({ op: 'set', changes: { deliveryMode: 'direct', pullRequests: true } })).settings).toMatchObject({ deliveryMode: 'direct' });
  expect(github.calls.length).toBe(calls);

  expect(await handlers['release.pullRequests']({})).toEqual({ canOpen: true, reason: null, open: [] });
  expect(engine.conn.prepare('SELECT id, pr_state AS state, landed_branch AS landed FROM slices ORDER BY position').all()).toEqual([
    { id: SLICE, state: 'merged', landed: 'main' }, { id: SPARE, state: 'closed', landed: null },
  ]);
  expect(merged).toEqual([{ sliceIds: [SLICE], milestoneIds: [] }]);
  await settle();
  expect(delivery(patches(engine.sent, 'plan').at(-1) as RpcOutput<'roadmap.get'>)[0]?.slices).toEqual([
    { deliveryBranch: 'relay/chats', prNumber: 11, prState: 'merged', landedBranch: 'main' },
    { deliveryBranch: undefined, prNumber: 12, prState: 'closed', landedBranch: undefined },
  ]);

  // Even without a saved push, a local merge alone cannot identify the tracked head.
  engine.conn.db.exec(`UPDATE slices SET pr_state = 'open' WHERE id = '${SLICE}'`);
  for (const proof of [{ headRefName: 'h11' }, { headRefOid: undefined }]) {
    listed = { ok: true, stdout: JSON.stringify([{ ...row(11, 'MERGED'), ...proof }, row(13, 'OPEN')]) };
    expect((await handlers['release.pullRequests']({})).reason).toContain('Pull request #11 is merged on GitHub, but');
    expect(engine.conn.prepare('SELECT pr_state FROM slices WHERE id = ?').get(SLICE)).toEqual({ pr_state: 'open' });
  }

  // One merged on GitHub whose commits the local target does not hold says why it still shows as open.
  listed = { ok: true, stdout: JSON.stringify([{ ...row(11, 'MERGED'), mergeCommit: { oid: 'f'.repeat(40) } }]) };
  expect((await handlers['release.pullRequests']({})).reason).toBe('Pull request #11 is merged on GitHub, but local main does not hold its merge commit yet');

  // Under direct delivery with nothing of Relay's waiting, a commit merged on GitHub from elsewhere still reaches the local target.
  engine.conn.db.exec("UPDATE slices SET pr_state = 'merged'; UPDATE milestones SET pr_state = 'merged'");
  const before = sh(repo, 'rev-parse', 'main');
  const ahead = commit(repo, { 'outside.txt': 'merged on GitHub\n' });
  sh(repo, 'push', '--quiet', 'origin', 'main');
  sh(repo, 'reset', '--hard', '--quiet', before);
  expect(await handlers['release.pullRequests']({})).toEqual({ canOpen: true, reason: null, open: [] });
  expect(sh(repo, 'rev-parse', 'main')).toBe(ahead);
  engine.conn.db.exec(`UPDATE slices SET pr_state = 'open' WHERE id = '${SLICE}'`);

  // A sync GitHub refuses still reports the standing, with why it could not settle.
  listed = { ok: false, reason: 'offline' };
  expect(await handlers['release.pullRequests']({})).toEqual({ canOpen: true, reason: 'offline', open: [] });
});

test('pipeline.tests set keeps an ordered list of folder checks, answers the legacy command only for one root check, and refuses a clash, a missing folder and a symlink out of the repository', async () => {
  const { repo, cleanup } = tempRepo();
  made.push({ remove: cleanup });
  const outside = mkdtempSync(join(tmpdir(), 'relay-outside-'));
  made.push({ remove: () => rmSync(outside, { recursive: true, force: true }) });
  mkdirSync(join(repo, 'game'));
  mkdirSync(join(repo, 'ticket fetcher'));
  symlinkSync(outside, join(repo, 'escape'));
  writeFileSync(join(repo, 'plain'), '');
  writeFileSync(join(repo, 'ticket fetcher', 'package.json'), JSON.stringify({ scripts: { test: 'vitest run' } }));
  const engine = testEngine({}, undefined, undefined, undefined, repo);
  made.push(engine);

  const checks = [{ cwd: './game/', command: ' npm run lint ' }, { cwd: 'ticket fetcher', command: 'npm test' }];
  expect(await rpc(engine, 'pipeline.tests', { op: 'set', checks })).toEqual({
    checks: [{ cwd: 'game', command: 'npm run lint' }, { cwd: 'ticket fetcher', command: 'npm test' }], command: null, standing: 'unknown',
    parallel: { enabled: true, collisions: 0 },
  });
  await expect(rpc(engine, 'pipeline.tests', { op: 'set', checks, command: 'true' })).rejects.toThrow('Provide either checks or command, not both');
  await expect(rpc(engine, 'pipeline.tests', { op: 'set' })).rejects.toThrow('Provide checks or command');
  await expect(rpc(engine, 'pipeline.tests', { op: 'set', checks: [{ cwd: 'nowhere', command: 'true' }] })).rejects.toThrow('Check folder "nowhere" does not exist');
  await expect(rpc(engine, 'pipeline.tests', { op: 'set', checks: [{ cwd: 'plain', command: 'true' }] })).rejects.toThrow('Check folder "plain" is not a folder');
  await expect(rpc(engine, 'pipeline.tests', { op: 'set', checks: [{ cwd: 'escape', command: 'true' }] })).rejects.toThrow('Check folder "escape" resolves outside the repository');
  await expect(rpc(engine, 'pipeline.tests', { op: 'set', checks: [{ cwd: '../x', command: 'true' }] })).rejects.toThrow('cannot leave the repository');
  await expect(rpc(engine, 'pipeline.tests', { op: 'set', checks: [{ command: 'true' }, { cwd: '.', command: 'true' }] })).rejects.toThrow('is listed twice');
  expect(engine.conn.prepare('SELECT count(*) AS n FROM project_checks').get()).toEqual({ n: 2 }); // every refusal left the saved checks alone

  expect(await rpc(engine, 'pipeline.tests', { op: 'set', command: 'npm test' })).toMatchObject({ checks: [{ cwd: '.', command: 'npm test' }], command: 'npm test' });
  expect(await rpc(engine, 'pipeline.tests', { op: 'set', command: null })).toMatchObject({ checks: [], command: null });
  expect(await rpc(engine, 'pipeline.tests', { op: 'set', command: 'true' })).toMatchObject({ command: 'true' });
  expect(await rpc(engine, 'pipeline.tests', { op: 'set', checks: [] })).toMatchObject({ checks: [], command: null });
});

test('pipeline.tests run waits for a test lease, runs contained by its budget, keeps its telemetry and gives the lease back', async () => {
  vi.stubEnv('RELAY_CPU_BUDGET', undefined);
  const { repo, cleanup } = tempRepo();
  made.push({ remove: cleanup });
  const engine = testEngine({}, undefined, undefined, undefined, repo);
  made.push(engine);
  const asked: string[] = [];
  const leases: LeaseClient = {
    requestLease: (kind) => {
      asked.push(`request:${kind}`);
      return Promise.resolve({ granted: true, leaseId: 'test:1', resourceBudget: { cpuCores: 2, nice: 0, hostLoad1m: 0.5, hostCpuPercent: 5, pressure: 'normal' } });
    },
    renewLease: () => Promise.resolve('granted'),
    releaseLease: (leaseId) => void asked.push(`release:${leaseId}`),
  };
  const handlers = settingsHandlers(engine.conn, repo, undefined, { blobs: engine.blobs, now: () => 42, lease: leasedBy(leases, 'test') });
  await handlers['pipeline.tests']({ op: 'set', command: 'test "$RELAY_CPU_BUDGET" = 2 && test "$JEST_WORKERS" = 2' });
  expect(await handlers['pipeline.tests']({ op: 'run' })).toMatchObject({ standing: 'passing' });
  expect(asked).toEqual(['request:test', 'release:test:1']);
  const row = engine.conn.prepare(`SELECT outcome, lease_wait_ms AS wait, cpu_budget AS budget, cpu_ms AS cpu, peak_procs AS procs, host_load_before AS load
    FROM check_runs`).get() as Record<string, unknown>;
  expect(row).toMatchObject({ outcome: 'passed', budget: 2 });
  expect(row.wait).toBeGreaterThanOrEqual(0);
  if (process.platform === 'linux') expect(row.load).not.toBeNull();

  const refused = settingsHandlers(engine.conn, repo, undefined, {
    blobs: engine.blobs, lease: leasedBy({ ...leases, requestLease: () => Promise.resolve({ granted: false, reason: 'wait_timeout' }) }, 'test'),
  });
  await expect(refused['pipeline.tests']({ op: 'run' })).rejects.toThrow('Could not acquire test lease (wait_timeout)');
  vi.unstubAllEnvs();
});
});

describe('work-rail', () => {
const made: ReturnType<typeof testEngine>[] = [];
afterEach(async () => {
  for (const engine of made.splice(0)) await engine.remove();
});

const slice = (n: number) => `00000000-0000-4000-8001-${String(n).padStart(12, '0')}` as SliceId;
const [M1, M2] = [1, 2].map((n) => `00000000-0000-4000-8003-${String(n).padStart(12, '0')}` as MilestoneId) as [MilestoneId, MilestoneId];

const ids = (list: readonly { sliceId: SliceId }[]): SliceId[] => list.map((row) => row.sliceId);

interface Row { n: number; state: string; updatedAt: number; queuedSeq?: number; hold?: string; milestone?: MilestoneId | null }

function engineWith(rows: readonly Row[]): ReturnType<typeof testEngine> {
  const engine = testEngine();
  made.push(engine);
  engine.conn.db.exec(`INSERT INTO milestones (id, code, title, position, created_at, updated_at) VALUES
    ('${M1}', 'M1', 'Rail', 1, 1, 1), ('${M2}', NULL, 'Later', 2, 1, 1);`);
  const insert = engine.conn.db.prepare(`INSERT INTO slices (id, milestone_id, title, position, state, workflow_slug, queued_seq,
    hold_code, hold_message, hold_since, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 'feature', ?, ?, ?, ?, 1, ?)`);
  engine.conn.db.exec('BEGIN');
  for (const { n, state, updatedAt, queuedSeq, hold, milestone } of rows) {
    insert.run(slice(n), milestone === undefined ? M1 : milestone, `Slice ${n}`, n, state, queuedSeq ?? null, hold ?? null, hold ? 'held' : null, hold ? 5 : null, updatedAt);
  }
  engine.conn.db.exec('COMMIT');
  return engine;
}

test('the rail lists running and held slices, the queue in queue order and no finished one, each with its milestone', () => {
  const engine = engineWith([
    { n: 1, state: 'active', updatedAt: 30 },
    { n: 2, state: 'active', updatedAt: 20, hold: 'waiting_owner', milestone: M2 },
    { n: 3, state: 'queued', updatedAt: 10, hold: 'stopped' },
    { n: 4, state: 'planned', updatedAt: 40, hold: 'stopped' },
    { n: 5, state: 'planned', updatedAt: 50 },
    { n: 6, state: 'queued', updatedAt: 60, queuedSeq: 2 },
    { n: 7, state: 'queued', updatedAt: 70, queuedSeq: 1 },
    ...[8, 9, 10, 11, 12].map((n) => ({ n, state: n % 2 ? 'completed' : 'released', updatedAt: n })),
  ]);
  const rail = workRailSource(engine.conn).load();
  expect(ids(rail.active)).toEqual([slice(3), slice(2), slice(1), slice(4)]);
  expect(rail.queued.map(row => row.sliceCode)).toEqual(['M1-6', 'M1-5']);
  expect(ids(rail.queued)).toEqual([slice(7), slice(6)]);
  expect(rail.active[1]).toEqual({
    sliceId: slice(2), milestoneId: M2, milestoneCode: null, milestoneTitle: 'Later', title: 'Slice 2', state: 'active',
    hold: { code: 'waiting_owner', reason: 'held', since: 5 }, nextRetryAt: null, currentStep: null, workflowSlug: 'feature', queuedSeq: null, updatedAt: 20, runStartedAt: 20,
  });
});

test('at 100x history the rail loads in 5 indexed statements under 5 ms, at most 50 queued and no finished slice read', async () => {
  const rows: Row[] = Array.from({ length: 10_000 }, (_, i) => {
    const n = i + 1;
    if (n <= 3) return { n, state: 'active', updatedAt: n };
    if (n <= 200) return { n, state: 'queued', updatedAt: n, queuedSeq: n };
    if (n <= 2_000) return { n, state: 'planned', updatedAt: n };
    return { n, state: n % 2 ? 'completed' : 'released', updatedAt: n };
  });
  const engine = engineWith(rows);
  const allowScans = {
    g: 'only open releases, through the partial index releases_open',
    r: 'only open runs (runs_open) and the finished arm walking runs_playbook_recent in order, stopping at its LIMIT (asserted in the playbook test)',
  };
  const statements: string[] = [];
  const rail = await withinBudget(engine.conn.db, { maxQueries: 5, allowScans }, (db) => workRailSource({
    prepare: (sql) => {
      statements.push(sql);
      return db.prepare(sql);
    },
  }).load());
  const plan = statements.flatMap((sql) => (engine.conn.db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all() as { detail: string }[]).map((row) => row.detail));
  expect(plan.filter((detail) => /^SCAN s\b/.test(detail))).toEqual([]);
  expect(plan.filter((detail) => detail.includes('TEMP B-TREE'))).toEqual([]);
  expect(plan.filter((detail) => /^SCAN (ahead|pr|pipeline_runtime)\b/.test(detail))).toEqual([]);
  // 197 slices are queued: 50 are listed and the total says so.
  expect([rail.active.length, rail.queued.length, rail.queuedTotal]).toEqual([3, 50, 197]);

  const source = workRailSource(engine.conn);
  let best = Infinity;
  for (let run = 0; run < 5; run++) {
    const started = performance.now();
    source.load();
    best = Math.min(best, performance.now() - started);
  }
  expect(best).toBeLessThan(5);
});
});
