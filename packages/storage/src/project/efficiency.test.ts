import { withinBudget } from '@relay-v3/storage/testing';
import type { DatabaseSync } from 'node:sqlite';
import { expect, test } from 'vitest';
import { plainConnection } from '../global/fixture';
import { EfficiencyStore } from '../index';
import { migratedProjectDb } from './fixture';

const DAY = 24 * 60 * 60 * 1000;
const NOW = 100 * DAY;

/** One dispatch to seed; each field left out takes its value from `FIRST_PASS_BUILD`. */
interface Dispatch {
  id: string;
  /** Its own run unless given. */
  run?: string;
  workflow?: [slug: string, kind: string];
  step?: string;
  stepType?: 'agent' | 'review' | 'repair' | 'command' | 'merge';
  route?: [runner: string, model: string, effort: string | null];
  attempt?: number;
  /** The parallel round this dispatch ran as a side-by-side lane of, tagged as the engine tags it in `config_json`. */
  lane?: string;
  outcome?: string;
  repair?: 0 | 1;
  /** input, cache read, cache write */
  tokens?: [number, number, number];
  telemetry?: 'full' | 'partial';
  cost?: number;
  /** NULL for a dispatch costed before 017 stamped its source. */
  source?: 'reported' | 'estimated' | 'mixed' | null;
  activeMs?: number;
  createdAt?: number;
  /** Finished a millisecond after it was created; false leaves it running. */
  ended?: boolean;
  heartbeatAt?: number | null;
}

const FIRST_PASS_BUILD: Required<Omit<Dispatch, 'id' | 'run' | 'createdAt' | 'lane'>> = {
  workflow: ['feature', 'delivery'], step: 'build', stepType: 'agent', route: ['claude', 'opus', 'high'], attempt: 1, outcome: 'succeeded', repair: 0,
  tokens: [0, 0, 0], telemetry: 'full', cost: 1, source: null, activeMs: 1000, ended: true, heartbeatAt: null,
};

/** A project with the dispatches given, created a day before `NOW` unless they say otherwise. */
function projectWith(dispatches: Dispatch[]): DatabaseSync {
  const db = migratedProjectDb();
  const addRun = db.prepare("INSERT OR IGNORE INTO runs (id, objective, pipeline_json, state, created_at, updated_at) VALUES (?, 'Build', '[]', 'active', 1, 1)");
  const insert = db.prepare(`INSERT INTO step_dispatches (id, run_id, step_name, step_type, attempt, workflow_slug, workflow_kind, slice_kind,
      runner_kind, model_id, effort, outcome, required_repair, input_tokens, cache_read_tokens, cache_write_tokens, telemetry_quality,
      cost_usd, cost_source, active_ms, state, created_at, updated_at, ended_at, last_heartbeat_at, config_json)
    VALUES (?, ?, ?, ?, ?, ?, ?, 'feature', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'done', ?, ?, ?, ?, ?)`);
  dispatches.forEach((given, n) => {
    const d = { ...FIRST_PASS_BUILD, run: `run-${given.id}`, createdAt: NOW - DAY + n, ...given };
    addRun.run(d.run);
    insert.run(d.id, d.run, d.step, d.stepType, d.attempt, ...d.workflow, ...d.route, d.outcome, d.repair, ...d.tokens, d.telemetry, d.cost, d.source,
      d.activeMs, d.createdAt, d.createdAt, d.ended ? d.createdAt + 1 : null, d.heartbeatAt,
      d.lane ? JSON.stringify({ round: d.lane, lane: 0, firstTry: true }) : '{}');
  });
  return db;
}

const rank = (db: DatabaseSync, filter?: Parameters<EfficiencyStore['stepRankings']>[0]) =>
  withinBudget(db, { maxQueries: 1 }, (counted) => new EfficiencyStore(plainConnection(counted), () => NOW).stepRankings(filter));

test('step rankings group by workflow, step, model and effort in one indexed query, with a cache hit rate over full telemetry or reported cache reads', async () => {
  const db = projectWith([
    { id: 'a', tokens: [100, 300, 100], cost: 2, source: 'estimated', activeMs: 1000 }, // first pass, 60% cache hits; priced by Relay
    { id: 'b', repair: 1, tokens: [0, 5000, 0], telemetry: 'partial', cost: 4, activeMs: 2000 }, // needed a repair; partial, but its cache reads count
    // a fallback that only ever ran a retry: no first-pass rate, ranked after rated models; partial with no cache reads: no cache rate
    { id: 'c', route: ['codex', 'gpt-5', null], attempt: 2, tokens: [100, 0, 0], telemetry: 'partial', cost: 1 },
    { id: 'd', attempt: 2 }, // a retry is never a first pass, nor counted against one
    { id: 'e', workflow: ['research', 'thinking'], step: 'answer' },
    { id: 'running', ended: false }, // not finished: not ranked
    { id: 'old', createdAt: NOW - 40 * DAY }, // outside the default 30-day window
  ]);

  const rows = await rank(db);
  expect(rows.map((row) => [row.workflowSlug, row.stepName, row.runner, row.model, row.dispatches])).toEqual([
    ['feature', 'build', 'claude', 'opus', 3],
    ['feature', 'build', 'codex', 'gpt-5', 1],
    ['research', 'answer', 'claude', 'opus', 1],
  ]);
  expect(rows[0]).toEqual({
    workflowSlug: 'feature', workflowKind: 'delivery', stepType: 'agent', stepName: 'build', runner: 'claude', model: 'opus', effort: 'high', speed: null,
    firstAttemptCount: 2, firstAttemptCostUsd: 6, firstAttemptActiveMs: 3000, firstAttemptTokens: 5500, reworkTokens: 0,
    dispatches: 3, firstPassCount: 1, firstPassRate: 1 / 2, finalPassRate: 1 / 2, repairCount: 1, repairRate: 1 / 3,
    totalCostUsd: 7, avgCostUsd: 7 / 3, reportedCostUsd: 5, estimatedCostUsd: 2, costSource: 'mixed',
    effectiveCostUsd: 3, reworkCostUsd: 0, reworkActiveMs: 0, totalActiveMs: 4000, avgActiveMs: 1333,
    inputTokens: 100, outputTokens: 0, cacheReadTokens: 5300, cacheWriteTokens: 100, cacheHitRate: 5300 / 5500,
  });
  // Dollars costed before 017 stamped a source were the runner's own; retry-only routes have no first-pass or effective rate.
  expect(rows[1]).toMatchObject({ effort: null, firstPassRate: null, finalPassRate: null, effectiveCostUsd: null, reworkCostUsd: 0, reworkActiveMs: 0, cacheHitRate: null, reportedCostUsd: 1, estimatedCostUsd: 0, costSource: 'reported' });

  // Every filter, alone or together, stays one indexed query.
  expect((await rank(db, { workflowKind: 'thinking' })).map((row) => row.workflowSlug)).toEqual(['research']);
  expect(await rank(db, { workflowSlug: 'feature', stepName: 'build', sliceKind: 'feature' })).toHaveLength(2);
  expect(await rank(db, { workflowSlug: 'feature', stepName: 'review' })).toEqual([]);
  expect(await rank(db, { since: 0 })).toHaveLength(3); // the old dispatch joins its group
  expect((await rank(db, { since: 0 }))[0]?.dispatches).toBe(4);
  db.close();
});

test('the watchdog finds running dispatches gone quiet, and run measures add up a run, each in one indexed query', async () => {
  const cutOff = NOW - 60_000;
  const db = projectWith([
    { id: 'quiet', run: 'r1', step: 'review', ended: false, heartbeatAt: cutOff - 1 },
    { id: 'alive', ended: false, heartbeatAt: cutOff + 1 },
    { id: 'never-beat', ended: false, createdAt: cutOff - 5 },
    { id: 'just-started', ended: false, createdAt: cutOff + 5 },
    { id: 'finished', run: 'r1', heartbeatAt: cutOff - 1_000, cost: 0.5, activeMs: 300, tokens: [10, 20, 5] },
  ]);
  // Thinking tokens sit inside output tokens, so they add nothing to a run's total.
  db.exec("UPDATE step_dispatches SET output_tokens = 7, thought_tokens = 4 WHERE id = 'finished'");

  const stale = await withinBudget(db, { maxQueries: 1 }, (counted) => new EfficiencyStore(plainConnection(counted)).findStaleDispatches(cutOff));
  expect(stale).toEqual([
    { id: 'quiet', runId: 'r1', createdAt: NOW - DAY, lastHeartbeatAt: cutOff - 1 },
    { id: 'never-beat', runId: 'run-never-beat', createdAt: cutOff - 5, lastHeartbeatAt: null },
  ]);

  const measures = (runId: string) => withinBudget(db, { maxQueries: 1 }, (counted) => new EfficiencyStore(plainConnection(counted)).runMeasures(runId));
  expect(await measures('r1')).toEqual({ activeMs: 1300, waitMs: 0, heldMs: 0, tokens: 42, costUsd: 1.5 });
  expect(await measures('missing')).toEqual({ activeMs: 0, waitMs: 0, heldMs: 0, tokens: 0, costUsd: 0 });
  db.close();
});

test('a dispatch costs each turn on its own: reported dollars stay, unreported turns are estimated, unpriced models stay uncosted', async () => {
  const db = migratedProjectDb();
  db.exec(`INSERT INTO runs (id, objective, pipeline_json, state, created_at, updated_at) VALUES ('r', 'Build', '[]', 'active', 1, 1);
    INSERT INTO step_dispatches (id, run_id, step_name, step_type, state, created_at, updated_at)
      VALUES ('mixed', 'r', 'build', 'agent', 'done', 1, 1), ('unpriced', 'r', 'review', 'agent', 'done', 1, 1), ('none', 'r', 'plan', 'agent', 'done', 1, 1);
    INSERT INTO sessions (id, agent_name, runner_kind, state, created_at, updated_at) VALUES ('s', 'Coder', 'agy', 'open', 1, 1);
    INSERT INTO turns (session_id, dispatch_id, ordinal, source, state, created_at, model_id, input_tokens, cost_usd, cost_source, telemetry_quality) VALUES
      ('s', 'mixed', 1, 'task', 'done', 1, 'gemini-4-neon', 1000, 0.5, 'reported', 'full'),
      ('s', 'mixed', 2, 'task', 'done', 1, 'gemini-4-neon', 1000000, 7, 'estimated', 'partial'),
      ('s', 'unpriced', 3, 'task', 'done', 1, 'gemini-4-neon', 1000000, 0, NULL, 'full');`);
  const telemetry = (id: string) =>
    withinBudget(db, { maxQueries: 1 }, (counted) => new EfficiencyStore(plainConnection(counted)).dispatchTelemetry(id));

  const mixed = await telemetry('mixed');
  expect(mixed).toMatchObject({ turnCount: 2, inputTokens: 1_001_000, costSource: 'mixed', telemetryQuality: 'partial' });
  // The saved $7 stands, though today's price for those tokens is $3.
  expect(mixed.costUsd).toBeCloseTo(7.5, 9);
  expect(await telemetry('unpriced')).toMatchObject({ turnCount: 1, costUsd: 0, costSource: null });
  expect(await telemetry('none')).toMatchObject({ turnCount: 0, costUsd: 0, costSource: null, telemetryQuality: null });
});

test('step rankings compute effectiveCostUsd, finalPassRate, reworkCostUsd and reworkActiveMs from run sequences', async () => {
  const db = projectWith([
    // Run 1: build passes first time ($1.00).
    { id: 'r1-b1', run: 'r1', route: ['claude', 'opus', 'high'], cost: 1, source: 'reported', activeMs: 1000, createdAt: NOW - DAY + 1 },
    // Run 2: build needs repair ($0.50), then repair runs ($0.40, 2000ms) and succeeds.
    { id: 'r2-b1', run: 'r2', route: ['claude', 'opus', 'high'], repair: 1, cost: 0.5, source: 'reported', activeMs: 1000, createdAt: NOW - DAY + 10 },
    { id: 'r2-fix', run: 'r2', step: 'repair', stepType: 'repair', route: ['codex', 'gpt-5', null], cost: 0.4, source: 'estimated', activeMs: 2000, createdAt: NOW - DAY + 20 },
    // Run 3: review needs repair ($0.20), repair runs ($0.30, 1500ms), re-review succeeds ($0.25, 800ms).
    { id: 'r3-rev1', run: 'r3', step: 'review', stepType: 'review', route: ['agy', 'gemini', null], repair: 1, tokens: [10, 20, 1], cost: 0.2, source: 'estimated', activeMs: 500, createdAt: NOW - DAY + 30 },
    { id: 'r3-fix', run: 'r3', step: 'repair', stepType: 'repair', route: ['codex', 'gpt-5', null], cost: 0.3, source: 'estimated', activeMs: 1500, createdAt: NOW - DAY + 30 },
    { id: 'r3-rev2', run: 'r3', step: 'review', stepType: 'review', route: ['agy', 'gemini', null], attempt: 2, tokens: [12, 30, 2], cost: 0.25, source: 'estimated', activeMs: 800, createdAt: NOW - DAY + 50 },
    // Run 4: unpriced build failed with no repair.
    { id: 'r4-b1', run: 'r4', route: ['codex', 'unpriced', null], outcome: 'failed', cost: 0, source: null, activeMs: 900, createdAt: NOW - DAY + 60 },
  ]);

  const rows = await rank(db);
  const byKey = new Map(rows.map((r) => [`${r.stepName}:${r.model}`, r]));
  expect(byKey.get('build:opus')).toMatchObject({
    dispatches: 2, firstPassRate: 0.5, finalPassRate: 1, avgCostUsd: 0.75,
    effectiveCostUsd: 0.95, reworkCostUsd: 0.4, reworkActiveMs: 2000,
  });
  expect(byKey.get('review:gemini')).toMatchObject({
    dispatches: 2, firstPassRate: 0, finalPassRate: 1, avgCostUsd: 0.225,
    firstAttemptCount: 1, firstAttemptCostUsd: 0.2, firstAttemptActiveMs: 500, firstAttemptTokens: 31, reworkTokens: 44,
    effectiveCostUsd: 0.75, reworkCostUsd: 0.55, reworkActiveMs: 2300,
  });
  expect(byKey.get('build:unpriced')).toMatchObject({
    dispatches: 1, firstPassRate: 0, finalPassRate: 0, effectiveCostUsd: null, reworkCostUsd: 0, reworkActiveMs: 0,
  });
  db.close();
});

test('only the failing step owns its retry or repair, even with tied timestamps and later failures', async () => {
  const db = projectWith([
    { id: 'plan', run: 'r', step: 'plan', outcome: 'failed' },
    { id: 'build', run: 'r', outcome: 'failed' },
    { id: 'retry', run: 'r', attempt: 2, cost: 0.1, activeMs: 100 },
    { id: 'review', run: 'r', step: 'review', stepType: 'review', repair: 1, createdAt: NOW - 1 },
    { id: 'repair', run: 'r', step: 'repair', stepType: 'repair', cost: 0.4, activeMs: 400, createdAt: NOW - 1 },
    { id: 'later', run: 'r', step: 'review', stepType: 'review', attempt: 2, createdAt: NOW },
  ]);
  const rows = await rank(db, { until: NOW });
  const step = (name: string) => rows.find((row) => row.stepName === name);
  expect(step('plan')).toMatchObject({ finalPassRate: 0, reworkCostUsd: 0 });
  expect(step('build')).toMatchObject({ finalPassRate: 1, effectiveCostUsd: 1.1, reworkCostUsd: 0.1, reworkActiveMs: 100 });
  expect(step('review')).toMatchObject({ finalPassRate: 0, effectiveCostUsd: 1.4, reworkCostUsd: 0.4, reworkActiveMs: 400 });
  expect(rows.reduce((sum, row) => sum + row.reworkCostUsd, 0)).toBe(0.5);
  db.close();
});

test('side-by-side lanes of a first round are first tries with no rework; a later round after a repair is rework', async () => {
  const untagged = ['a', 'b', 'c'].map((id, n): Dispatch => ({ id, run: 'one', step: 'review', stepType: 'review', route: ['claude', `m${n}`, null], attempt: n + 1 }));
  const lanes = untagged.map((lane): Dispatch => ({ ...lane, lane: 'r1' }));
  const rows = await rank(projectWith(lanes.map((lane) => (lane.id === 'b' ? { ...lane, outcome: 'failed' } : lane))));
  expect(rows.map((row) => [row.model, row.firstAttemptCount, row.reworkCostUsd, row.finalPassRate]).sort()).toEqual([['m0', 1, 0, 1], ['m1', 1, 0, 0], ['m2', 1, 0, 1]]);
  expect(rows.find((row) => row.model === 'm1')?.firstPassRate).toBe(0);
  // Legacy: the same shape without the tag still counts attempts 2 and 3 as retries.
  const legacy = await rank(projectWith(untagged));
  expect(legacy.reduce((n, row) => n + row.firstAttemptCount, 0)).toBe(1);

  // Two lanes ask for changes, a repair runs, and round 2 re-reviews: round 2 is rework owned by round 1, never a first try.
  const round1 = lanes.slice(0, 2).map((lane): Dispatch => ({ ...lane, run: 'two', repair: 1 }));
  const fix: Dispatch = { id: 'fix', run: 'two', step: 'repair', stepType: 'repair', attempt: 3 };
  const round2 = round1.map((lane, n): Dispatch => ({ ...lane, id: `${lane.id}2`, attempt: n + 4, repair: 0, lane: 'r2' }));
  const rounds = (await rank(projectWith([...round1, fix, ...round2]))).filter((row) => row.stepName === 'review');
  expect(rounds.map((row) => [row.model, row.dispatches, row.firstAttemptCount, row.reworkCostUsd, row.finalPassRate]).sort()).toEqual([['m0', 2, 1, 2, 1], ['m1', 2, 1, 2, 1]]);
});
