import { DEFAULT_WORKFLOW_TEMPLATES, viewPatch, type EngineToServer, type MilestoneId, type SliceId, type ViewPatch } from '@relay-v3/contract';
import { withinBudget } from '@relay-v3/storage/testing';
import { afterEach, expect, test } from 'vitest';
import { legacyCheckedTemplate } from '../pipeline/fixture';
import { testEngine } from './fixture';
import type { Changes } from './hub';
import { planSource, quickTasksSource } from './plan';
import { roadmapScopeSource } from './roadmap-scope';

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
