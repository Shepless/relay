// The window rollups of efficiency-breakdown.ts: what each answers on a small hand-built project (every category, cost
// source and wait kind once), and that each stays on its index within its query budget on 10,000 rows.
import { withinBudget } from '@relay-v3/storage/testing';
import type { DatabaseSync } from 'node:sqlite';
import { expect, test } from 'vitest';
import { plainConnection } from '../global/fixture';
import type { SqlConnection } from '../migrations/runner';
import { readFailureVerdictStats, readModelCacheStats, readSpendBreakdown, readTimeSplit } from './efficiency-breakdown';
import { migratedProjectDb } from './fixture';

const WINDOW = { since: 1_000, until: 2_000 };
const MILLION = 1_000_000;

/**
 * One of everything inside `WINDOW` (and a dispatch, a turn, a check and an event outside it, which no reader may count):
 *   delivery run `rd` of slice `s1`: build `d1` (reported $1, full cache telemetry), review `d2` (estimated $0.5, approve),
 *     repair `d3` (changes_needed, failed with a since-retired failure kind), the check `d4` and the merge `dm` (no model);
 *   playbook `rp`: `d5`, mixed: a turn that reported $0.5 beside one that did not, $3.5 in all;
 *   release run `rr`: `d6` (estimated $1);  worker run `rw` (no workflow): `d7`, never costed on a model Relay prices,
 *     and `d8`, never costed on one it does not;
 *   Lead chat turns (no dispatch): reported $0.2, estimated $7 (not what today's price list gives its million tokens),
 *     one never costed on its session's priced model, and one with no tokens.
 */
function smallProject(): DatabaseSync {
  const db = migratedProjectDb();
  /** A dispatch that started at 1500 and ended at 1600, with `columns` beside the ones every dispatch has. */
  const dispatch = (id: string, run: string, step: string, type: string, columns: Record<string, string | number>): string =>
    `INSERT INTO step_dispatches (id, run_id, step_name, step_type, state, created_at, updated_at, ended_at, ${Object.keys(columns).join(', ')})
      VALUES ('${id}', '${run}', '${step}', '${type}', 'ended', 1500, 1500, 1600, ${Object.values(columns).map((v) => (typeof v === 'string' ? `'${v}'` : v)).join(', ')});`;
  const delivery = { workflow_slug: 'feature', workflow_kind: 'delivery' };
  db.exec(`
    INSERT INTO milestones (id, title, position, created_at, updated_at) VALUES ('m1', 'M', 1, 1, 1);
    INSERT INTO slices (id, milestone_id, title, position, created_at, updated_at) VALUES ('s1', 'm1', 'One', 1, 1, 1), ('s2', 'm1', 'Two', 2, 1, 1);
    INSERT INTO runs (id, slice_id, objective, pipeline_json, state, workflow_slug, workflow_kind, created_at, updated_at) VALUES
      ('rd', 's1', 'Build', '[]', 'done', 'feature', 'delivery', 1, 1), ('rp', NULL, 'Think', '[]', 'done', 'research', 'thinking', 1, 1),
      ('rr', NULL, 'Release', '[]', 'done', 'release', 'release', 1, 1), ('rw', NULL, 'Work', '[]', 'done', NULL, NULL, 1, 1);
    INSERT INTO sessions (id, agent_name, runner_kind, model_id, state, created_at, updated_at) VALUES
      ('lead', 'Lead', 'agy', 'gemini-4-neon', 'open', 1, 1), ('ws', 'Worker', 'codex', NULL, 'open', 1, 1);
    ${dispatch('d1', 'rd', 'build', 'agent', { ...delivery, runner_kind: 'claude', model_id: 'opus', cost_usd: 1, cost_source: 'reported', telemetry_quality: 'full', active_ms: 100, wait_ms: 10, input_tokens: 400, cache_read_tokens: 500, cache_write_tokens: 100 })}
    ${dispatch('d2', 'rd', 'review', 'review', { ...delivery, runner_kind: 'agy', model_id: 'gemini-4-neon', cost_usd: 0.5, cost_source: 'estimated', verdict: 'approve', active_ms: 40, wait_ms: 5 })}
    ${dispatch('d3', 'rd', 'repair', 'repair', { ...delivery, runner_kind: 'claude', model_id: 'opus', verdict: 'changes_needed', failure_kind: 'tool_blocked_blank', active_ms: 60 })}
    ${dispatch('d4', 'rd', 'test', 'command', { ...delivery, failure_kind: 'tests_failed', active_ms: 900 })}
    ${dispatch('dm', 'rd', 'merge', 'merge', delivery)}
    ${dispatch('d5', 'rp', 'think', 'agent', { workflow_slug: 'research', workflow_kind: 'thinking', runner_kind: 'claude', model_id: 'opus', cost_usd: 3.5, cost_source: 'mixed', active_ms: 70 })}
    ${dispatch('d6', 'rr', 'ship', 'agent', { workflow_slug: 'release', workflow_kind: 'release', runner_kind: 'codex', model_id: 'gpt-5', cost_usd: 1, cost_source: 'estimated', output_tokens: 20, thought_tokens: 900_000 })}
    ${dispatch('d7', 'rw', 'task', 'agent', { runner_kind: 'agy', model_id: 'gemini-4-neon', input_tokens: MILLION, telemetry_quality: 'partial' })}
    ${dispatch('d8', 'rw', 'task2', 'agent', { runner_kind: 'agy', model_id: 'mystery-model', input_tokens: 5000 })}
    INSERT INTO step_dispatches (id, run_id, step_name, step_type, state, created_at, updated_at, ended_at, runner_kind, model_id, cost_usd, cost_source)
      VALUES ('old', 'rd', 'old', 'agent', 'ended', 999, 999, 999, 'claude', 'opus', 50, 'reported'), ('late', 'rd', 'late', 'agent', 'ended', 2000, 2000, 2000, 'claude', 'opus', 50, 'reported');
    INSERT INTO turns (session_id, dispatch_id, ordinal, source, state, created_at, cost_usd, cost_source, input_tokens) VALUES
      ('ws', 'd5', 1, 'agent', 'done', 1500, 0.5, 'reported', 10), ('ws', 'd5', 2, 'agent', 'done', 1500, 3, 'estimated', ${MILLION}),
      ('lead', NULL, 1, 'user', 'done', 1500, 0.2, 'reported', 100), ('lead', NULL, 2, 'user', 'done', 1500, 0, NULL, ${MILLION}),
      ('lead', NULL, 3, 'user', 'done', 1500, 0, NULL, 0), ('lead', NULL, 5, 'user', 'done', 1500, 7, 'estimated', ${MILLION}), ('lead', NULL, 4, 'user', 'done', 5000, 99, 'reported', 100);
    INSERT INTO check_runs (slice_id, dispatch_id, command, outcome, duration_ms, lease_wait_ms, created_at) VALUES
      ('s1', 'd4', 'npm test', 'passed', 1000, 30, 1500), ('s1', 'd4', 'npm test', 'failed', 500, NULL, 1500),
      ('s1', 'dm', 'npm test', 'passed', 700, 20, 1500), (NULL, NULL, 'npm test', 'passed', 300, 10, 1500),
      ('s1', 'd4', 'docs-scoped-check', 'passed', 9999, 9999, 1500), ('s1', 'd4', 'npm test', 'passed', 8888, 8888, 5000);
    INSERT INTO pipeline_events (slice_id, kind, to_state, at) VALUES
      ('s2', 'queued', 'queued', 500), ('s2', 'start', 'active', 600),
      ('s1', 'queued', 'queued', 1100), ('s1', 'start', 'active', 1400), ('s1', 'hold', 'active', 1500), ('s1', 'carry_on', 'active', 1800),
      ('s1', 'gate', 'active', 1900), ('s2', 'queued', 'queued', 1200);`);
  return db;
}

const rounded = <T extends object>(rows: readonly T[], keys: readonly (keyof T)[]): unknown[][] =>
  rows.map((row) => keys.map((key) => (typeof row[key] === 'number' ? Math.round((row[key] as number) * 1e6) / 1e6 : row[key])));

test('readSpendBreakdown() counts every category and sums saved dollars, split into reported and estimated', () => {
  const db = smallProject();
  const spend = readSpendBreakdown(plainConnection(db), WINDOW);

  // Reported: d1 $1, d5's turn $0.5, the chat turn $0.2. Estimated: d2 $0.5, d5's rest $3, d6 $1, the chat turn's saved $7.
  // Uncosted rows (d7, d8 and the neon chat turn) add no dollars, priced model or not.
  expect(rounded([spend], ['totalCostUsd', 'reportedCostUsd', 'estimatedCostUsd', 'costSource', 'uncostedTurns'])).toEqual([[13.2, 1.7, 11.5, 'mixed', 3]]);
  expect(spend).not.toHaveProperty('activeMs');
  expect(rounded(spend.categories, ['category', 'dispatches', 'turns', 'costUsd', 'reportedCostUsd', 'estimatedCostUsd', 'costSource'])).toEqual([
    ['lead_chat', 0, 4, 7.2, 0.2, 7, 'mixed'],
    ['playbook', 1, 2, 3.5, 0.5, 3, 'mixed'],
    ['delivery', 5, 0, 1.5, 1, 0.5, 'mixed'],
    ['release', 1, 0, 1, 0, 1, 'estimated'],
    ['worker', 2, 0, 0, 0, 0, 'unknown'],
  ]);
  expect(rounded(spend.phases, ['phase', 'dispatches', 'costUsd', 'costSource', 'activeMs'])).toEqual([
    ['lead_chat', 0, 7.2, 'mixed', 0], ['playbook', 1, 3.5, 'mixed', 70], ['build', 1, 1, 'reported', 100], ['release', 1, 1, 'estimated', 0],
    ['review', 1, 0.5, 'estimated', 40], ['merge', 1, 0, 'unknown', 0], ['repair', 1, 0, 'unknown', 60], ['test', 1, 0, 'unknown', 900],
    ['worker', 2, 0, 'unknown', 0],
  ]);
  // Only d1 reported its cache (full telemetry): 500 read of 400 + 500 + 100 prompt tokens. d7's partial telemetry read none.
  expect(spend.categories.find((row) => row.category === 'delivery')?.cacheHitRate).toBe(0.5);
  expect(spend.categories.find((row) => row.category === 'worker')?.cacheHitRate).toBeNull();
  db.close();
});

test('readTimeSplit() splits checks by phase, drops docs-scoped-check, and finds queue and hold waits in the events', () => {
  const db = smallProject();
  const split = readTimeSplit(plainConnection(db), WINDOW, 1_950);
  expect(split).toEqual({
    // Delivery dispatches with a model only: d1 + d2 + d3; the check, the merge, playbook, release and worker ones are not LLM time.
    llmActiveMs: 200, llmWaitMs: 15,
    initialCheckMs: 1_500, mergeRetestMs: 700, baselineCheckMs: 300, checkLeaseWaitMs: 60,
    // s1 queued 1100 → 1400 (300); s2 queued 1200 and still queued at now = 1950 (750); the 500 → 600 one began before the window.
    queueWaitMs: 1_050,
    // s1 held 1500 → 1800 (300) and again from 1900, still held at now (50). Every dispatch's `held_ms` is 0.
    holdWaitMs: 350,
    // s2 built until it was queued at 1200, then s1 from 1400 → 1500 and 1800 → 1900: one at a time, 400 ms in all.
    parallelism: { avgConcurrency: 1, peakConcurrency: 1, singleSlicePct: 100, depWaitMs: 0, readyWaitMs: 1_050, slicesBuilt: 2 },
  });
  // A wait still running stops at the window's end when that is earlier than now.
  expect(readTimeSplit(plainConnection(db), WINDOW, 9_999)).toMatchObject({ queueWaitMs: 300 + 800, holdWaitMs: 300 + 100 });
  expect(readTimeSplit(plainConnection(db), { since: 0, until: 1 }, 1)).toEqual({
    llmActiveMs: 0, llmWaitMs: 0, initialCheckMs: 0, mergeRetestMs: 0, baselineCheckMs: 0, checkLeaseWaitMs: 0, queueWaitMs: 0, holdWaitMs: 0,
    parallelism: { avgConcurrency: null, peakConcurrency: 0, singleSlicePct: null, depWaitMs: 0, readyWaitMs: 0, slicesBuilt: 0 },
  });
  // `dm` above has no merge check record (legacy), so its 700 ms is a re-test; a first as-built merge check is an initial check.
  const basis = db.prepare(`UPDATE step_dispatches SET config_json = json_object('mergeCheck', json_object('basis', ?)) WHERE id = 'dm'`);
  basis.run('as_built');
  expect(readTimeSplit(plainConnection(db), WINDOW, 1_950)).toMatchObject({ initialCheckMs: 2_200, mergeRetestMs: 0 });
  basis.run('rebased');
  expect(readTimeSplit(plainConnection(db), WINDOW, 1_950)).toMatchObject({ initialCheckMs: 1_500, mergeRetestMs: 700 });
  db.close();
});

/** Slices `ids` of one milestone, all `planned`, with `events` as `[slice, kind, to_state, at]` in the order they happened. */
function history(ids: readonly string[], events: readonly (readonly [string, string, string, number])[]): DatabaseSync {
  const db = migratedProjectDb();
  db.exec(`INSERT INTO milestones (id, title, position, created_at, updated_at) VALUES ('m', 'M', 1, 1, 1);
    INSERT INTO slices (id, milestone_id, title, position, created_at, updated_at) VALUES ${ids.map((id, i) => `('${id}', 'm', '${id}', ${i}, 1, 1)`).join(', ')};
    INSERT INTO pipeline_events (slice_id, kind, to_state, at) VALUES ${events.map(([s, kind, to, at]) => `('${s}', '${kind}', '${to}', ${at})`).join(', ')};`);
  return db;
}
const set = (db: DatabaseSync, id: string, state: string): void => void db.prepare('UPDATE slices SET state = ? WHERE id = ?').run(state, id);
const read = (db: DatabaseSync) => readTimeSplit(plainConnection(db), WINDOW, 9_999);

test('readTimeSplit() splits queue waits at the last prerequisite and measures overlap, carry-in and ties', () => {
  // \`a\` carries in from before the window and completes at 1400 as \`b\` starts (a tie, never two at once from it); \`c\`
  // waits on \`a\` and on \`b\` (done at 1600), starts at 1700, is held 1800 → 1900 and is still building at the window's end.
  const db = history(['a', 'b', 'c', 'still'], [
    ['a', 'start', 'active', 500],
    ['b', 'queued', 'queued', 1_000], ['c', 'queued', 'queued', 1_100],
    ['a', 'complete', 'completed', 1_400], ['b', 'start', 'active', 1_400],
    ['b', 'complete', 'completed', 1_600], ['c', 'start', 'active', 1_700],
    ['c', 'hold', 'active', 1_800], ['c', 'carry_on', 'active', 1_900],
  ]);
  for (const id of ['a', 'b']) set(db, id, 'completed');
  set(db, 'c', 'active');
  set(db, 'still', 'active'); // admitted before any recorded event: builds the whole window
  db.exec("INSERT INTO slice_dependencies (slice_id, depends_on_id) VALUES ('c', 'a'), ('c', 'b')");

  const split = read(db);
  expect(split.holdWaitMs).toBe(100);
  expect(split.queueWaitMs).toBe(400 + 600);
  // \`still\` + one other over 1000 → 1600, 1700 → 1800 and 1900 → 2000 (800 ms); alone over the other 200 ms.
  expect(split.parallelism).toEqual({
    avgConcurrency: 1.8, peakConcurrency: 2, singleSlicePct: 20, depWaitMs: 500, readyWaitMs: split.queueWaitMs - 500, slicesBuilt: 4,
  });
  db.close();
});

test('readTimeSplit() counts an unmet or later-met prerequisite as blocking the whole wait, over a requeue too', () => {
  const db = history(['dep', 'a'], [
    ['a', 'queued', 'queued', 1_100], ['a', 'unqueued', 'planned', 1_200], ['a', 'queued', 'queued', 1_500], ['a', 'start', 'active', 1_600],
    ['dep', 'complete', 'completed', 5_000],
  ]);
  set(db, 'a', 'active');
  set(db, 'dep', 'completed');
  db.exec("INSERT INTO slice_dependencies (slice_id, depends_on_id) VALUES ('a', 'dep')");
  expect(read(db).parallelism).toMatchObject({ depWaitMs: 200, readyWaitMs: 0, slicesBuilt: 1 });
  db.close();
});

test('readTimeSplit() keeps the wait totals and drops the estimate when the history is inconsistent or too long', () => {
  const inconsistent = history(['a'], [['a', 'queued', 'queued', 1_100], ['a', 'start', 'active', 1_300]]);
  // The row says \`planned\`, yet its latest event left it building.
  expect(read(inconsistent)).toMatchObject({ queueWaitMs: 200 });
  expect(read(inconsistent)).not.toHaveProperty('parallelism');
  inconsistent.close();

  const long = history(['a'], [['a', 'queued', 'queued', 1_100]]);
  long.exec(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 20000)
    INSERT INTO pipeline_events (slice_id, kind, to_state, at) SELECT 'a', 'retry', 'queued', 1100 + (i > 1) * 100 FROM n;`);
  expect(read(long)).toMatchObject({ queueWaitMs: 900 });
  expect(read(long)).not.toHaveProperty('parallelism');
  long.close();
});

test('readFailureVerdictStats() counts a retired failure kind as stored, and each verdict', () => {
  const db = smallProject();
  expect(readFailureVerdictStats(plainConnection(db), WINDOW)).toEqual({
    failures: [
      { failureKind: 'tests_failed', count: 1, timeLostMs: 900, costLostUsd: 0 },
      { failureKind: 'tool_blocked_blank', count: 1, timeLostMs: 60, costLostUsd: 0 },
    ],
    verdicts: [
      { verdict: 'approve', count: 1, totalActiveMs: 40, totalCostUsd: 0.5 },
      { verdict: 'changes_needed', count: 1, totalActiveMs: 60, totalCostUsd: 0 },
    ],
  });
  expect(readFailureVerdictStats(plainConnection(db), { since: 0, until: 1 })).toEqual({ failures: [], verdicts: [] });
  db.close();
});

test('readModelCacheStats() reads the cache only where it was reported, and adds only saved costs', () => {
  const db = smallProject();
  const models = readModelCacheStats(plainConnection(db), WINDOW);
  // Most tokens first, thinking tokens not added again (else gpt-5 would pass opus and mystery-model). Opus: d1 reported $1 and d5 mixed $0.5 + $3, but only d1 reported its cache (500 of 1000 prompt tokens).
  expect(rounded(models, ['runner', 'model', 'dispatches', 'totalCostUsd', 'reportedCostUsd', 'estimatedCostUsd', 'costSource', 'cacheHitRate'])).toEqual([
    ['agy', 'gemini-4-neon', 2, 0.5, 0, 0.5, 'estimated', null],
    ['agy', 'mystery-model', 1, 0, 0, 0, 'unknown', null],
    ['claude', 'opus', 3, 4.5, 1.5, 3, 'mixed', 0.5],
    ['codex', 'gpt-5', 1, 1, 0, 1, 'estimated', null],
  ]);
  expect(models[3]).toMatchObject({ model: 'gpt-5', outputTokens: 20, thoughtTokens: 900_000 });
  expect(models[2]).toMatchObject({ inputTokens: 400, cacheReadTokens: 500, cacheWriteTokens: 100 });
  db.close();
});

// ── Plans and budgets on 10,000 rows ─────────────────────────────────────────────────────────────────────────────

const ROWS = 10_000;

/**
 * 10,000 of each: finished dispatches (one per ms, over delivery, playbook and worker runs, every cost source, 3 models),
 * chat turns, check runs (initial, merge and baseline) and queue and hold events, so the window `[4000, 5000)` is a tenth.
 */
function bigProject(): DatabaseSync {
  const db = migratedProjectDb();
  db.exec(`
    INSERT INTO milestones (id, title, position, created_at, updated_at) VALUES ('m', 'M', 1, 1, 1);
    INSERT INTO slices (id, milestone_id, title, position, created_at, updated_at) VALUES ('s', 'm', 'S', 1, 1, 1);
    INSERT INTO runs (id, slice_id, objective, pipeline_json, state, workflow_slug, workflow_kind, created_at, updated_at) VALUES
      ('rd', 's', 'B', '[]', 'done', 'feature', 'delivery', 0, 0), ('rp', NULL, 'P', '[]', 'done', 'research', 'thinking', 0, 0), ('rw', NULL, 'W', '[]', 'done', NULL, NULL, 0, 0);
    INSERT INTO sessions (id, agent_name, runner_kind, model_id, state, created_at, updated_at) VALUES ('lead', 'Lead', 'agy', 'gemini-4-neon', 'open', 0, 0);
    WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i < ${ROWS - 1})
    INSERT INTO step_dispatches (id, run_id, step_name, step_type, workflow_slug, workflow_kind, runner_kind, model_id, state, verdict, failure_kind,
        cost_usd, cost_source, telemetry_quality, input_tokens, cache_read_tokens, active_ms, created_at, updated_at, ended_at)
      SELECT 'd' || i, CASE i % 3 WHEN 0 THEN 'rd' WHEN 1 THEN 'rp' ELSE 'rw' END, 'step' || i, CASE i % 4 WHEN 0 THEN 'review' WHEN 1 THEN 'repair' ELSE 'agent' END,
        CASE i % 3 WHEN 2 THEN NULL ELSE 'feature' END, CASE i % 3 WHEN 2 THEN NULL ELSE 'delivery' END,
        'claude', CASE i % 3 WHEN 0 THEN 'opus' WHEN 1 THEN 'gemini-4-neon' ELSE 'sonnet' END, 'ended',
        CASE WHEN i % 4 = 0 THEN 'approve' END, CASE WHEN i % 7 = 0 THEN 'tests_failed' END,
        1, CASE i % 5 WHEN 0 THEN 'reported' WHEN 1 THEN 'estimated' WHEN 2 THEN 'mixed' END, 'full', 1000, 500, 10, i, i, i + 1
      FROM n;
    WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i < ${ROWS - 1})
    INSERT INTO turns (session_id, dispatch_id, ordinal, source, state, cost_usd, cost_source, input_tokens, created_at)
      SELECT 'lead', NULL, i + 1, 'user', 'done', 1, CASE WHEN i % 2 = 0 THEN 'reported' END, 1000, i FROM n;
    WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i < ${ROWS - 1})
    INSERT INTO turns (session_id, dispatch_id, ordinal, source, state, cost_usd, cost_source, input_tokens, created_at)
      SELECT 'lead', 'd' || i, i + ${ROWS + 1}, 'agent', 'done', 1, 'reported', 10, i FROM n WHERE i % 5 = 2;
    WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i < ${ROWS - 1})
    INSERT INTO check_runs (slice_id, dispatch_id, command, outcome, duration_ms, lease_wait_ms, created_at)
      SELECT 's', CASE i % 3 WHEN 0 THEN 'd' || i END, 'npm test', 'passed', 100, 5, i FROM n;
    WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i < ${ROWS - 1})
    INSERT INTO pipeline_events (slice_id, kind, to_state, at) SELECT 's', CASE i % 2 WHEN 0 THEN 'queued' ELSE 'hold' END, 'queued', i FROM n;
    ANALYZE;`);
  return db;
}

type Reader = (conn: SqlConnection) => unknown;

/** Each statement `read` prepares, with the plan SQLite gives it. */
function plansOf(db: DatabaseSync, read: Reader): string[] {
  const conn = plainConnection(db);
  const statements: string[] = [];
  const prepare = conn.prepare.bind(conn);
  conn.prepare = ((text: string) => (statements.push(text), prepare(text))) as typeof conn.prepare;
  read(conn);
  return statements.map((sql) => {
    const params = Array.from({ length: sql.split('?').length - 1 }, () => 0);
    return (db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...params) as { detail: string }[]).map((row) => row.detail).join('\n');
  });
}

const READERS: readonly { name: string; read: Reader; maxQueries: number; indexes: readonly string[] }[] = [
  { name: 'readSpendBreakdown', read: (conn) => readSpendBreakdown(conn, WINDOW), maxQueries: 2, indexes: ['step_dispatches_step_time', 'turns_chat_created', 'turns_dispatch'] },
  { name: 'readTimeSplit', read: (conn) => readTimeSplit(conn, WINDOW, 5_000), maxQueries: 3, indexes: ['step_dispatches_step_time', 'check_runs_created', 'pipeline_events_at', 'pipeline_events_slice', 'slices_active'] },
  { name: 'readFailureVerdictStats', read: (conn) => readFailureVerdictStats(conn, WINDOW), maxQueries: 2, indexes: ['step_dispatches_step_time'] },
  { name: 'readModelCacheStats', read: (conn) => readModelCacheStats(conn, WINDOW), maxQueries: 1, indexes: ['step_dispatches_step_time'] },
];

test('on 10,000 rows every reader goes through its indexes, with no table scan and within its query budget, and the spend is the window\'s rows alone', async () => {
  const db = bigProject(); // read-only for every check below, so one fixture serves them all
  for (const { name, read, maxQueries, indexes } of READERS) {
    const plan = plansOf(db, read).join('\n');
    for (const index of indexes) expect(plan, name).toMatch(new RegExp(`INDEX ${index} \\(`));
    expect(plan, name).not.toMatch(/\bSCAN\b|AUTOMATIC/);
    const counted = await withinBudget(db, { maxQueries }, (budgeted) => read(plainConnection(budgeted)));
    expect(counted, name).toEqual(read(plainConnection(db)));
  }
  const spend = readSpendBreakdown(plainConnection(db), WINDOW);
  // 1000 chat turns (500 reported at $1, the rest never costed) and 1000 dispatches at $1 each when costed.
  expect(spend.categories.find((row) => row.category === 'lead_chat')).toMatchObject({ turns: 1_000, reportedCostUsd: 500 });
  expect(spend.categories.reduce((sum, row) => sum + row.dispatches, 0)).toBe(1_000);
  db.close();
});
