import type { SqlConnection } from '@relay-v3/storage';
import { expect, test } from 'vitest';
import { dispatchProject } from '../acp/fixture';
import { loadReviewHistory, PRIOR_REVIEWS, REVIEWED_COMMIT_BEFORE, rereviewSection, SCOPE_WARNINGS_SINCE, scopeWarningsSection } from './review-scope';

/** Run `r1` of slice `s1`, with its running review `d1` (no verdict yet) and the dispatches `rows` ended before it, in order. */
function history(rows: {
  id: string; type: 'agent' | 'repair' | 'review'; verdict?: string; outcome?: string;
  runner?: string; model?: string; effort?: string; speed?: string; findings?: string[]; commit?: string;
}[]): SqlConnection {
  const conn = dispatchProject('review');
  const insert = conn.prepare(`INSERT INTO step_dispatches
    (id, run_id, step_name, step_type, state, outcome, runner_kind, model_id, effort, speed, verdict, summary, findings_json, head_commit, created_at, updated_at)
    VALUES (?, 'r1', ?, ?, 'ended', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  rows.forEach((row, at) => insert.run(
    row.id, row.id, row.type, row.outcome ?? 'succeeded', row.runner ?? null, row.model ?? null, row.effort ?? null, row.speed ?? null,
    row.verdict ?? null, row.verdict ? `${row.id} said ${row.verdict}` : null, row.findings ? JSON.stringify(row.findings) : null, row.commit ?? null, at + 2, at + 2,
  ));
  return conn;
}

const warn = (conn: SqlConnection, dispatchId: string, files: string[]): void => {
  conn.prepare("INSERT INTO pipeline_events (slice_id, run_id, dispatch_id, kind, data_json, at) VALUES ('s1', 'r1', ?, 'repair_scope_warning', ?, 1)").run(dispatchId, JSON.stringify({ step: 'repair', files }));
};

test('a first review, also after runner aborts that never ruled, has no history, yet still loads pre-review scope warnings', () => {
  const conn = history([{ id: 'b1', type: 'agent', commit: 'aaa' }, { id: 'p0', type: 'repair', commit: 'bbb' }, { id: 'v0', type: 'review' }, { id: 'v0b', type: 'review' }]);
  expect(loadReviewHistory(conn, 'r1')).toEqual({ round: 1, previous: null, scopeWarnedFiles: [] });
  warn(conn, 'p0', ['other.test.ts', 'extra.ts']);
  warn(conn, 'p0', ['other.test.ts']);
  expect(loadReviewHistory(conn, 'r1')).toEqual({ round: 1, previous: null, scopeWarnedFiles: ['extra.ts', 'other.test.ts'] });
  expect(scopeWarningsSection(['extra.ts', 'other.test.ts']))
    .toBe('Out-of-scope files a repair touched (audit these carefully for test-weakening or scope drift):\n- extra.ts\n- other.test.ts');
});

test('the next review is round N+1 of the judged ones, shown the latest one, the commit it reviewed and the files repairs strayed into since', () => {
  const conn = history([
    { id: 'b1', type: 'agent', commit: 'aaa111' },
    { id: 'v1', type: 'review', verdict: 'changes_needed', findings: ['[must] a.ts:1 Bug'] },
    { id: 'p1', type: 'repair', commit: 'bbb222' },
    { id: 'v2', type: 'review', verdict: 'changes_needed', findings: ['[must] a.ts:9 Still'] },
    { id: 'p2', type: 'repair', commit: 'ccc333' },
    { id: 'v3', type: 'review' },
  ]);
  conn.prepare("UPDATE step_dispatches SET config_json = ? WHERE id = 'v2'").run(JSON.stringify({ defectKeys: ['class:stale-read', 'class:lost-write'] }));
  warn(conn, 'p1', ['old.ts']);
  warn(conn, 'p2', ['z.ts', 'y.ts']);
  warn(conn, 'p2', ['z.ts']);

  expect(loadReviewHistory(conn, 'r1')).toEqual({
    round: 3,
    previous: { round: 2, verdict: 'changes_needed', summary: 'v2 said changes_needed', findings: ['[must] a.ts:9 Still'], defectKeys: ['class:stale-read', 'class:lost-write'], reviewedCommit: 'bbb222' },
    scopeWarnedFiles: ['y.ts', 'z.ts'],
  });
});

test('a re-review section names what to verify, what changed since and the rules; a missing diff or commit is said', () => {
  const previous = { round: 1, verdict: 'changes_needed' as const, summary: 'Nearly', findings: ['[must] a.ts:1 Bug'], defectKeys: [], reviewedCommit: 'abcdef0123456789' };
  const section = rereviewSection({ round: 2, previous, repairFiles: ['a.ts'], scopeWarnedFiles: ['other.ts'] });
  expect(section).not.toContain('Prior blocking keys');
  expect(section).toContain('Re-review (round 2):');
  expect(section).toContain('Files changed since the last review (abcdef012345..HEAD):\n- a.ts');
  expect(section).toContain('Out-of-scope files a repair touched (audit these carefully for test-weakening or scope drift):\n- other.ts');
  expect(section).toContain('Prior review (round 1, verdict: changes_needed) findings to verify:\nNearly\n- [must] a.ts:1 Bug');
  expect(section).toContain('On code the repair did not touch, add no new findings');
  expect(rereviewSection({ round: 2, previous: { ...previous, reviewedCommit: null, summary: null, findings: [] }, repairFiles: undefined, scopeWarnedFiles: [] }))
    .toContain('they could not be listed; inspect the last review directly.');
});

test('interrupted reviews with a verdict are ignored, and per-route history distinguishes effort and speed', () => {
  const conn = history([
    { id: 'b1', type: 'agent', commit: 'aaa111' },
    { id: 'v1', type: 'review', outcome: 'interrupted', runner: 'claude', model: 'opus', effort: 'high', verdict: 'changes_needed', findings: ['[must] interrupted'] },
    { id: 'v2', type: 'review', runner: 'claude', model: 'opus', effort: 'high', verdict: 'changes_needed', findings: ['[must] high only'] },
  ]);
  conn.prepare("UPDATE step_dispatches SET config_json = ? WHERE id = 'v2'").run(JSON.stringify({
    defectKeys: ['check:fresh', 'check:peer'], own: { summary: 'High', findings: ['[must] high only'], defectKeys: ['check:fresh'] },
  }));
  expect(loadReviewHistory(conn, 'r1', { runner: 'claude', model: 'opus', effort: 'high' })).toEqual({
    round: 2,
    previous: { round: 1, verdict: 'changes_needed', summary: 'High', findings: ['[must] high only'], defectKeys: ['check:fresh'], reviewedCommit: 'aaa111' },
    scopeWarnedFiles: [],
  });
  // Same runner/model with different effort or speed does not collide with the high-effort slot.
  expect(loadReviewHistory(conn, 'r1', { runner: 'claude', model: 'opus', effort: 'low' })).toEqual({ round: 1, previous: null, scopeWarnedFiles: [] });
  expect(loadReviewHistory(conn, 'r1', { runner: 'claude', model: 'opus', effort: 'high', speed: 'fast' })).toEqual({ round: 1, previous: null, scopeWarnedFiles: [] });
});

test.each([[PRIOR_REVIEWS, ['r1', 'claude', 'opus', null, null]], [REVIEWED_COMMIT_BEFORE, ['r1', 5]], [SCOPE_WARNINGS_SINCE, ['r1', 0]], [SCOPE_WARNINGS_SINCE, ['r1', 5]]])('%s seeks by index: no table scan, no sort', (sql, params) => {
  const conn = history([]);
  const plan = (conn.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...params) as { detail: string }[]).map((row) => row.detail);
  expect(plan.filter((detail) => /\bSCAN\b|TEMP B-TREE/.test(detail))).toEqual([]);
});
