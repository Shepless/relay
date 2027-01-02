import { withinBudget } from '@relay-v3/storage/testing';
import type { DatabaseSync } from 'node:sqlite';
import { describe, expect, test } from 'vitest';
import { plainConnection } from '../../src/global/fixture';
import type { SqlConnection } from '../../src/migrations/runner';
import { readFailureVerdictStats, readModelCacheStats, readSpendBreakdown, readTimeSplit } from '../../src/project/efficiency-breakdown';
import { readReleaseRollups, readReleaseSlices } from '../../src/project/efficiency-releases';
import { readSliceWaterfall } from '../../src/project/efficiency-waterfall';
import { migratedProjectDb, primaryLeadDb } from '../../src/project/fixture';

// The window rollups of efficiency-breakdown.ts: what each answers on a small hand-built project (every category, cost
// source and wait kind once), and that each stays on its index within its query budget on 10,000 rows.
describe('Efficiency breakdown', () => {
  const WINDOW = { since: 1_000, until: 2_000 };
  const MILLION = 1_000_000;

  function efficiencyDb(): DatabaseSync {
    const db = primaryLeadDb();
    db.exec("UPDATE sessions SET runner_kind = 'agy', model_id = 'gemini-4-neon' WHERE is_primary_lead = 1");
    return db;
  }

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
    const db = efficiencyDb();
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
    INSERT INTO sessions (id, agent_name, runner_kind, state, created_at, updated_at) VALUES ('ws', 'Worker', 'codex', 'open', 1, 1);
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
  });

  /** Slices `ids` of one milestone, all `planned`, with `events` as `[slice, kind, to_state, at]` in the order they happened. */
  function history(ids: readonly string[], events: readonly (readonly [string, string, string, number])[]): DatabaseSync {
    const db = primaryLeadDb();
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
  });

  test('readTimeSplit() keeps the wait totals and drops the estimate when the history is inconsistent or too long', () => {
    const inconsistent = history(['a'], [['a', 'queued', 'queued', 1_100], ['a', 'start', 'active', 1_300]]);
    // The row says \`planned\`, yet its latest event left it building.
    expect(read(inconsistent)).toMatchObject({ queueWaitMs: 200 });
    expect(read(inconsistent)).not.toHaveProperty('parallelism');

    const long = history(['a'], [['a', 'queued', 'queued', 1_100]]);
    long.exec(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 20000)
    INSERT INTO pipeline_events (slice_id, kind, to_state, at) SELECT 'a', 'retry', 'queued', 1100 + (i > 1) * 100 FROM n;`);
    expect(read(long)).toMatchObject({ queueWaitMs: 900 });
    expect(read(long)).not.toHaveProperty('parallelism');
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
  });

  // ── Plans and budgets on 10,000 rows ─────────────────────────────────────────────────────────────────────────────

  const ROWS = 10_000;

  /**
   * 10,000 of each: finished dispatches (one per ms, over delivery, playbook and worker runs, every cost source, 3 models),
   * chat turns, check runs (initial, merge and baseline) and queue and hold events, so the window `[4000, 5000)` is a tenth.
   */
  function bigProject(): DatabaseSync {
    const db = efficiencyDb();
    db.exec(`
    INSERT INTO milestones (id, title, position, created_at, updated_at) VALUES ('m', 'M', 1, 1, 1);
    INSERT INTO slices (id, milestone_id, title, position, created_at, updated_at) VALUES ('s', 'm', 'S', 1, 1, 1);
    INSERT INTO runs (id, slice_id, objective, pipeline_json, state, workflow_slug, workflow_kind, created_at, updated_at) VALUES
      ('rd', 's', 'B', '[]', 'done', 'feature', 'delivery', 0, 0), ('rp', NULL, 'P', '[]', 'done', 'research', 'thinking', 0, 0), ('rw', NULL, 'W', '[]', 'done', NULL, NULL, 0, 0);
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
  });
});

describe('Release efficiency', () => {
  /** `read` on a connection over `db` that records each statement it prepares, so the plans can be asked for. */
  function recorded<T>(db: DatabaseSync, read: (conn: SqlConnection) => T): { result: T; sql: string[] } {
    const conn = plainConnection(db);
    const sql: string[] = [];
    const prepare = conn.prepare.bind(conn);
    conn.prepare = ((text: string) => (sql.push(text), prepare(text))) as typeof conn.prepare;
    return { result: read(conn), sql };
  }

  /** `value`, which a test has just seeded, so it is there. */
  function found<T>(value: T | null | undefined): T {
    if (value === null || value === undefined) throw new Error('expected a value');
    return value;
  }

  const planOf = (db: DatabaseSync, sql: string, args: readonly (string | number | null)[]): string =>
    (db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...args) as { detail: string }[]).map((row) => row.detail).join('\n');

  // A small project: milestone m1 with a migrated v2 release and a v3 release that cost real money.
  //   v3 release `rel-new` (released at 5000): slices a, b, c.
  //     a: queued 100, active 150, completed 400 (250 ms; the 50 ms queue wait is not delivery time); build ok first try (reported $1), review approves ($0.5 estimated).
  //     b: queued 100, active 300, completed 900 (600 ms); build ok ($2 mixed: $1.5 reported + $0.5 estimated), review changes_needed, repair, re-review.
  //     c: no events, no dispatches at all.
  //   v2 release `rel-v2` (released at 1000): slice v with no events and a dispatch carrying no cost source.
  function smallProject(): DatabaseSync {
    const db = migratedProjectDb();
    db.exec(`
    INSERT INTO milestones (id, code, title, position, created_at, updated_at) VALUES ('m1', 'M1', 'First', 1, 1, 1);
    INSERT INTO releases (id, milestone_id, idempotency_key, title, target, state, version, created_at, updated_at, released_at)
      VALUES ('rel-new', 'm1', 'k-new', 'v3 release', 'git-tag', 'released', '1.1.0', 4000, 5000, 5000),
             ('rel-v2', 'm1', 'k-v2', 'v2 release', 'git-tag', 'released', '1.0.0', 500, 1000, 1000),
             ('rel-open', 'm1', 'k-open', 'unreleased', 'git-tag', 'pending', NULL, 9000, 9000, NULL);
    INSERT INTO slices (id, milestone_id, title, position, state, release_id, workflow_slug, created_at, updated_at) VALUES
      ('a', 'm1', 'Slice A', 1, 'released', 'rel-new', 'feature', 1, 1),
      ('b', 'm1', 'Slice B', 2, 'released', 'rel-new', 'feature', 1, 1),
      ('c', 'm1', 'Slice C', 3, 'released', 'rel-new', NULL, 1, 1),
      ('v', 'm1', 'Old slice', 4, 'released', 'rel-v2', NULL, 1, 1);
    INSERT INTO runs (id, slice_id, objective, pipeline_json, state, created_at, updated_at) VALUES
      ('ra', 'a', 'A', '[]', 'done', 100, 400), ('rb1', 'b', 'B', '[]', 'done', 100, 500), ('rb2', 'b', 'B again', '[]', 'done', 600, 900),
      ('rv', 'v', 'V', '[]', 'done', 1, 1);
    INSERT INTO pipeline_events (slice_id, kind, from_state, to_state, at) VALUES
      ('a', 'queued', 'planned', 'queued', 100), ('a', 'start', 'queued', 'active', 150), ('a', 'complete', 'active', 'completed', 400),
      ('a', 'released', 'completed', 'released', 5000),
      ('b', 'queued', 'planned', 'queued', 100), ('b', 'hold', 'queued', 'queued', 120), ('b', 'carry_on', 'queued', 'queued', 220),
      ('b', 'start', 'queued', 'active', 300), ('b', 'complete', 'active', 'completed', 900), ('b', 'released', 'completed', 'released', 5000),
      ('c', 'released', 'completed', 'released', 5000);
  `);
    const insert = db.prepare(`INSERT INTO step_dispatches (id, run_id, step_name, step_type, attempt, runner_kind, model_id, state, outcome,
      verdict, required_repair, cost_usd, cost_source, active_ms, created_at, updated_at, ended_at)
    VALUES (?, ?, ?, ?, ?, ?, 'opus', 'done', ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
    //            id     run    step      type      att runner     outcome      verdict               repair cost source      active at
    insert.run('a-b', 'ra', 'build', 'agent', 1, 'claude', 'succeeded', null, 0, 1, 'reported', 1000, 110, 111, 120);
    insert.run('a-r', 'ra', 'review', 'review', 1, 'claude', 'succeeded', 'approve', 0, 0.5, 'estimated', 500, 130, 131, 140);
    insert.run('a-t', 'ra', 'test', 'command', 1, null, 'succeeded', null, 0, 0, null, 0, 150, 151, 160);
    insert.run('b-b', 'rb1', 'build', 'agent', 1, 'claude', 'succeeded', null, 0, 2, 'mixed', 2000, 110, 111, 120);
    insert.run('b-r', 'rb1', 'review', 'review', 1, 'claude', 'succeeded', 'changes_needed', 1, 0.2, 'reported', 400, 130, 131, 140);
    insert.run('b-fix', 'rb2', 'repair', 'repair', 2, 'claude', 'succeeded', null, 0, 0.3, 'estimated', 600, 610, 611, 620);
    insert.run('b-r2', 'rb2', 'review', 'review', 2, 'claude', 'succeeded', 'approve', 0, 0.1, 'reported', 300, 630, 631, 640);
    insert.run('b-int', 'rb2', 'build', 'agent', 1, 'claude', 'interrupted', null, 0, 0, null, 0, 605, 606, 607);
    insert.run('v-b', 'rv', 'build', 'agent', 1, 'claude', 'succeeded', null, 0, 0, null, 0, 2, 3, 4);
    // The mixed build: one reported turn of $1.5 and one unreported turn Relay priced at $0.5.
    db.exec(`INSERT INTO sessions (id, agent_name, runner_kind, state, created_at, updated_at) VALUES ('sess', 'Coder', 'claude', 'open', 1, 1);
    INSERT INTO turns (id, session_id, dispatch_id, ordinal, source, state, cost_usd, cost_source, created_at) VALUES
      (1, 'sess', 'b-b', 1, 'agent', 'done', 1.5, 'reported', 111), (2, 'sess', 'b-b', 2, 'agent', 'done', 0.5, 'estimated', 112)`);
    return db;
  }

  test('release rollups: the newest first, a v2 release reads unmeasured (null), and costs split reported from estimated', () => {
    const rollups = readReleaseRollups(plainConnection(smallProject()));
    // `rel-open` has no release date so it sorts by its creation (9000); no slices and no cost.
    expect(rollups.map((r) => r.releaseId)).toEqual(['rel-open', 'rel-new', 'rel-v2']);
    expect(rollups[0]).toMatchObject({
      sliceCount: 0, costedSliceCount: 0, totalCostUsd: null, costPerSliceUsd: null, avgDeliveryMs: null, medianDeliveryMs: null,
      firstPassRate: null, reworkRate: null, costSource: 'unknown', repairDispatches: 0, version: null, milestoneCode: 'M1',
    });
    // The migrated v2 release: slices and a dispatch exist but nothing was costed or timed.
    expect(rollups[2]).toMatchObject({
      releaseId: 'rel-v2', sliceCount: 1, costedSliceCount: 0, measuredSliceCount: 0, totalCostUsd: null, costPerSliceUsd: null,
      reportedCostUsd: 0, estimatedCostUsd: 0, costSource: 'unknown', avgDeliveryMs: null, medianDeliveryMs: null,
    });
    // Costed: a ($1 + $0.5) and b ($2 + 0.2 + 0.3 + 0.1); c has no dispatches so is not costed. Reported = 1 + 1.5 + 0.2 + 0.1.
    const costed = rollups[1];
    expect(costed).toMatchObject({
      releaseId: 'rel-new', version: '1.1.0', sliceCount: 3, costedSliceCount: 2, measuredSliceCount: 2, costSource: 'mixed',
      avgDeliveryMs: 425, medianDeliveryMs: 425, // deliveries 250 and 600: the median is the mean of the middle two
    });
    expect(costed?.reportedCostUsd).toBeCloseTo(2.8);
    expect(costed?.estimatedCostUsd).toBeCloseTo(1.3);
    expect(costed?.totalCostUsd).toBeCloseTo(4.1);
    expect(costed?.costPerSliceUsd).toBeCloseTo(2.05);
    // Measured model dispatches (interrupted and command steps left out): a-b a-r b-b b-r b-fix b-r2 = 6, rework = b-r, b-fix, b-r2 = 3,
    // of which one repair cycle (b-fix) is the only repair.
    expect(costed).toMatchObject({ repairDispatches: 1, reworkRate: 0.5 });
    // First attempts: a-b a-r b-b b-r (b-fix and b-r2 are attempt 2); passes: required_repair = 0 and succeeded: a-b a-r b-b.
    expect(costed?.firstPassRate).toBeCloseTo(3 / 4);
  });

  test('release rollups: a middle slice is the median of an odd count (a slice with no active event falls back to its queueing), and limit is clamped to 1..50', () => {
    const db = smallProject();
    db.exec(`INSERT INTO slices (id, milestone_id, title, position, state, release_id, created_at, updated_at) VALUES ('d', 'm1', 'D', 5, 'released', 'rel-new', 1, 1);
    INSERT INTO pipeline_events (slice_id, kind, from_state, to_state, at) VALUES ('d', 'queued', 'planned', 'queued', 1000), ('d', 'released', 'completed', 'released', 1400);`);
    const [, costed] = readReleaseRollups(plainConnection(db), 3);
    expect(costed).toMatchObject({ measuredSliceCount: 3, medianDeliveryMs: 400, avgDeliveryMs: 417 }); // 250, 400 (queued 1000, no active event), 600
    expect(readReleaseRollups(plainConnection(db), 1).map((r) => r.releaseId)).toEqual(['rel-open']);
    expect(readReleaseRollups(plainConnection(db), 0)).toHaveLength(1);
    db.exec("INSERT INTO releases (id, milestone_id, idempotency_key, title, target, state, created_at, updated_at) VALUES ('rel-train', NULL, 'k-train', 'Train cut', 'git-tag', 'pending', 9500, 9500)");
    expect(readReleaseRollups(plainConnection(db), 1)[0]).toMatchObject({ releaseId: 'rel-train', milestoneCode: null, milestoneTitle: 'Train cut' });
    expect(readReleaseRollups(plainConnection(migratedProjectDb()))).toEqual([]);
  });

  test('release slices: one row per slice in plan order, costs null when uncosted, and truncation reports the full count', () => {
    const conn = plainConnection(smallProject());
    const release = found(readReleaseSlices(conn, 'rel-new'));
    expect(release).toMatchObject({ releaseId: 'rel-new', version: '1.1.0', title: 'v3 release', totalSlices: 3, truncated: false });
    const [a, b, c] = release.slices;
    expect(a).toMatchObject({
      sliceId: 'a', workflowSlug: 'feature', state: 'released', hold: null, deliveryMs: 250, activeMs: 1500, costUsd: 1.5,
      costSource: 'mixed', dispatches: 3, repairs: 0, firstPass: true, finalVerdict: 'approve',
    });
    expect(b).toMatchObject({ sliceId: 'b', deliveryMs: 600, costSource: 'mixed', dispatches: 5, repairs: 1, firstPass: false, finalVerdict: 'approve' });
    expect(b?.costUsd).toBeCloseTo(2.6);
    expect(c).toMatchObject({ sliceId: 'c', deliveryMs: null, costUsd: null, costSource: 'unknown', dispatches: 0, firstPass: null, finalVerdict: null });

    expect(readReleaseSlices(conn, 'rel-new', 2)).toMatchObject({ totalSlices: 3, truncated: true });
    expect(found(readReleaseSlices(conn, 'rel-new', 2)).slices.map((s) => s.sliceId)).toEqual(['a', 'b']);
    expect(found(readReleaseSlices(conn, 'rel-v2')).slices[0]).toMatchObject({ sliceId: 'v', costUsd: null, costSource: 'unknown', deliveryMs: null, dispatches: 1 });
    expect(readReleaseSlices(conn, 'nope')).toBeNull();

    // A failed attempt=1 dispatch with required_repair=0 has reworkDispatches=0, but must still report firstPass=false.
    const failedDb = smallProject();
    failedDb.exec(`
    INSERT INTO slices (id, milestone_id, title, position, state, release_id, created_at, updated_at)
      VALUES ('f', 'm1', 'Failed first run', 5, 'released', 'rel-new', 1, 1);
    INSERT INTO runs (id, slice_id, objective, pipeline_json, state, created_at, updated_at)
      VALUES ('rf1', 'f', 'Try 1', '[]', 'failed', 100, 200), ('rf2', 'f', 'Try 2', '[]', 'done', 300, 400);
    INSERT INTO step_dispatches (id, run_id, step_name, step_type, attempt, runner_kind, model_id, state, outcome,
        required_repair, cost_usd, cost_source, active_ms, created_at, updated_at, ended_at)
      VALUES ('f-b1', 'rf1', 'build', 'agent', 1, 'claude', 'opus', 'done', 'failed', 0, 0.4, 'reported', 200, 110, 111, 120),
             ('f-b2', 'rf2', 'build', 'agent', 1, 'claude', 'opus', 'done', 'succeeded', 0, 0.5, 'reported', 250, 310, 311, 320);
  `);
    const failedSlice = found(readReleaseSlices(plainConnection(failedDb), 'rel-new')).slices.find((s) => s.sliceId === 'f');
    expect(failedSlice).toMatchObject({ sliceId: 'f', dispatches: 2, repairs: 0, firstPass: false });

    // Three approving side-by-side lanes are three first tries with no rework; the same rows untagged keep reading as retries,
    // and a tagged second round after an earlier round is a retry too.
    const lanesDb = smallProject();
    lanesDb.exec(`
    INSERT INTO slices (id, milestone_id, title, position, state, release_id, created_at, updated_at) VALUES
      ('p', 'm1', 'Lanes', 5, 'released', 'rel-new', 1, 1), ('q', 'm1', 'Untagged', 6, 'released', 'rel-new', 1, 1),
      ('s', 'm1', 'Second round', 7, 'released', 'rel-new', 1, 1);
    INSERT INTO runs (id, slice_id, objective, pipeline_json, state, created_at, updated_at)
      VALUES ('rp', 'p', 'P', '[]', 'done', 100, 200), ('rq', 'q', 'Q', '[]', 'done', 100, 200), ('rs', 's', 'S', '[]', 'done', 100, 200);
    INSERT INTO step_dispatches (id, run_id, step_name, step_type, attempt, runner_kind, model_id, state, outcome, verdict,
        required_repair, config_json, created_at, updated_at, ended_at) VALUES
      ('p1', 'rp', 'review', 'review', 1, 'claude', 'a', 'done', 'succeeded', 'approve', 0, '{"round":"x","lane":0,"firstTry":true}', 110, 110, 120),
      ('p2', 'rp', 'review', 'review', 2, 'codex', 'b', 'done', 'succeeded', 'approve', 0, '{"round":"x","lane":1,"firstTry":true}', 110, 110, 120),
      ('p3', 'rp', 'review', 'review', 3, 'agy', 'c', 'done', 'succeeded', 'approve', 0, '{"round":"x","lane":2,"firstTry":true}', 110, 110, 120),
      ('q1', 'rq', 'review', 'review', 1, 'claude', 'a', 'done', 'succeeded', 'approve', 0, '{}', 110, 110, 120),
      ('q2', 'rq', 'review', 'review', 2, 'codex', 'b', 'done', 'succeeded', 'approve', 0, '{}', 110, 110, 120),
      ('s1', 'rs', 'review', 'review', 1, 'claude', 'a', 'done', 'succeeded', 'approve', 0, '{"round":"x","lane":0,"firstTry":true}', 110, 110, 120),
      ('s2', 'rs', 'review', 'review', 2, 'claude', 'a', 'done', 'succeeded', 'approve', 0, '{"round":"y","lane":0,"firstTry":true}', 130, 130, 140);
  `);
    const laneSlices = found(readReleaseSlices(plainConnection(lanesDb), 'rel-new')).slices;
    expect(['p', 'q', 's'].map((id) => laneSlices.find((s) => s.sliceId === id)?.firstPass)).toEqual([true, false, false]);
  });

  /** A waterfall project: slice `w` with two runs; the newest has a long summary, a step with 25 check runs and a merge retest. */
  function waterfallProject(): DatabaseSync {
    const db = migratedProjectDb();
    db.exec(`
    INSERT INTO milestones (id, title, position, created_at, updated_at) VALUES ('m1', 'First', 1, 1, 1);
    INSERT INTO slices (id, milestone_id, title, position, state, hold_code, hold_message, hold_since, created_at, updated_at)
      VALUES ('w', 'm1', 'Waterfall', 1, 'active', 'waiting_owner', 'Owner must decide', 2300, 1, 1), ('e', 'm1', 'Empty', 2, 'planned', NULL, NULL, NULL, 1, 1);
    INSERT INTO runs (id, slice_id, objective, pipeline_json, state, created_at, updated_at, workflow_slug) VALUES
      ('r1', 'w', 'First try', '[]', 'failed', 100, 200, 'feature'), ('r2', 'w', 'Second try', '[]', 'active', 1000, 1000, 'feature');
    INSERT INTO pipeline_events (slice_id, run_id, kind, from_state, to_state, at) VALUES
      ('w', NULL, 'queued', 'planned', 'queued', 50), ('w', 'r1', 'start', 'queued', 'active', 100), ('w', 'r1', 'hold', 'active', 'active', 200),
      ('w', 'r1', 'carry_on', 'active', 'active', 700), ('w', 'r2', 'retry', 'active', 'queued', 800), ('w', 'r2', 'start', 'queued', 'active', 1000),
      ('w', 'r2', 'complete', 'active', 'completed', 2000), ('w', 'r2', 'gate', 'completed', 'completed', 2100);
  `);
    const insert = db.prepare(`INSERT INTO step_dispatches (id, run_id, step_name, step_type, attempt, runner_kind, model_id, effort, state, outcome,
      verdict, failure_kind, summary, cost_usd, cost_source, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, thought_tokens,
      telemetry_quality, active_ms, wait_ms, created_at, updated_at, ended_at)
    VALUES (?, ?, ?, ?, 1, ?, ?, 'high', 'done', 'succeeded', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'full', ?, ?, ?, ?, ?)`);
    insert.run('old-build', 'r1', 'build', 'agent', 'claude', 'opus', null, 'timed_out', 'old', 9, 'reported', 1, 1, 1, 1, 1, 100, 0, 100, 101, 190);
    insert.run('build', 'r2', 'build', 'agent', 'claude', 'opus', null, null, 'x'.repeat(600), 1.2, 'reported', 100, 50, 300, 100, 10, 800, 20, 1000, 1001, 1500);
    insert.run('test', 'r2', 'test', 'command', null, null, null, null, 'tests ok', 0, null, 0, 0, 0, 0, 0, 0, 0, 1500, 1501, 1700);
    insert.run('merge', 'r2', 'merge', 'merge', null, null, null, null, null, 0, null, 0, 0, 0, 0, 0, 0, 0, 1700, 1701, 1900);
    const check = db.prepare(`INSERT INTO check_runs (slice_id, dispatch_id, command, outcome, classification, duration_ms, lease_wait_ms, cpu_ms,
      peak_rss_mb, peak_procs, created_at) VALUES ('w', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
    for (let i = 0; i < 25; i++) check.run('test', 'npm test', 'passed', 'passed', 100, 10, 90, 512, 4, 1500 + i);
    check.run('merge', 'npm test', 'failed', 'tests_failed', 300, null, null, null, null, 1700);
    // The check as it stood on the base commit, run under the build step and recorded by a baseline.
    const baseline = check.run('build', 'npm test', 'failed', 'tests_failed', 0, null, null, null, null, 1000).lastInsertRowid;
    db.prepare(`INSERT INTO baselines (commit_id, check_run_id, outcome, created_at) VALUES ('base', ?, 'failed', 1000)`).run(baseline);
    return db;
  }

  test('slice waterfall: the newest run by default, run-wide totals, check phases and clipped step summaries', () => {
    const water = found(readSliceWaterfall(plainConnection(waterfallProject()), 'w'));
    expect(water).toMatchObject({
      sliceId: 'w', title: 'Waterfall', state: 'active', hold: { code: 'waiting_owner', reason: 'Owner must decide', since: 2300 }, releaseId: null, runId: 'r2', truncated: true,
      runs: [{ runId: 'r2', workflowSlug: 'feature' }, { runId: 'r1', state: 'failed', endedAt: null }],
    });
    // First active 100 -> complete 2000 (the 50 ms before it is queue wait, not delivery). Queue: 50 -> 100, and the retry 800 -> 1000. Hold: 200 -> 700 and the gate (no next event, so uncounted).
    expect(water.summary).toMatchObject({
      deliveryMs: 1900, queueWaitMs: 250, holdWaitMs: 500, llmActiveMs: 800, checkDurationMs: 25 * 100 + 300, checkLeaseWaitMs: 250,
      costUsd: 1.2, reportedCostUsd: 1.2, estimatedCostUsd: 0, costSource: 'reported',
      inputTokens: 100, outputTokens: 50, cacheReadTokens: 300, cacheWriteTokens: 100, thoughtTokens: 10,
    });
    expect(water.summary.cacheHitRate).toBeCloseTo(300 / 500);
    expect(water.steps.map((s) => [s.stepName, s.costSource, s.costUsd])).toEqual([['build', 'reported', 1.2], ['test', 'unknown', null], ['merge', 'unknown', null]]);
    expect(water.steps[0]?.summary).toHaveLength(500);
    const [build, test, merge] = water.steps;
    expect(build?.checkRuns).toEqual([expect.objectContaining({ phase: 'baseline', outcome: 'failed' })]);
    expect(test?.checkRuns).toHaveLength(25); // all shown; `truncated` is the clipped summary
    expect(test?.checkRuns[0]).toMatchObject({ cwd: '.', phase: 'initial', durationMs: 100, leaseWaitMs: 10, cpuMs: 90, peakRssMb: 512, peakProcs: 4, classification: 'passed' });
    expect(merge?.checkRuns).toEqual([expect.objectContaining({ phase: 'merge_retest', outcome: 'failed', classification: 'tests_failed', leaseWaitMs: null, cpuMs: null })]);
    // That merge has no merge check record (legacy): a re-test. Its basis decides otherwise: as built is a first check, rebased a re-test.
    for (const [basis, phase] of [['as_built', 'initial'], ['rebased', 'merge_retest']] as const) {
      const db = waterfallProject();
      db.prepare(`UPDATE step_dispatches SET config_json = json_object('mergeCheck', json_object('basis', ?)) WHERE id = 'merge'`).run(basis);
      expect(found(readSliceWaterfall(plainConnection(db), 'w')).steps[2]?.checkRuns).toEqual([expect.objectContaining({ phase })]);
      db.close();
    }
    expect(water.events.map((e) => e.kind)).toEqual(['queued', 'start', 'hold', 'carry_on', 'retry', 'start', 'complete', 'gate']);

    // The older run, chosen by id, has its own totals and nothing clipped but the slice-wide event list is the same.
    const first = found(readSliceWaterfall(plainConnection(waterfallProject()), 'w', 'r1'));
    expect(first).toMatchObject({ runId: 'r1', truncated: false, summary: { llmActiveMs: 100, costUsd: 9, checkDurationMs: 0, checkLeaseWaitMs: 0 } });
    expect(first.steps).toMatchObject([{ dispatchId: 'old-build', failureKind: 'timed_out', checkRuns: [] }]);
  });

  test('slice waterfall: unmeasured is null, a foreign run is ignored, steps are cut at the limit and an unknown slice is null', () => {
    const conn = plainConnection(waterfallProject());
    const empty = readSliceWaterfall(conn, 'e');
    expect(empty).toMatchObject({
      runId: null, runs: [], steps: [], events: [], truncated: false,
      summary: { deliveryMs: null, queueWaitMs: null, holdWaitMs: null, costUsd: null, costSource: 'unknown', cacheHitRate: null, llmActiveMs: 0 },
    });
    expect(readSliceWaterfall(conn, 'e', 'r2')).toMatchObject({ runId: null, steps: [] });
    expect(readSliceWaterfall(conn, 'nope')).toBeNull();

    const cut = found(readSliceWaterfall(conn, 'w', undefined, 1));
    expect(cut.steps.map((s) => s.stepName)).toEqual(['build']);
    expect(cut).toMatchObject({ truncated: true, summary: { checkDurationMs: 2800 } }); // totals still cover the steps cut off
    expect(readSliceWaterfall(conn, 'w', undefined, 1000)?.steps).toHaveLength(3);
  });

  const RELEASES = 100;
  const SLICES_PER_RELEASE = 100;

  /**
   * 100 releases of 100 slices (10,000 slices), each with a run, a dispatch, a check run and two events. Slice `s0`
   * outgrows every waterfall bound: 131 runs, 252 events, and 120 steps in its newest run.
   */
  function bigProject(): DatabaseSync {
    const db = migratedProjectDb();
    const total = RELEASES * SLICES_PER_RELEASE;
    db.exec(`
    INSERT INTO milestones (id, title, position, created_at, updated_at) VALUES ('m', 'Big', 1, 1, 1);
    WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i < ${RELEASES - 1})
      INSERT INTO releases (id, milestone_id, idempotency_key, title, target, state, created_at, updated_at, released_at)
        SELECT 'r' || i, 'm', 'k' || i, 'Release ' || i, 'git-tag', 'released', i, i, CASE WHEN i % 7 = 0 THEN NULL ELSE i + 1000 END FROM n;
    WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i < ${total - 1})
      INSERT INTO slices (id, milestone_id, title, position, state, release_id, created_at, updated_at)
        SELECT 's' || i, 'm', 'Slice ' || i, i, 'released', 'r' || (i / ${SLICES_PER_RELEASE}), 1, 1 FROM n;
    WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i < ${total - 1})
      INSERT INTO runs (id, slice_id, objective, pipeline_json, state, created_at, updated_at)
        SELECT 'run' || i, 's' || i, 'Build', '[]', 'done', i, i FROM n;
    WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i < ${total - 1})
      INSERT INTO step_dispatches (id, run_id, step_name, step_type, attempt, runner_kind, model_id, state, outcome, cost_usd, cost_source,
          active_ms, created_at, updated_at, ended_at)
        SELECT 'd' || i, 'run' || i, 'build', 'agent', 1, 'claude', 'opus', 'done', 'succeeded', 1, CASE WHEN i % 3 = 0 THEN 'estimated' ELSE 'reported' END,
          10, i, i, i + 1 FROM n;
    WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i < ${total - 1})
      INSERT INTO check_runs (slice_id, dispatch_id, command, outcome, duration_ms, created_at) SELECT 's' || i, 'd' || i, 'npm test', 'passed', 5, i FROM n;
    WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i < ${total - 1})
      INSERT INTO pipeline_events (slice_id, kind, from_state, to_state, at)
        SELECT 's' || i, 'queued', 'planned', 'queued', i FROM n UNION ALL SELECT 's' || i, 'complete', 'active', 'completed', i + 100 + i % 50 FROM n;
    WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i < 129)
      INSERT INTO runs (id, slice_id, objective, pipeline_json, state, created_at, updated_at) SELECT 'extra' || i, 's0', 'Again', '[]', 'done', ${total} + i, ${total} + i FROM n;
    WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i < 249)
      INSERT INTO pipeline_events (slice_id, kind, from_state, to_state, at) SELECT 's0', 'hold', 'active', 'active', 1000 + i FROM n;
    WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i < 119)
      INSERT INTO step_dispatches (id, run_id, step_name, step_type, attempt, state, summary, created_at, updated_at)
        SELECT 'x' || i, 'extra129', 'step' || i, 'command', 1, 'done', 'ok', i, i FROM n;
    ANALYZE;`);
    return db;
  }


  test('rollups and waterfall use their indexes with no table scan, in their query ceilings, on 10,000 slices', async () => {
    const db = bigProject();
    // Each is an ordered walk that LIMIT stops, or a read of rows an earlier bounded step produced: never a table.
    const allowScans = {
      r: 'newest-first walk of releases_timeline, stopped by LIMIT', releases: 'the same walk, as the window of the totals',
      per_slice: 'the window\'s own slice rows', ranked: 'the window\'s own slice rows, numbered', w: 'one slice\'s own events, for the waits',
      s: 'the bounded slices of one release', st: 'the bounded steps of one run',
    };

    const rollups = await withinBudget(db, { maxQueries: 2, allowScans }, (counted) => readReleaseRollups(plainConnection(counted), 1000));
    expect(rollups).toHaveLength(50);
    expect(rollups.every((r) => r.sliceCount === SLICES_PER_RELEASE && r.costedSliceCount === SLICES_PER_RELEASE && r.measuredSliceCount === SLICES_PER_RELEASE)).toBe(true);
    // Unreleased releases (i % 7 = 0) sort by creation, so release r99 (released at 1099) leads.
    expect(rollups[0]?.releaseId).toBe('r99');
    const release = recorded(db, (conn) => readReleaseRollups(conn, 20));
    expect(release.sql).toHaveLength(2);
    const plans = release.sql.map((sql) => planOf(db, sql, [20]));
    for (const plan of plans) expect(plan).toMatch(/USING (COVERING )?INDEX releases_timeline/);
    expect(plans[1]).toMatch(/SEARCH s USING INDEX slices_release \(release_id=\?\)/);
    expect(plans[1]).toMatch(/SEARCH r USING INDEX runs_slice \(slice_id=\?\)/);
    expect(plans[1]).toMatch(/SEARCH d USING INDEX step_dispatches_run_created \(run_id=\?\)/);
    expect(plans[1]).toMatch(/SEARCH e USING INDEX pipeline_events_slice \(slice_id=\?\)/);

    const sliceRead = await withinBudget(db, { maxQueries: 2, allowScans }, (counted) => readReleaseSlices(plainConnection(counted), 'r5', 1000));
    expect(sliceRead).toMatchObject({ totalSlices: SLICES_PER_RELEASE, truncated: false });
    expect(sliceRead?.slices).toHaveLength(SLICES_PER_RELEASE);
    const slices = recorded(db, (conn) => readReleaseSlices(conn, 'r5'));
    const slicePlan = planOf(db, slices.sql[1] ?? '', ['r5', 50]);
    expect(slicePlan).toMatch(/SEARCH slices USING INDEX slices_release \(release_id=\?\)/);
    expect(slicePlan).toMatch(/SEARCH r USING INDEX runs_slice \(slice_id=\?\)/);
    expect(slicePlan).toMatch(/SEARCH d USING INDEX step_dispatches_run_created \(run_id=\?\)/);
    expect(slicePlan).toMatch(/SEARCH e USING INDEX pipeline_events_slice \(slice_id=\?\)/);
    expect(slicePlan).not.toMatch(/AUTOMATIC/);

    // s0 has 131 runs, 252 events and 120 steps in its newest run; every list stops at its bound.
    const water = found(await withinBudget(db, { maxQueries: 4, allowScans }, (counted) => readSliceWaterfall(plainConnection(counted), 's0', undefined, 1000)));
    expect(water.runs).toHaveLength(20);
    expect(water.steps).toHaveLength(100);
    expect(water.events).toHaveLength(200);
    expect(water.truncated).toBe(true);
    const waterfall = recorded(db, (conn) => readSliceWaterfall(conn, 's0'));
    expect(waterfall.sql).toHaveLength(4);
    const args = [['s0', null], ['s0'], ['extra129', 50], ['s0']] as const;
    const joined = waterfall.sql.map((sql, i) => planOf(db, sql, args[i] ?? [])).join('\n');
    expect(joined).toMatch(/SEARCH \w+ USING INDEX runs_slice \(slice_id=\?\)/);
    expect(joined).toMatch(/USING INDEX step_dispatches_run_created \(run_id=\?\)/);
    expect(joined).toMatch(/USING (COVERING )?INDEX check_runs_dispatch \(dispatch_id=\?\)/);
    expect(joined).toMatch(/USING (COVERING )?INDEX pipeline_events_slice \(slice_id=\?\)/);
    expect(joined).not.toMatch(/AUTOMATIC/);
  });
});
