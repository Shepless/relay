import { recordDispatchHandoff } from '../../src/pipeline/runtime';
import { renderEngineeringStandards, RPC_CATALOG, viewPatch } from '@relay-v3/contract';
import type { EngineToServer, RpcInput, RpcOutput, DispatchId, SliceId } from '@relay-v3/contract';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { OwnersStore, readOnboarding, RoadmapStore, writeOnboarding, writeSetup, openProjectDatabase } from '@relay-v3/storage';
import { afterEach, expect, test, vi, describe } from 'vitest';
import { addOrigin, commit, copyEmptyGitRepo, fakeGitHub, sh, tempRepo, testWorktrees } from '../_helpers/git';
import type { RunCommand } from '../../src/git/github';
import { rpc, testEngine } from '../_helpers/views';
import { withinBudget } from '@relay-v3/storage/testing';
import type { Changes } from '../../src/views/hub';
import { plainConnection } from '../_helpers/pipeline';
import { projectHandlers, RELEASES, RUNS, releasesSource, sliceSource } from '../../src/views/project-handlers';
import { planSource, quickTasksSource } from '../../src/views/plan';
import { workRailSource } from '../../src/views/work-rail';
import { leasedBy, type LeaseClient } from '../../src/views/session';
import { settingsHandlers } from '../../src/views/settings-handlers';
import type { Machine } from '../../src/pipeline/machine-need';
import { setupHandlers } from '../../src/views/setup-handlers';

const made: { remove: () => void | Promise<void> }[] = [];
afterEach(async () => {
  for (const entry of made.splice(0).reverse()) await entry.remove();
});

const SLICE = '00000000-0000-4000-8000-0000000000a1' as SliceId;
const HELD_SLICE = '00000000-0000-4000-8000-0000000000a3' as SliceId;
const SPARE = '00000000-0000-4000-8000-0000000000a2' as SliceId;
const RUN = '00000000-0000-4000-8000-0000000000b1';
const RELEASE_RUN = '00000000-0000-4000-8000-0000000000b2';
const HELD_RUN = '00000000-0000-4000-8000-0000000000b3';

function engineOf(): ReturnType<typeof testEngine> {
  const engine = testEngine();
  made.push(engine);
  return engine;
}

/** The values pushed to subscription `subId`. */
const patches = (sent: EngineToServer[], subId: string) =>
  sent.flatMap((message) => (message.type === 'view.patch' && message.subId === subId ? [message.view.value] : []));
const settle = (): Promise<void> => new Promise(setImmediate);

/**
 * A slice with two checks, one run whose build ran the tests that met the first check and whose review, passed once
 * and now run again, approved it.
 */
/** What a step that ran nothing spent, as the lists read it. */
const UNUSED = { effort: null, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, thoughtTokens: 0, costUsd: 0, partialTelemetry: false, workerId: null };
/** What seeded dispatch `d1` spent and was handed: the compact summary only, never its inline text. */
const BUILD_USE = { workerId: 'w1', effort: 'high', inputTokens: 120, outputTokens: 30, cacheReadTokens: 10, cacheWriteTokens: 5, thoughtTokens: 2, costUsd: 0.5, partialTelemetry: true,
  handoff: { kind: 'plan', tokens: 9, preview: 'Do the build', fromStep: null } };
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

/** A later check run of the slice, in its `game` folder, that failed with exit code 1, its counts read and its output kept as a blob. */
function seedFailedCheck({ conn, blobs }: ReturnType<typeof testEngine>): void {
  const { hash } = blobs.put(`${'noise\n'.repeat(1_000)}FAIL views/chats.test.ts\n`);
  conn.prepare(`INSERT INTO check_runs (id, slice_id, dispatch_id, command, cwd, outcome, exit_code, counts_known, passed, failed, output_hash, created_at)
    VALUES (2, ?, 'd1', 'npm test', 'game', 'failed', 1, 1, 2, 1, ?, 16)`).run(SLICE, hash);
}

test('pipeline.slice shows the merge queue position, batch membership and the checks-off marker', async () => {
  const engine = engineOf();
  const pipeline = JSON.stringify({ steps: [{ step_name: 'merge', step_type: 'merge', enabled: true, checkBeforeMerge: false }] });
  engine.conn.db.exec(`${SEED}
    UPDATE slices SET hold_code = NULL, hold_message = NULL, hold_since = NULL, hold_detail_json = NULL, current_step = 'merge' WHERE id = '${SLICE}';
    UPDATE runs SET pipeline_json = '${pipeline}' WHERE id = '${RUN}';
    UPDATE pipeline_runtime SET merge_queue_seq = 2 WHERE slice_id = '${SLICE}';
    INSERT INTO slices (id, title, position, state, created_at, updated_at) VALUES ('${HELD_SLICE}', 'Head', 3, 'active', 1, 1);
    INSERT INTO runs (id, slice_id, objective, pipeline_json, state, created_at, updated_at) VALUES ('${HELD_RUN}', '${HELD_SLICE}', 'H', '{}', 'running', 1, 1);
    INSERT INTO pipeline_runtime (slice_id, run_id, merge_queue_seq, updated_at) VALUES ('${HELD_SLICE}', '${HELD_RUN}', 1, 1)`);
  const detail = async () => rpc(engine, 'pipeline.slice', { sliceId: SLICE });
  expect(await detail()).toMatchObject({ mergeActivity: { phase: 'queued', count: 1 }, checksOff: true });
  // The open view follows the head's batch check, a change to another slice's run only.
  await engine.session.receive({ type: 'view.sub', subId: 'own', view: { name: 'slice', sliceId: SLICE, projectId: 'p1' } });
  engine.conn.transaction(() => {
    engine.conn.prepare(`INSERT INTO step_dispatches (id, run_id, step_name, step_type, attempt, workflow_slug, workflow_kind, state, config_json, created_at, updated_at)
      VALUES ('dh', ?, 'merge', 'merge', 1, 'feature', 'delivery', 'running', ?, 5, 5)`)
      .run(HELD_RUN, JSON.stringify({ mergePhase: 'batch_checking', mergeCheck: { basis: 'rebased', slices: [HELD_SLICE, SLICE] } }));
    engine.conn.changed('step_dispatches', 'dh');
  });
  await settle();
  expect((patches(engine.sent, 'own') as RpcOutput<'pipeline.slice'>[]).map((slice) => slice.mergeActivity))
    .toEqual([{ phase: 'queued', count: 1 }, { phase: 'batch_checking', count: 2 }]);
  expect(await detail()).toMatchObject({ mergeActivity: { phase: 'batch_checking', count: 2 } });
  // A finished slice keeps its checks-off marker and shows no live merge progress.
  engine.conn.db.exec(`UPDATE slices SET state = 'completed' WHERE id = '${SLICE}'`);
  const finished = await detail();
  expect(finished).toMatchObject({ checksOff: true });
  expect(finished).not.toHaveProperty('mergeActivity');
});

test('roadmap, pipeline.slice, pipeline.runs and efficiency procedures answer from project.db', async () => {
  const engine = engineOf();
  engine.conn.db.exec(SEED);
  seedFailedCheck(engine);

  expect(await rpc(engine, 'roadmap.item', { target: 'slice', sliceId: SLICE })).toEqual({ title: 'Chats', plan: '# Chats' });
  await rpc(engine, 'roadmap.tick', { sliceId: SLICE, task: 2, done: true });
  expect(await rpc(engine, 'pipeline.slice', { sliceId: SLICE, limit: 1 })).toEqual({
    sliceId: SLICE, state: 'active', hold: { code: 'check_did_not_run', reason: 'The tests did not run', since: 7 },
    holdDetail: { code: 'check_did_not_run', stepName: 'tests', lastError: 'npm missing' }, nextRetryAt: 40,
    workflowSlug: 'feature', currentStep: null,
    steps: [
      { name: 'build', type: 'agent', status: 'succeeded', durationMs: 10, dispatchId: 'd1', sessionId: 'sess-build', agent: 'builder', startedAt: 10, endedAt: 20, runner: 'claude', model: 'opus', summary: null, attempt: 1, ...BUILD_USE },
      { name: 'review', type: 'review', status: 'running', durationMs: null, dispatchId: 'd2', sessionId: 'sess-review-2', agent: 'reviewer', startedAt: 25, endedAt: null, runner: null, model: null, summary: null, attempt: 2, ...UNUSED },
    ],
    lanes: [{ dispatchId: 'd2', sessionId: 'sess-review-2' }],
    checks: [
      { checkId: 'c1', n: 1, status: 'met', reason: null, evidence: ['npm test'], ruledBy: 'build', ruledAt: 15 },
      { checkId: 'c2', n: 2, status: 'unknown', reason: null, evidence: [], ruledBy: 'tests', ruledAt: 0 },
    ],
    // Reviews and check runs, newest first, with odd and even ids that never collide. A check run says how it truly ended: counts
    // never read are unknown, never 0/0, and a failure shows the end of its kept output.
    evidence: [
      { id: 7, checkId: null, kind: 'review', result: 'passed', text: 'review: approved', files: [], by: 'review', at: 25, current: true },
      { id: 5, checkId: null, kind: 'review', result: 'unknown', text: 'review: succeeded', files: [], by: 'review', at: 24, current: true },
      { id: 4, checkRunId: 2, highlights: ['FAIL views/chats.test.ts'], checkId: null, kind: 'tests', result: 'failed', text: expect.stringMatching(/^game: npm test: exited 1, 2 passed, 1 failed\n[a-z]*\n(noise\n)+FAIL views\/chats\.test\.ts$/),
        files: [], by: 'build', at: 16, current: true },
      { id: 2, checkRunId: 1, checkId: 'c1', kind: 'tests', result: 'passed', text: 'npm test: exit code unknown, counts unknown', files: [], by: 'build', at: 15, current: true },
    ],
    // The commit its steps left, until it lands.
    revisions: [{ n: 1, commit: 'b1d0c0de', at: 1, met: 1, total: 2, current: true, outcome: 'approved', outcomeText: null }],
    tasksDone: [2], events: [{ at: 6, kind: 'move', detail: '' }], more: true,
  });
  const detail = await rpc(engine, 'pipeline.slice', { sliceId: SLICE, limit: 1 });
  expect(detail.evidence.find((item) => item.id === 4)?.text.length).toBeLessThanOrEqual(2_000 + 'game: npm test: exited 1, 2 passed, 1 failed\n'.length);
  // Events of one instant are never split between pages, so `before` the oldest one shown skips none.
  engine.conn.db.exec(`INSERT INTO pipeline_events (slice_id, kind, at) VALUES ('${SLICE}', 'move', 900), ('${SLICE}', 'move', 900), ('${SLICE}', 'move', 900)`);
  const newest = await rpc(engine, 'pipeline.slice', { sliceId: SLICE, limit: 1 });
  expect([newest.events.length, newest.more]).toEqual([3, true]);
  expect((await rpc(engine, 'pipeline.slice', { sliceId: SLICE, before: 900, limit: 1 })).events.map((event) => event.at)).toEqual([6]);
  expect(await rpc(engine, 'pipeline.runs', { scope: 'list', sliceId: SLICE, limit: 1 })).toMatchObject({ total: 1, more: false });
  engine.conn.db.exec(`UPDATE slices SET landed_to = 'feedface' WHERE id = '${SLICE}'`);
  expect((await rpc(engine, 'pipeline.slice', { sliceId: SLICE, limit: 1 })).revisions.map((revision) => revision.commit)).toEqual(['feedface']);
  const run = {
    runId: RUN, sliceId: SLICE, sessionId: null, step: 'review', status: 'running', startedAt: 1, endedAt: null,
    steps: [
      { name: 'build', type: 'agent', status: 'succeeded', dispatchId: 'd1', sessionId: 'sess-build', agent: 'builder', startedAt: 10, endedAt: 20, runner: 'claude', model: 'opus', summary: null, attempt: 1, round: 1, verdict: null, ...BUILD_USE },
      // Both dual-review lanes, each with its own transcript.
      { name: 'review', type: 'review', status: 'succeeded', dispatchId: 'd0', sessionId: 'sess-review-1', agent: 'reviewer', startedAt: 22, endedAt: 24, runner: null, model: null, summary: null, attempt: 1, round: 1, verdict: null, ...UNUSED },
      { name: 'review', type: 'review', status: 'running', dispatchId: 'd2', sessionId: 'sess-review-2', agent: 'reviewer', startedAt: 25, endedAt: null, runner: null, model: null, summary: null, attempt: 2, round: 2, verdict: 'approve', ...UNUSED },
    ],
  };
  expect(await rpc(engine, 'pipeline.runs', { scope: 'list', sliceId: SLICE })).toEqual({ runs: [run], more: false, total: 1 });
  expect(await rpc(engine, 'pipeline.runs', { scope: 'list', limit: 1 })).toEqual({ runs: [run], more: false });
  expect(await rpc(engine, 'pipeline.runs', { scope: 'list', sliceId: SLICE, before: 1 })).toEqual({ runs: [], more: false, total: 1 });
  expect(await rpc(engine, 'pipeline.runs', { scope: 'one', runId: RUN as never })).toEqual({ runs: [run], more: false });
  engine.conn.db.exec("UPDATE runs SET state = 'failed', ended_at = 30");
  expect(await rpc(engine, 'pipeline.runs', { scope: 'one', runId: RUN as never })).toEqual({ runs: [{ ...run, status: 'failed', endedAt: 30 }], more: false });
  engine.conn.db.exec("UPDATE runs SET state = 'running', ended_at = NULL");
  const { rows } = await rpc(engine, 'efficiency.stepRankings', { since: 0, until: 100 });
  expect(rows).toMatchObject([{ workflowSlug: 'feature', stepName: 'build', model: 'opus', dispatches: 1, firstPassRate: 1, totalCostUsd: 0.5 }]);
  expect(await rpc(engine, 'efficiency.runMeasures', { runId: RUN as never })).toMatchObject({ activeMs: 1000, costUsd: 0.5 });

  await rpc(engine, 'roadmap.remove', { target: 'slice', sliceId: SPARE });
  await expect(rpc(engine, 'roadmap.item', { target: 'slice', sliceId: SPARE })).rejects.toThrow(`No slice ${SPARE}`);
});

test('pipeline.slice reads named check runs of the slice beyond its newest evidence', async () => {
  const engine = engineOf();
  engine.conn.db.exec(SEED);
  seedFailedCheck(engine);
  const add = engine.conn.prepare(`INSERT INTO check_runs (id, slice_id, dispatch_id, command, outcome, created_at) VALUES (?, ?, 'd1', 'npm test', 'passed', ?)`);
  for (let id = 3; id <= 60; id += 1) add.run(id, SLICE, 20 + id);
  add.run(61, SPARE, 90);
  const newest = await rpc(engine, 'pipeline.slice', { sliceId: SLICE });
  expect(newest.evidence).toHaveLength(50);
  expect(newest.evidence.some((item) => item.checkRunId === 2)).toBe(false);
  const named = await rpc(engine, 'pipeline.slice', { sliceId: SLICE, checkRunIds: [1, 2, 61] });
  expect(named.evidence.map((item) => item.checkRunId)).toEqual([2, 1]); // never another slice's
  expect(named.evidence[0]).toMatchObject({ result: 'failed', highlights: ['FAIL views/chats.test.ts'], text: expect.stringContaining('noise') });
  const { input } = RPC_CATALOG['pipeline.slice'];
  for (const size of [0, 51]) expect(input.safeParse({ sliceId: SLICE, checkRunIds: Array.from({ length: size }, (_, i) => i + 1) }).ok).toBe(false);
});

test('efficiency drill-downs answer one release\'s slices and one slice\'s waterfall, and an unknown release or slice is a clean not-found error', async () => {
  const engine = engineOf();
  engine.conn.db.exec(`${SEED}
    INSERT INTO releases (id, milestone_id, idempotency_key, title, target, state, created_at, updated_at) VALUES ('rel-1', 'm1', 'k1', 'First', 'git-tag', 'pending', 1, 1);
    UPDATE slices SET release_id = 'rel-1' WHERE id = '${SLICE}'`);
  expect(await rpc(engine, 'efficiency.releaseSlices', { releaseId: 'rel-1' })).toMatchObject({
    releaseId: 'rel-1', totalSlices: 1, truncated: false, slices: [{ sliceId: SLICE, dispatches: 3 }],
  });
  expect(await rpc(engine, 'efficiency.sliceWaterfall', { sliceId: SLICE, runId: RUN as never, limit: 1 })).toMatchObject({
    sliceId: SLICE, releaseId: 'rel-1', runId: RUN, truncated: true, steps: [{ dispatchId: 'd1', stepName: 'build' }],
  });
  const plan = await rpc(engine, 'roadmap.get', {});
  expect(plan.milestones.flatMap((milestone) => milestone.slices).map(({ sliceId, releaseId }) => [sliceId, releaseId]).find(([id]) => id === SLICE)).toEqual([SLICE, 'rel-1']);
  await expect(rpc(engine, 'efficiency.releaseSlices', { releaseId: 'nope' })).rejects.toThrow('No release nope');
  await expect(rpc(engine, 'efficiency.sliceWaterfall', { sliceId: SPARE.replace('a2', 'ff') as never })).rejects.toThrow('No slice');
});

test('pipeline.dispatchHandoff reads a step\'s inline text, a blob-backed one, and none for a step from before handoffs', async () => {
  const engine = engineOf();
  engine.conn.db.exec(SEED);
  const [inline, blobbed, legacy] = ['e1', 'e2', 'e3'].map((n) => `00000000-0000-4000-8000-0000000000${n}` as DispatchId) as [DispatchId, DispatchId, DispatchId];
  for (const [n, id] of [inline, blobbed, legacy].entries()) {
    engine.conn.db.exec(`INSERT INTO step_dispatches (id, run_id, step_name, step_type, attempt, state, created_at, updated_at) VALUES ('${id}', '${RUN}', 'extra${n}', 'agent', 1, 'done', 50, 50)`);
  }
  const long = 'x'.repeat(5000);
  recordDispatchHandoff(engine.conn, engine.blobs, inline, { kind: 'plan', text: 'Do the build', fromStep: null });
  recordDispatchHandoff(engine.conn, engine.blobs, blobbed, { kind: 'build_to_review', text: long, fromStep: 'build' });
  expect(await rpc(engine, 'pipeline.dispatchHandoff', { dispatchId: inline })).toEqual({ dispatchId: inline, kind: 'plan', tokens: 3, text: 'Do the build', fromStep: null });
  expect(await rpc(engine, 'pipeline.dispatchHandoff', { dispatchId: blobbed })).toMatchObject({ kind: 'build_to_review', tokens: 1250, text: long, fromStep: 'build' });
  expect(await rpc(engine, 'pipeline.dispatchHandoff', { dispatchId: legacy })).toEqual({ dispatchId: legacy, kind: null, tokens: 0, text: '', fromStep: null });
  await expect(rpc(engine, 'pipeline.dispatchHandoff', { dispatchId: '00000000-0000-4000-8000-0000000000ff' as DispatchId })).rejects.toThrow('No dispatch');
  const steps = (await rpc(engine, 'pipeline.runs', { scope: 'one', runId: RUN as never })).runs[0]?.steps ?? [];
  expect(steps.find((step) => step.dispatchId === blobbed)?.handoff).toEqual({ kind: 'build_to_review', tokens: 1250, preview: 'x'.repeat(300), fromStep: 'build' });
});

test('a slice tells its events from what they recorded, its reviews\' summaries and findings, its persisted check rulings, and none of a put-back run\'s steps', async () => {
  const engine = engineOf();
  engine.conn.db.exec(`${SEED}
    INSERT INTO runs (id, slice_id, objective, pipeline_json, state, created_at, updated_at) VALUES ('${HELD_RUN}', '${SLICE}', 'Chats', '{}', 'running', 30, 30);
    UPDATE runs SET state = 'failed', ended_at = 29 WHERE id = '${RUN}';
    UPDATE step_dispatches SET summary = 'Reads work; writes are missing.', findings_json = '["[high] src/chats.ts:4 No write path"]' WHERE id = 'd2';
    UPDATE acceptance_checks SET met = 1, ruled_by = 'build', ruled_at = 21 WHERE id = 1;
    UPDATE acceptance_checks SET met = 0, ruled_reason = 'Nothing is written', ruled_by = 'review', ruled_at = 31 WHERE id = 2;
    INSERT INTO pipeline_events (slice_id, kind, to_state, data_json, at) VALUES
      ('${SLICE}', 'start', 'active', '{"workflow":"feature"}', 7), ('${SLICE}', 'dispatch', 'active', '{"step":"review","attempt":2}', 8),
      ('${SLICE}', 'retry_scheduled', 'active', '{"until":0}', 9), ('${SLICE}', 'retry', 'active', '{"restartAt":"build","from":"review","reason":"Uncommitted work"}', 10),
      ('${SLICE}', 'move', 'active', '{"text":"Imported from v2"}', 11), ('${SLICE}', 'move', 'active', 'not json', 12),
      ('${SLICE}', 'move', 'active', '{"hold":{"code":"no_slot","reason":"No slot is free"}}', 13),
      ('${SLICE}', 'move', 'active', '{"holdReason":"Waiting on M1","reason":"Waiting on M1"}', 14), ('${SLICE}', 'retry_scheduled', 'active', '{"until":1e300}', 15);`);

  const detail = await rpc(engine, 'pipeline.slice', { sliceId: SLICE, limit: 11 });

  // A hold tells why once; an event that recorded nothing (or a time out of range) has no detail, and never throws.
  expect(detail.events.map((event) => event.detail)).toEqual(['', 'Waiting on M1', 'No slot is free', '', 'Imported from v2', 'restarts at Build · Uncommitted work',
    'until 1970-01-01T00:00:00.000Z', 'Review (attempt 2)', 'Feature workflow', '', '']);
  expect(detail.evidence[0]).toMatchObject({ kind: 'review', text: 'review: approved\nReads work; writes are missing.', findings: ['[high] src/chats.ts:4 No write path'] });
  expect(detail.checks).toEqual([
    { checkId: 'c1', n: 1, status: 'met', reason: null, evidence: ['npm test'], ruledBy: 'build', ruledAt: 21 },
    { checkId: 'c2', n: 2, status: 'not-met', reason: 'Nothing is written', evidence: [], ruledBy: 'review', ruledAt: 31 },
  ]);
  // The new run stands as the checks do now; the stopped one counts the check ruled met while it ran.
  expect(detail.revisions.map(({ n, met, total, outcome, outcomeText }) => ({ n, met, total, outcome, outcomeText }))).toEqual([
    { n: 2, met: 1, total: 2, outcome: null, outcomeText: null },
    { n: 1, met: 1, total: 2, outcome: 'approved', outcomeText: 'Reads work; writes are missing.' },
  ]);

  // A clock stepped back never gives a negative duration.
  engine.conn.db.exec(`INSERT INTO step_dispatches (id, run_id, step_name, step_type, attempt, state, created_at, updated_at, ended_at)
      VALUES ('d3', '${HELD_RUN}', 'build', 'agent', 1, 'stopped', 30, 30, 28);`);
  expect((await rpc(engine, 'pipeline.slice', { sliceId: SLICE })).steps).toEqual([{ name: 'build', type: 'agent', status: 'stopped', durationMs: 0, dispatchId: 'd3', sessionId: null, agent: null, startedAt: 30, endedAt: 28, runner: null, model: null, summary: null, attempt: 1, ...UNUSED }]);
  // The full workflow track: steps not yet reached are listed in order, repair only once dispatched.
  const workflow = { steps: ['build', 'test', 'repair', 'merge'].map((step) => ({ step_name: step, step_type: step === 'repair' ? 'repair' : 'agent', enabled: true })) };
  engine.conn.db.prepare('UPDATE runs SET pipeline_json = ? WHERE id = ?').run(JSON.stringify(workflow), HELD_RUN);
  expect((await rpc(engine, 'pipeline.slice', { sliceId: SLICE })).stepNames).toEqual(['build', 'test', 'merge']);
  engine.conn.db.exec(`UPDATE slices SET current_step = 'repair' WHERE id = '${SLICE}';
    INSERT INTO step_dispatches (id, run_id, step_name, step_type, attempt, state, created_at, updated_at)
      VALUES ('d4', '${HELD_RUN}', 'repair', 'repair', 1, 'running', 31, 31);`);
  expect((await rpc(engine, 'pipeline.slice', { sliceId: SLICE })).stepNames).toEqual(['build', 'test', 'repair', 'merge']);
  for (const state of ['planned', 'queued']) {
    engine.conn.db.exec(`UPDATE slices SET state = '${state}' WHERE id = '${SLICE}'`);
    const waiting = await rpc(engine, 'pipeline.slice', { sliceId: SLICE });
    expect([waiting.steps, waiting.stepNames]).toEqual([[], undefined]);
  }
});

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

test('settings procedures save project standards, checks and release settings, and suggest no registry release without a local registry', async () => {
  // The repository has a Dockerfile: with no local registry configured, nothing suggests a registry release.
  vi.stubEnv('RELAY_REGISTRY', '');
  made.push({ remove: () => { vi.unstubAllEnvs(); } });
  const engine = engineOf();
  mkdirSync(join(engine.dir, '.relay'));
  writeFileSync(join(engine.dir, '.relay', 'rules.md'), 'Repository rules.');
  writeFileSync(join(engine.dir, 'Dockerfile'), 'FROM node');

  await rpc(engine, 'project.onboarding', { op: 'setLegacyMode', mode: 'keep' });
  expect(await rpc(engine, 'roadmap.rules', { op: 'standards' })).toEqual({ rev: 0, rows: [], tokens: 0 });
  const rows = [{ do: 'Reuse', dont: 'Duplicate' }];
  const saved = await rpc(engine, 'roadmap.rules', { op: 'saveStandards', expectedRev: 0, rows });
  expect(saved).toEqual({ rev: 1, rows, tokens: renderEngineeringStandards([], rows).tokens });
  await expect(rpc(engine, 'roadmap.rules', { op: 'saveStandards', expectedRev: 0, rows: [] })).rejects.toThrow('Reload before saving');
  expect(await rpc(engine, 'roadmap.rules', { op: 'standards' })).toEqual(saved);
  expect(await rpc(engine, 'roadmap.rules', { op: 'saveStandards', expectedRev: 1, rows: [] })).toEqual({ rev: 2, rows: [], tokens: 0 });

  engine.conn.db.exec("INSERT INTO baselines (commit_id, outcome, created_at) VALUES ('c1', 'failed', 7)");
  expect(await rpc(engine, 'pipeline.tests', { op: 'set', command: 'npm test' })).toEqual({ checks: [{ cwd: '.', command: 'npm test' }], command: 'npm test', standing: 'failing', parallel: { enabled: true, collisions: 0 } });
  expect(await rpc(engine, 'pipeline.tests', { op: 'get' })).toEqual({
    checks: [{ cwd: '.', command: 'npm test' }], command: 'npm test', standing: 'failing', parallel: { enabled: true, collisions: 0 },
  });
  expect(await rpc(engine, 'pipeline.baseline', {})).toEqual({ standing: 'failing', checkedAt: 7 });

  expect(await rpc(engine, 'integrations.bindings', { op: 'get' })).toMatchObject({ deployment: { target: { integrationKey: 'relay', mode: 'none' }, source: 'detected', problem: null } });

  const settings = { byItself: true, pullRequests: false, deliveryMode: 'direct', prMergeMode: 'manual', milestoneMergeMode: 'direct', releasePolicy: 'auto_on_milestone', autoPush: true };
  expect(await rpc(engine, 'release.settings', { op: 'set', changes: { byItself: true } })).toEqual({ settings });
  expect(await rpc(engine, 'release.settings', { op: 'get' })).toEqual({ settings });
});

test('onboarding-owner-readiness: project.onboarding tracks code and approval independently of migration and dismissal', async () => {
  const engine = engineOf();
  expect(await rpc(engine, 'project.onboarding', { op: 'get' })).toMatchObject({ ownersConfigured: false, hasCode: null, checksCount: 0, worktreeEnv: false, livingDocsCount: 0, legacyRelay: null, migrationPending: false, mode: 'paused', pending: true, dismissedAt: null });

  copyEmptyGitRepo(engine.dir);
  mkdirSync(join(engine.dir, '.relay', 'knowledge', 'ui'), { recursive: true });
  writeFileSync(join(engine.dir, '.relay', 'rules.md'), 'Retired rules');
  expect(await rpc(engine, 'project.onboarding', { op: 'get' })).toMatchObject({ hasCode: false, legacyRelay: null, migrationPending: false });

  writeFileSync(join(engine.dir, '.relay', 'knowledge', 'ui', 'topic.md'), 'x');
  writeFileSync(join(engine.dir, '.relay', 'release.json'), '{}');
  engine.conn.transaction(() => writeSetup(engine.conn, { localFiles: ['apps/web/.env.local'] }));
  await rpc(engine, 'pipeline.tests', { op: 'set', command: 'true' });
  expect(await rpc(engine, 'project.onboarding', { op: 'get' })).toMatchObject({
    checksCount: 1, worktreeEnv: true, migrationPending: true, pending: true,
    legacyRelay: { releaseFile: true, knowledgeCount: 1, files: ['knowledge/ui/topic.md', 'release.json'] },
  });

  // A folder the owner chose to ignore is still listed, but asks for no migration; the missing Living Docs still do.
  engine.conn.transaction(() => writeOnboarding(engine.conn, { state: { ...readOnboarding(engine.conn).state, legacyChoice: 'ignore' } }));
  expect(await rpc(engine, 'project.onboarding', { op: 'get' })).toMatchObject({ mode: 'paused', legacyRelay: { releaseFile: true }, migrationPending: false, pending: true });

  expect(await rpc(engine, 'project.onboarding', { op: 'dismiss' })).toMatchObject({
    pending: false, dismissedAt: expect.any(Number), ownersConfigured: false, hasCode: false,
  });

  writeFileSync(join(engine.dir, 'logic.unknown'), 'value := 42');
  sh(engine.dir, 'add', 'logic.unknown');
  sh(engine.dir, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '--no-gpg-sign', '-m', 'First code');
  expect(await rpc(engine, 'project.onboarding', { op: 'complete' })).toMatchObject({
    pending: false, ownersConfigured: false, hasCode: true,
  });

  const owners = new OwnersStore(engine.conn);
  const base = sh(engine.dir, 'rev-parse', 'HEAD');
  owners.saveApproved(0, base, [{ id: 'logic', job: 'Logic', paths: ['logic.unknown'], protectedPatterns: ['compute('], pureRoots: [] }],
    new Map([['logic', new Map([['compute(', 0]])]]));
  owners.saveApproved(1, base, [], new Map());
  expect(await rpc(engine, 'project.onboarding', { op: 'get' })).toMatchObject({ pending: false, ownersConfigured: true, hasCode: true });
});

test('integrations.bindings answers every Area, binds and resets them, and refuses what the catalog or the repository does not allow', async () => {
  const engine = engineOf();
  writeFileSync(join(engine.dir, 'Dockerfile'), 'FROM node');
  const outside = mkdtempSync(join(tmpdir(), 'relay-outside-'));
  made.push({ remove: () => rmSync(outside, { recursive: true, force: true }) });
  writeFileSync(join(outside, 'Dockerfile'), 'FROM node');
  symlinkSync(join(outside, 'Dockerfile'), join(engine.dir, 'Linked'));

  expect(await rpc(engine, 'integrations.bindings', { op: 'get' })).toMatchObject({
    deployment: { source: 'detected', problem: null },
    preview: { integrationKey: 'local-docker', connectionId: null, source: 'default' },
    events: { integrationKey: 'relay', connectionId: null, source: 'default' },
    work: { integrationKey: 'relay-local', connectionId: null, source: 'default' },
  });
  // An Area takes only an integration that serves it; a registry deployment needs its connection, and its build files lie inside the repository.
  await expect(rpc(engine, 'integrations.bindings', { op: 'save', binding: { area: 'events', integrationKey: 'docker-registry' } })).rejects.toThrow('docker-registry does not serve events');
  await expect(rpc(engine, 'integrations.bindings', { op: 'save', binding: { area: 'deployment', integrationKey: 'docker-registry', registry: 'ghcr.io', image: 'team/app' } }))
    .rejects.toThrow('needs a connectionId');
  const registry = { area: 'deployment', integrationKey: 'docker-registry', connectionId: 'c1', registry: 'ghcr.io', image: 'team/app' } as const;
  await expect(rpc(engine, 'integrations.bindings', { op: 'save', binding: { ...registry, dockerfile: 'Linked' } })).rejects.toThrow('not inside the repository');
  await expect(rpc(engine, 'integrations.bindings', { op: 'save', binding: { ...registry, context: 'Dockerfile' } })).rejects.toThrow('has no folder');

  expect(await rpc(engine, 'integrations.bindings', { op: 'save', binding: { ...registry, dockerfile: 'Dockerfile' } })).toMatchObject({
    deployment: { target: { integrationKey: 'docker-registry', connectionId: 'c1', registry: 'ghcr.io', image: 'team/app', dockerfile: 'Dockerfile' }, source: 'saved', problem: null },
  });
  expect(await rpc(engine, 'integrations.bindings', { op: 'save', binding: { area: 'preview', integrationKey: 'local-docker' } })).toMatchObject({
    preview: { integrationKey: 'local-docker', source: 'saved' },
  });
  // Saving the Work Source leaves the deployment and the settings stored beside it alone; a choice Relay no longer offers is refused, not replaced.
  await expect(rpc(engine, 'integrations.bindings', { op: 'save', binding: { area: 'work', integrationKey: 'local-docker' } })).rejects.toThrow('local-docker does not serve work');
  engine.conn.db.exec("INSERT INTO project_integrations (area, integration_key, connection_id, config_json, updated_at) VALUES ('work', 'relay-local', NULL, '{\"keep\":1}', 1)");
  expect(await rpc(engine, 'integrations.bindings', { op: 'save', binding: { area: 'work', integrationKey: 'relay-local' } })).toMatchObject({
    work: { integrationKey: 'relay-local', source: 'saved' }, deployment: { target: { integrationKey: 'docker-registry', registry: 'ghcr.io' }, source: 'saved' },
  });
  expect(engine.conn.prepare("SELECT config_json AS c FROM project_integrations WHERE area = 'work'").get()).toEqual({ c: '{"keep":1}' });
  engine.conn.db.exec("UPDATE project_integrations SET integration_key = 'gone' WHERE area = 'work'");
  // A choice Relay no longer offers is flagged in place, so the other Areas (the deployment included) still read.
  const stale = await rpc(engine, 'integrations.bindings', { op: 'get' });
  expect(stale).toMatchObject({
    work: { integrationKey: 'gone', source: 'saved', problem: expect.stringContaining('saved work choice "gone" is not available') },
    deployment: { target: { integrationKey: 'docker-registry' }, source: 'saved' }, preview: { integrationKey: 'local-docker', source: 'saved' },
  });
  expect(stale.preview).not.toHaveProperty('problem');
  expect(await rpc(engine, 'integrations.bindings', { op: 'reset', area: 'work' })).toMatchObject({ work: { integrationKey: 'relay-local', source: 'default' } });
  // A saved registry whose Dockerfile has since gone is flagged on read, not refused.
  rmSync(join(engine.dir, 'Dockerfile'));
  expect(await rpc(engine, 'integrations.bindings', { op: 'get' })).toMatchObject({ deployment: { source: 'saved', problem: 'The repository has no file Dockerfile' } });
  // One that can no longer be read says so, so the publisher shown in its place is not taken for the saved one.
  engine.conn.db.exec("UPDATE project_integrations SET config_json = '{' WHERE area = 'deployment'");
  expect((await rpc(engine, 'integrations.bindings', { op: 'get' })).deployment).toMatchObject({ source: 'saved', unreadable: true, problem: expect.stringContaining('cannot be read') });

  expect(await rpc(engine, 'integrations.bindings', { op: 'reset', area: 'preview' })).toMatchObject({ preview: { source: 'default' } });
  expect(await rpc(engine, 'integrations.bindings', { op: 'reset', area: 'deployment' })).toMatchObject({ deployment: { source: 'detected' } });
  // A legacy `release_target` (as v2 or an earlier setting left it) is cleared by the reset rather than read back as saved.
  engine.conn.db.exec(`UPDATE project_settings SET release_target = '{"kind":"none"}'`);
  expect(await rpc(engine, 'integrations.bindings', { op: 'reset', area: 'deployment' })).toMatchObject({ deployment: { source: 'detected' } });
});

test('integrations.bindings checks every companion\'s build files inside the repository, round-trips the list, and suggests what Compose builds', async () => {
  const engine = engineOf();
  const outside = mkdtempSync(join(tmpdir(), 'relay-outside-'));
  made.push({ remove: () => rmSync(outside, { recursive: true, force: true }) });
  writeFileSync(join(outside, 'Dockerfile'), 'FROM node');
  mkdirSync(join(engine.dir, 'updater'));
  writeFileSync(join(engine.dir, 'Dockerfile'), 'FROM node');
  writeFileSync(join(engine.dir, 'updater', 'Dockerfile'), 'FROM node');
  symlinkSync(join(outside, 'Dockerfile'), join(engine.dir, 'updater', 'Linked'));
  symlinkSync(outside, join(engine.dir, 'linked-context'));
  writeFileSync(join(engine.dir, 'compose.yml'), 'services:\n  app:\n    build: .\n    image: team/app\n  updater:\n    build: ./updater\n    image: team/updater\n');
  const registry = { area: 'deployment', integrationKey: 'docker-registry', connectionId: 'c1', registry: 'ghcr.io', image: 'team/app', dockerfile: 'Dockerfile' } as const;
  const updater = { id: 'updater', label: 'Updater', image: 'team/updater', tagMode: 'release', publishPolicy: 'always', dockerfile: 'updater/Dockerfile', context: 'updater' } as const;
  const save = (companion: object) => rpc(engine, 'integrations.bindings', { op: 'save', binding: { ...registry, companions: [companion as typeof updater] } });

  const suggested = await rpc(engine, 'integrations.bindings', { op: 'save', binding: registry });
  expect(suggested.deployment.suggestedCompanions).toMatchObject([{ id: 'updater', image: 'team/updater', dockerfile: 'updater/Dockerfile', context: 'updater', source: 'compose.yml (service: updater)' }]);

  await expect(save({ ...updater, dockerfile: 'updater/Linked' })).rejects.toThrow('Dockerfile of companion updater updater/Linked is not inside the repository');
  await expect(save({ ...updater, context: 'linked-context' })).rejects.toThrow('build context of companion updater linked-context is not inside the repository');
  await expect(save({ ...updater, dockerfile: 'updater/Missing' })).rejects.toThrow('has no file updater/Missing');
  await expect(save({ ...updater, context: '../x' })).rejects.toThrow('inside the repository');

  const bound = await save(updater);
  expect(bound.deployment).toMatchObject({ target: { companions: [updater] }, source: 'saved', problem: null });
  expect(bound.deployment.suggestedCompanions).toBeUndefined();
  // A companion whose Dockerfile has since gone is flagged on read, not refused.
  rmSync(join(engine.dir, 'updater', 'Dockerfile'));
  expect((await rpc(engine, 'integrations.bindings', { op: 'get' })).deployment.problem).toBe('The repository has no file updater/Dockerfile');
});

/** What `git` and `gh` printed, captured verbatim from a repository on GitHub (signed out, then signed in). */
const CAPTURED = {
  'git remote get-url origin': 'https://github.com/Shepless/relay.git\n',
  'gh auth status': 'You are not logged into any GitHub hosts. To log in, run: gh auth login\n',
  'gh pr list --state open --json number,title,url --limit 50': '[{"number":14,"title":"Relay 0.6.0: the new engine and the redesigned panel","url":"https://github.com/Shepless/relay/pull/14"},{"number":13,"title":"feat(team): add Reset Agent to Default and retire stale-runner processes","url":"https://github.com/Shepless/relay/pull/13"}]\n',
} as const;

test('pull requests can be opened only once the GitHub CLI is signed in, and then list the open ones', async () => {
  const { conn, dir } = engineOf();
  let signedIn = false;
  const handlers = settingsHandlers(conn, dir, (command, args) => {
    const line = `${command} ${args.join(' ')}` as keyof typeof CAPTURED;
    const failed = line === 'gh auth status' && !signedIn; // gh prints its refusal on stderr and exits 1
    return Promise.resolve(failed ? { ok: false, reason: CAPTURED[line].trim() } : { ok: true, stdout: CAPTURED[line] });
  });
  const signedOut = 'You are not logged into any GitHub hosts. To log in, run: gh auth login';
  expect(await handlers['release.pullRequests']({})).toEqual({ canOpen: false, reason: signedOut, open: [] });
  await expect(handlers['release.settings']({ op: 'set', changes: { pullRequests: true } })).rejects.toThrow(signedOut);

  signedIn = true;
  expect(await handlers['release.pullRequests']({})).toEqual({ canOpen: true, reason: null, open: [
    { number: 14, title: 'Relay 0.6.0: the new engine and the redesigned panel', url: 'https://github.com/Shepless/relay/pull/14' },
    { number: 13, title: 'feat(team): add Reset Agent to Default and retire stale-runner processes', url: 'https://github.com/Shepless/relay/pull/13' },
  ] });
  expect(await handlers['release.settings']({ op: 'set', changes: { pullRequests: true } })).toMatchObject({ settings: { byItself: false, pullRequests: true, deliveryMode: 'pull_request' } });
});

test('release.settings validates the target branch, keeps all five delivery settings with the older two in step, and reports whether the checkout is on the target', async () => {
  const { repo, cleanup } = tempRepo();
  const engine = engineOf();
  made.push({ remove: cleanup });
  const offline = (): Promise<{ ok: false; reason: string }> => Promise.resolve({ ok: false, reason: 'no GitHub' });
  const handlers = settingsHandlers(engine.conn, repo, offline);
  const set = (changes: Extract<RpcInput<'release.settings'>, { op: 'set' }>['changes']) => handlers['release.settings']({ op: 'set', changes });
  sh(repo, 'branch', 'staging');

  await expect(set({ targetBranch: '-x' })).rejects.toThrow('That branch name isn’t valid');
  await expect(set({ targetBranch: 'nowhere' })).rejects.toThrow('That branch doesn’t exist');
  await expect(set({ deliveryMode: 'pull_request' })).rejects.toThrow('no GitHub remote');
  await expect(set({ milestoneMergeMode: 'pull_request' })).rejects.toThrow('no GitHub remote');
  expect(await set({ targetBranch: 'main' })).toMatchObject({ settings: { targetBranch: 'main' }, status: { checkoutBranch: 'main', checkoutMatchesTarget: true, github: { connected: false, reason: 'The repository has no GitHub remote named origin' } } });

  const kept = await set({ targetBranch: 'staging', deliveryMode: 'milestone_branch', prMergeMode: 'auto', milestoneMergeMode: 'direct', releasePolicy: 'auto_on_milestone' });
  expect(kept).toMatchObject({
    settings: { targetBranch: 'staging', deliveryMode: 'milestone_branch', prMergeMode: 'auto', milestoneMergeMode: 'direct', releasePolicy: 'auto_on_milestone', byItself: true, pullRequests: false },
    status: { checkoutBranch: 'main', checkoutMatchesTarget: false },
  });
  expect(engine.conn.db.prepare('SELECT release_by_itself AS a, merge_pull_requests AS b FROM project_settings').get()).toEqual({ a: 1, b: 0 });
  expect((await set({ byItself: false })).settings).toMatchObject({ releasePolicy: 'manual', byItself: false, targetBranch: 'staging', autoPush: true });
  expect((await set({ autoPush: false })).settings).toMatchObject({ autoPush: false, deliveryMode: 'milestone_branch' });

  engine.conn.db.exec(`${SEED}; UPDATE pipeline_runtime SET merge_queue_seq = 1`);
  await expect(set({ targetBranch: 'main' })).rejects.toThrow('being merged');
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

test('pipeline.tests run checks the repository, keeps each run\'s exit, classification and output, keeps HEAD\'s baseline and pushes it to the baseline view; unconfigured, it refuses', async () => {
  const { repo, cleanup } = tempRepo();
  made.push({ remove: cleanup });
  const engine = testEngine({}, undefined, undefined, undefined, repo);
  made.push(engine);
  await engine.session.receive({ type: 'view.sub', subId: 'baseline', view: { name: 'baseline', projectId: 'p1' } });
  await expect(rpc(engine, 'pipeline.tests', { op: 'run' })).rejects.toThrow('The project has no check command: set one in Project settings');

  await rpc(engine, 'pipeline.tests', { op: 'set', command: 'cat fixed' });
  expect(await rpc(engine, 'pipeline.tests', { op: 'run' })).toMatchObject({ command: 'cat fixed', standing: 'failing' });
  writeFileSync(join(repo, 'fixed'), '');
  // Two runs asked for at once share one run of the check.
  const both = await Promise.all([rpc(engine, 'pipeline.tests', { op: 'run' }), rpc(engine, 'pipeline.tests', { op: 'run' })]);
  expect(both).toEqual([expect.objectContaining({ command: 'cat fixed', standing: 'passing' }), expect.objectContaining({ command: 'cat fixed', standing: 'passing' })]);
  await settle();

  const runs = engine.conn.prepare(`SELECT slice_id AS sliceId, outcome, exit_code AS exitCode, classification, output_hash AS hash, created_at AS at
    FROM check_runs ORDER BY id`).all() as { hash: string | null }[];
  expect(runs).toMatchObject([
    { sliceId: null, outcome: 'failed', exitCode: 1, classification: 'tests_failed', at: 42 },
    { sliceId: null, outcome: 'passed', exitCode: 0, classification: 'passed', hash: null, at: 42 }, // `cat` of an empty file prints nothing
  ]);
  const detail = engine.blobs.read(runs[0]?.hash ?? '').trim();
  expect(detail).toContain('fixed: No such file or directory');
  expect(engine.conn.prepare('SELECT commit_id AS commitId, outcome FROM baselines').all()).toEqual([{ commitId: sh(repo, 'rev-parse', 'HEAD'), outcome: 'passed' }]);
  expect(patches(engine.sent, 'baseline')).toEqual([
    { standing: 'unknown', checkedAt: null },
    { standing: 'failing', checkedAt: 42, checkLabel: 'cat fixed', highlights: [detail], detail },
    { standing: 'passing', checkedAt: 42 },
  ]);
  // An engine not told where the repository is cannot run it.
  await expect(settingsHandlers(engine.conn, undefined)['pipeline.tests']({ op: 'run' })).rejects.toThrow('not told where the repository is');
});

test('pipeline.tests run keeps no baseline when main moved under it, and the drain stops a run without recording it', async () => {
  const { repo, cleanup } = tempRepo();
  made.push({ remove: cleanup });
  const engine = testEngine({}, undefined, undefined, undefined, repo);
  made.push(engine);
  await rpc(engine, 'pipeline.tests', { op: 'set', command: 'git commit --allow-empty -q -m landed' });
  await expect(rpc(engine, 'pipeline.tests', { op: 'run' })).rejects.toThrow('Main moved while the tests ran: run them again');
  expect(engine.conn.prepare('SELECT count(*) AS n FROM check_runs').get()).toEqual({ n: 1 });
  expect(engine.conn.prepare('SELECT count(*) AS n FROM baselines').get()).toEqual({ n: 0 });

  await rpc(engine, 'pipeline.tests', { op: 'set', command: 'exec sleep 30' });
  const running = rpc(engine, 'pipeline.tests', { op: 'run' });
  await engine.session.drain();
  await expect(running).rejects.toThrow('The check was stopped before it finished');
  expect(engine.sent.at(-1)).toEqual({ type: 'lifecycle.drained' });
});

test('pipeline.runs tells each parallel lane its own ruling, summary and status, numbered by round and lane', async () => {
  const engine = engineOf();
  engine.conn.db.exec(`${SEED}
    DELETE FROM step_dispatches WHERE step_name = 'review';
    INSERT INTO step_dispatches (id, run_id, step_name, step_type, attempt, workflow_slug, workflow_kind, state, outcome, verdict, summary, config_json, created_at, updated_at, ended_at) VALUES
      ('l1', '${RUN}', 'review', 'review', 1, 'feature', 'delivery', 'ended', 'succeeded', 'changes_needed', 'Fix it.\n\nApproved.', '{"round":"x","lane":0,"merged":1,"own":{"summary":"Fix it."}}', 30, 31, 31),
      ('l2', '${RUN}', 'review', 'review', 2, 'feature', 'delivery', 'ended', 'succeeded', 'approve', 'Approved.', '{"round":"x","lane":1}', 30, 31, 31);`);
  const { runs } = await rpc(engine, 'pipeline.runs', { scope: 'one', runId: RUN as never });
  expect(runs[0]?.steps?.filter((step) => step.name === 'review').map(({ status, verdict, summary, round, lane, laneCount }) => [status, verdict, summary, round, lane, laneCount])).toEqual([
    ['failed', 'changes_needed', 'Fix it.', 1, 1, 2],
    ['succeeded', 'approve', 'Approved.', 1, 2, 2],
  ]);
  // The slice itself tells the round's one merged ruling, though the approving lane has the higher attempt and the same times.
  const slice = await rpc(engine, 'pipeline.slice', { sliceId: SLICE });
  expect(slice.revisions[0]).toMatchObject({ outcome: 'changes', outcomeText: 'Fix it.\n\nApproved.' });
  expect(slice.evidence.filter((item) => item.kind === 'review').map((item) => item.text)).toEqual(['review: changes\nFix it.\n\nApproved.']);
  expect(slice.evidence[0]?.kind).toBe('review');
  expect(slice.steps.find((step) => step.name === 'review')).toMatchObject({ status: 'failed', summary: 'Fix it.\n\nApproved.' });
});

test('the slice and releases views read within a fixed number of indexed statements', async () => {
  const engine = engineOf();
  const { conn, blobs } = engine;
  conn.db.exec(`${SEED}
    INSERT INTO releases (id, milestone_id, idempotency_key, title, target, state, notes, data_json, created_at, updated_at, released_at)
      VALUES ('r1', 'm1', 'm1:1', 'Views', 'tag', 'awaiting_gate', '', '{}', 1, 3, NULL), ('r0', 'm1', 'm1:0', 'Old', 'tag', 'released', '', '{}', 1, 2, 2);
    INSERT INTO runs (id, objective, pipeline_json, state, release_id, created_at, updated_at)
      VALUES ('${RELEASE_RUN}', 'Release', '{"steps":[{"step_name":"release_gate","step_type":"gate","enabled":true}]}', 'active', 'r1', 3, 3);`);
  seedFailedCheck(engine);
  const allowScans = { json_each: 'walks only the changed ids' };
  const source = (db: typeof conn.db) => sliceSource({ prepare: (sql) => db.prepare(sql) }, SLICE, blobs);
  const current = await withinBudget(conn.db, { maxQueries: 12 }, (db) => source(db).load());
  await withinBudget(conn.db, { maxQueries: 12, allowScans }, (db) => projectHandlers(plainConnection(db), () => 1)['pipeline.slice']({ sliceId: SLICE, checkRunIds: [1] }));
  // A change that touches the slice: up to three probes, then the one reload (which reads the effective attachments too).
  const touching: Changes = new Map<string, ReadonlySet<string | number>>([['runs', new Set([RUN])], ['step_dispatches', new Set(['d1'])], ['check_runs', new Set([1])]]);
  await withinBudget(conn.db, { maxQueries: 15, allowScans }, (db) => source(db).update(current, touching));
  const releaseScans = { ...allowScans, r: 'the partial releases_open index holds only the open releases, all of which the list shows' };
  await withinBudget(conn.db, { maxQueries: 7, allowScans: releaseScans }, (db) => releasesSource({ prepare: (sql) => db.prepare(sql) }).load());
  // A page of runs and every one of their dispatches with its worker session: the page, then one batched read, however many runs.
  const listed = await withinBudget(conn.db, { maxQueries: 2, allowScans }, (db) => projectHandlers(plainConnection(db), () => 1)['pipeline.runs']({ scope: 'list' }));
  expect(listed.runs.flatMap((run) => run.steps ?? []).map((step) => step.sessionId)).toEqual(['sess-build', 'sess-review-1', 'sess-review-2']);
});

test('a worker session starting after its dispatch was announced pushes its id to the owning slice\'s view only', async () => {
  const engine = engineOf();
  const { conn, session, sent } = engine;
  conn.db.exec(SEED);
  await session.receive({ type: 'view.sub', subId: 'own', view: { name: 'slice', sliceId: SLICE, projectId: 'p1' } });
  await session.receive({ type: 'view.sub', subId: 'spare', view: { name: 'slice', sliceId: SPARE, projectId: 'p1' } });
  // As `SessionRecords` opens a worker's session: only `sessions` is announced.
  conn.transaction(() => {
    conn.prepare("INSERT INTO sessions (id, agent_name, runner_kind, dispatch_id, state, created_at, updated_at) VALUES ('sess-review-3', 'reviewer', 'claude', 'd2', 'active', 27, 27)").run();
    conn.changed('sessions', 'sess-review-3');
  });
  await settle();
  const sessions = (patches(sent, 'own') as RpcOutput<'pipeline.slice'>[]).map((slice) => slice.steps.map((step) => step.sessionId));
  expect(sessions).toEqual([['sess-build', 'sess-review-2'], ['sess-build', 'sess-review-3']]);
  // The running lanes carry the same session, so a lane whose step name hides it behind a higher attempt still changes the view.
  expect((patches(sent, 'own') as RpcOutput<'pipeline.slice'>[]).map((slice) => slice.lanes)).toEqual([
    [{ dispatchId: 'd2', sessionId: 'sess-review-2' }], [{ dispatchId: 'd2', sessionId: 'sess-review-3' }],
  ]);
  expect(patches(sent, 'spare')).toHaveLength(1);
});

test('a milestone\'s attachments reach the open views of its own slices live, and of no other milestone\'s', async () => {
  const OTHER = '00000000-0000-4000-8000-0000000000a3';
  const engine = engineOf();
  const { conn, session, sent } = engine;
  conn.db.exec(`${SEED}
    INSERT INTO milestones (id, title, position, created_at, updated_at) VALUES ('m2', 'Elsewhere', 2, 1, 1);
    INSERT INTO slices (id, milestone_id, title, position, state, spec_markdown, created_at, updated_at) VALUES ('${OTHER}', 'm2', 'Other', 1, 'planned', '', 1, 1);`);
  await session.receive({ type: 'view.sub', subId: 'own', view: { name: 'slice', sliceId: SLICE, projectId: 'p1' } });
  await session.receive({ type: 'view.sub', subId: 'other', view: { name: 'slice', sliceId: OTHER, projectId: 'p1' } });
  const roadmap = new RoadmapStore(conn, () => 1);
  const revision = (table: 'slices' | 'milestones', id: string): number => (conn.prepare(`SELECT revision FROM ${table} WHERE id = ?`).get(id) as { revision: number }).revision;
  const attachments = () => (patches(sent, 'own') as RpcOutput<'pipeline.slice'>[]).map((slice) => slice.attachments);

  roadmap.attachRecord('milestones', 'm1', revision('milestones', 'm1'), 'reports/spec.md', 'Scope');
  await settle();
  roadmap.attachRecord('slices', SLICE, revision('slices', SLICE), 'designs/home.html');
  await settle();
  roadmap.detachRecord('milestones', 'm1', revision('milestones', 'm1'), 'reports/spec.md');
  await settle();

  const spec = { path: 'reports/spec.md', kind: 'report', note: 'Scope', source: 'milestone' };
  const home = { path: 'designs/home.html', kind: 'design', note: '', source: 'slice' };
  expect(attachments()).toEqual([undefined, [spec], [home, spec], [home]]);
  expect(patches(sent, 'other')).toHaveLength(1);
});

test('baseline, slice and releases views push their changes live, releases.state shown as stored, with the publish phase a release is in', async () => {
  const engine = engineOf();
  const { conn, session, sent } = engine;
  const workflow = { steps: [
    { step_name: 'release_notes', step_type: 'agent', enabled: true },
    { step_name: 'release_gate', step_type: 'gate', enabled: true },
    { step_name: 'release_publish', step_type: 'adapter', enabled: true },
  ] };
  conn.db.exec(`${SEED}
    INSERT INTO milestones (id, code, title, position, created_at, updated_at) VALUES ('m2', 'M2', 'Ship', 2, 1, 1), ('m0', NULL, 'Old', 0, 1, 1), ('m3', 'M3', 'Publish', 3, 1, 1);
    INSERT INTO releases (id, milestone_id, idempotency_key, title, target, state, notes, commit_id, data_json, created_at, updated_at, released_at) VALUES
      ('rel-1', 'm1', 'v2-release:rel-1', 'Views', 'v2', 'awaiting_gate', 'Notes', NULL, '{"runs":[]}', 1, 3, NULL),
      ('rel-0', 'm0', 'v2-release:rel-0', 'Old', 'v2', 'released', '', NULL, '{"runs":[]}', 1, 2, 2),
      ('rel-2', 'm0', 'v2-release:rel-2', 'Shipped', 'v2', 'released', '', 'b00b001', '{"runs":[]}', 1, 5, 5),
      ('r2', 'm2', 'm2:1', 'Ship', 'tag', 'awaiting_gate', '', 'c0ffee1', '{"notYet":true,"notYetNote":"After lunch"}', 1, 4, NULL),
      ('r3', 'm3', 'm3:1', 'Publish', 'tag', 'held', '', NULL, '{"publishPhase":"push"}', 1, 2, NULL);
    INSERT INTO runs (id, objective, pipeline_json, state, release_id, created_at, updated_at, ended_at)
      VALUES ('${RELEASE_RUN}', 'Release m2:1', '${JSON.stringify(workflow)}', 'active', 'r2', 3, 3, NULL),
        ('${HELD_RUN}', 'Release m3:1', '${JSON.stringify(workflow)}', 'active', 'r3', 3, 3, NULL),
        ('00000000-0000-4000-8000-0000000000b4', 'Release old', '${JSON.stringify(workflow)}', 'failed', 'rel-2', 2, 2, 2),
        ('00000000-0000-4000-8000-0000000000b5', 'Release shipped', '${JSON.stringify(workflow)}', 'completed', 'rel-2', 4, 5, 5);
    INSERT INTO step_dispatches (id, run_id, step_name, step_type, attempt, state, outcome, last_error, created_at, updated_at, ended_at) VALUES
      ('n1', '${RELEASE_RUN}', 'release_notes', 'agent', 1, 'ended', 'succeeded', NULL, 3, 3, 3),
      ('p1', '${HELD_RUN}', 'release_publish', 'adapter', 1, 'ended', 'failed', 'push denied', 3, 3, 3),
      ('p2', '${HELD_RUN}', 'release_publish', 'adapter', 2, 'ended', 'failed', 'registry down', 4, 4, 4),
      ('p0', '${HELD_RUN}', 'release_publish', 'adapter', 3, 'ended', 'timed_out', 'step timed out', 4, 4, 4),
      ('s0', '00000000-0000-4000-8000-0000000000b4', 'release_notes', 'agent', 1, 'ended', 'failed', 'earlier run failed', 2, 2, 2),
      ('s1', '00000000-0000-4000-8000-0000000000b5', 'release_notes', 'agent', 1, 'ended', 'succeeded', NULL, 4, 4, 4),
      ('s2', '00000000-0000-4000-8000-0000000000b5', 'release_gate', 'gate', 1, 'ended', 'succeeded', NULL, 4, 4, 4),
      ('s3', '00000000-0000-4000-8000-0000000000b5', 'release_publish', 'adapter', 1, 'ended', 'failed', 'transient push error', 4, 4, 4),
      ('s4', '00000000-0000-4000-8000-0000000000b5', 'release_publish', 'adapter', 2, 'ended', 'succeeded', NULL, 5, 5, 5);`);
  for (const view of [{ name: 'baseline' }, { name: 'slice', sliceId: SLICE }, { name: 'releases' }] as const) {
    await session.receive({ type: 'view.sub', subId: view.name, view: { ...view, projectId: 'p1' } });
  }
  await session.receive({ type: 'view.sub', subId: 'spare', view: { name: 'slice', sliceId: SPARE, projectId: 'p1' } });

  const releases = (await rpc(engine, 'release.list', {})).releases;
  // a held release carries why its latest failed or timed-out step ended (newest row on a tie); any other, nothing
  expect(releases.map(({ releaseId, state, notYet, notYetNote, steps, lastError, publishPhase }) => ({ releaseId, state, notYet, notYetNote, steps, lastError, publishPhase }))).toEqual([
    { releaseId: 'r2', state: 'awaiting_gate', notYet: true, notYetNote: 'After lunch', lastError: null, publishPhase: null, steps: [
      { name: 'release_notes', type: 'agent', status: 'succeeded', startedAt: 3 },
      { name: 'release_gate', type: 'gate', status: 'waiting' },
      { name: 'release_publish', type: 'adapter', status: 'pending' },
    ] },
    { releaseId: 'rel-1', state: 'awaiting_gate', notYet: false, notYetNote: null, lastError: null, publishPhase: null, steps: [] },
    { releaseId: 'r3', state: 'held', notYet: false, notYetNote: null, lastError: 'step timed out', publishPhase: 'push', steps: [
      { name: 'release_notes', type: 'agent', status: 'pending' },
      { name: 'release_gate', type: 'gate', status: 'pending' },
      { name: 'release_publish', type: 'adapter', status: 'failed', startedAt: 4 },
    ] },
    { releaseId: 'rel-2', state: 'released', notYet: false, notYetNote: null, lastError: null, publishPhase: null, steps: [
      { name: 'release_notes', type: 'agent', status: 'succeeded', startedAt: 4 },
      { name: 'release_gate', type: 'gate', status: 'succeeded', startedAt: 4 },
      { name: 'release_publish', type: 'adapter', status: 'succeeded', startedAt: 5 },
    ] },
    { releaseId: 'rel-0', state: 'released', notYet: false, notYetNote: null, lastError: null, publishPhase: null, steps: [] },
  ]);
  expect(releases[0]).toMatchObject({ milestoneCode: 'M2', milestoneTitle: 'Ship', commitId: 'c0ffee1', releasedAt: null, updatedAt: 4 });

  conn.transaction(() => {
    const { id } = conn.prepare("INSERT INTO baselines (commit_id, outcome, created_at) VALUES ('c2', 'passed', 9) RETURNING id").get() as { id: number };
    conn.changed('baselines', id);
    conn.prepare("INSERT INTO check_runs (id, slice_id, acceptance_check_id, command, outcome, created_at) VALUES (2, ?, 2, 'npm test', 'failed', 16)").run(SLICE);
    conn.changed('check_runs', 2);
    conn.prepare("UPDATE releases SET state = 'running', data_json = json_set(data_json, '$.publishPhase', 'build', '$.publishDetail', 'Building App (1 of 2)…'), updated_at = 5 WHERE id = 'rel-1'").run();
    conn.changed('releases', 'rel-1');
  });
  await settle();

  expect(patches(sent, 'baseline')).toEqual([{ standing: 'unknown', checkedAt: null }, { standing: 'passing', checkedAt: 9 }]);
  const slices = patches(sent, 'slice') as RpcOutput<'pipeline.slice'>[];
  expect(slices.map((slice) => slice.checks.map((check) => check.status))).toEqual([['met', 'unknown'], ['met', 'not-met']]);
  const lists = patches(sent, 'releases') as RpcOutput<'release.list'>[];
  expect(lists.at(-1)?.releases.slice(0, 2)).toEqual([
    expect.objectContaining({ releaseId: 'rel-1', state: 'running', publishPhase: 'build', publishDetail: 'Building App (1 of 2)…' }), expect.objectContaining({ releaseId: 'r2' }),
  ]);

  // A reviewer's ruling and a ticked task each reach the slice view on their own.
  conn.transaction(() => {
    conn.prepare("UPDATE acceptance_checks SET met = 1, ruled_by = 'review', ruled_at = 41 WHERE id = 2").run();
    conn.changed('acceptance_checks', 2);
  });
  await settle();
  conn.transaction(() => {
    const { id } = conn.prepare('UPDATE slice_checklist SET done = 1 WHERE slice_id = ? AND position = 1 RETURNING id').get(SLICE) as { id: number };
    conn.changed('slice_checklist', id);
  });
  await settle();
  const live = patches(sent, 'slice') as RpcOutput<'pipeline.slice'>[];
  expect(live.slice(2).map((slice) => [slice.checks[1]?.status, slice.tasksDone])).toEqual([['met', []], ['met', [1]]]);

  // Removing a watched slice leaves its view as last read, and never reloads another slice: nothing more is pushed.
  await rpc(engine, 'roadmap.remove', { target: 'slice', sliceId: SPARE });
  await settle();
  expect(patches(sent, 'spare')).toHaveLength(1);
  expect(patches(sent, 'slice')).toHaveLength(4);

  // `releasesSource` exposes `releases.state` verbatim (no legacy v2 remapping) and normalizes unknown publish phases to null.
  conn.db.exec(`UPDATE releases SET state = 'ready', data_json = '{"publishPhase":"unknown"}' WHERE id = 'rel-1';`);
  expect(releasesSource(conn).load().releases.find((r) => r.releaseId === 'rel-1')).toMatchObject({ state: 'ready', publishPhase: null });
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

test('the releases view tags a partial milestone on a released train as not released, and a milestone with a slice on its branch as not complete', () => {
  const { conn } = engineOf();
  conn.db.exec(`INSERT INTO milestones (id, code, title, position, created_at, updated_at) VALUES ('m1', 'M1', 'Half', 1, 1, 1), ('m2', 'M2', 'Whole', 2, 1, 1);
    UPDATE milestones SET branch_name = 'relay/milestone-M2' WHERE id = 'm2';
    INSERT INTO releases (id, milestone_id, idempotency_key, title, target, state, version, released_at, created_at, updated_at)
      VALUES ('t1', NULL, 't1', 'Train', 't', 'released', '1.0.0', 5, 1, 5);
    INSERT INTO slices (id, milestone_id, title, position, state, release_id, landed_branch, created_at, updated_at) VALUES
      ('a', 'm1', 'Shipped', 1, 'released', 't1', NULL, 1, 1), ('b', 'm1', 'Ready', 2, 'completed', NULL, NULL, 1, 1),
      ('c', 'm2', 'Shipped', 1, 'released', 't1', NULL, 1, 1), ('d', 'm2', 'Ready', 2, 'completed', NULL, NULL, 1, 1),
      ('e', 'm2', 'On its branch', 3, 'completed', NULL, 'relay/milestone-M2', 1, 1);`);
  const { releases, train } = releasesSource(conn).load();
  expect(releases[0]?.milestones?.map(({ milestoneId, released }) => [milestoneId, released])).toEqual([['m1', false], ['m2', false]]);
  expect(train?.milestones.map(({ milestoneId, readyCount, totalCount, complete }) => [milestoneId, readyCount, totalCount, complete]))
    .toEqual([['m1', 1, 2, true], ['m2', 1, 3, false]]);
  conn.db.exec("UPDATE slices SET state = 'released', release_id = 't1' WHERE id = 'b'");
  expect(releasesSource(conn).load().releases[0]?.milestones?.map(({ released }) => released)).toEqual([true, false]);
});

test('pipeline.slice surfaces stepOutcomes and loopBack matching workRail without synthetic gate rows', async () => {
  const engine = engineOf();
  const workflow = {
    steps: [
      { step_name: 'build', step_type: 'agent', enabled: true },
      { step_name: 'test', step_type: 'command', enabled: true },
      { step_name: 'review', step_type: 'review', enabled: true },
      { step_name: 'human_gate', step_type: 'gate', enabled: true },
      { step_name: 'merge', step_type: 'merge', enabled: true },
    ],
  };
  // The parsed RPC and view outputs require real milestone, dispatch and session IDs.
  const seed = ['m1', 'd0', 'd1', 'd2', 'sess-build', 'sess-review-1', 'sess-review-2'].reduce(
    (sql, id, index) => sql.replaceAll(`'${id}'`, `'00000000-0000-4000-8000-0000000000c${index}'`), SEED);
  engine.conn.db.exec(`${seed}
    UPDATE runs SET pipeline_json = '${JSON.stringify(workflow)}' WHERE id = '${RUN}';
    INSERT INTO pipeline_runtime (slice_id, run_id, updated_at) VALUES ('${SLICE}', '${RUN}', 1) ON CONFLICT(slice_id) DO UPDATE SET run_id = '${RUN}';
    UPDATE slices SET current_step = 'test', hold_code = NULL, hold_message = NULL, hold_since = NULL, hold_detail_json = NULL WHERE id = '${SLICE}';
    INSERT INTO pipeline_events (slice_id, run_id, kind, data_json, at)
      VALUES ('${SLICE}', '${RUN}', 'gate_changes_requested', '{"from":"human_gate"}', 26);`);
  const detail = await rpc(engine, 'pipeline.slice', { sliceId: SLICE });
  const rail = workRailSource(engine.conn).load().active[0];
  expect(detail.stepNames).toEqual(['build', 'test', 'review', 'human_gate', 'merge']);
  expect(detail.stepOutcomes).toEqual({ build: 'succeeded', human_gate: 'succeeded' });
  expect(detail.loopBack).toEqual({ from: 'human_gate', to: 'test' });
  expect(detail.steps.some((step) => step.name === 'human_gate')).toBe(false);
  expect({ stepNames: rail?.stepNames, stepOutcomes: rail?.stepOutcomes, loopBack: rail?.loopBack })
    .toEqual({ stepNames: detail.stepNames, stepOutcomes: detail.stepOutcomes, loopBack: detail.loopBack });

  await verifySignOffProjection(engine);
});

async function verifySignOffProjection(engine: ReturnType<typeof engineOf>) {
  // ordered-signoff-projection: the display message deliberately contains no check text.
  engine.conn.db.exec(`UPDATE slices SET current_step = 'merge', hold_code = 'owner_requested', hold_message = 'Please confirm', hold_since = 30 WHERE id = '${SLICE}';
    INSERT INTO step_dispatches (id, run_id, step_name, step_type, attempt, state, outcome, created_at, updated_at, ended_at, config_json, head_commit)
      VALUES ('00000000-0000-4000-8000-0000000000d3', '${RUN}', 'merge', 'merge', 1, 'done', 'failed', 28, 30, 30, '{"checked":true}', 'decaf123')`);
  const checks = [
    { checkId: 'c2', text: 'Write “a;b”; preserve punctuation!', proof: 'review', status: 'failed', reason: 'Got “a”; expected “a;b”.', ruledBy: 'review', ruledAt: 29 },
    { checkId: 'c1', text: 'Read: [one, two]?', proof: 'manual', status: 'unruled', reason: null, ruledBy: null, ruledAt: null },
  ];
  const plans = planSource(engine.conn);
  const rails = workRailSource(engine.conn);
  let current = plans.load();
  let live = rails.load();
  const changed: Changes = new Map([['slices', new Set([SLICE])]]);
  for (const destination of [{ mode: 'direct', branch: 'main' }, { mode: 'pull_request', branch: 'release/v2', autoMerge: false }]) {
    const snapshot = { code: 'owner_requested', kind: 'checks_sign_off', checks, destination };
    engine.conn.prepare('UPDATE slices SET hold_detail_json = ? WHERE id = ?').run(JSON.stringify(snapshot), SLICE);
    const held = RPC_CATALOG['pipeline.slice'].output.parse(await rpc(engine, 'pipeline.slice', { sliceId: SLICE }));
    expect(held.holdDetail).toEqual({ ...snapshot, expectedHold: {
      runId: RUN, code: snapshot.code, since: 30, revision: 1, checkedTip: 'decaf123', destination,
      evidenceHash: expect.stringMatching(/^[a-f0-9]{64}$/),
    } });
    expect(held.steps.find((step) => step.name === 'merge')?.status).toBe('pending');
    current = plans.update(current, changed);
    live = rails.update(live, changed);
    const plan = RPC_CATALOG['roadmap.get'].output.parse(await rpc(engine, 'roadmap.get', {}));
    expect(current.milestones[0]?.slices[0]?.holdDetail).toEqual(held.holdDetail);
    const planned = plan.milestones[0]?.slices[0];
    expect(planned?.hold).toEqual(held.hold);
    expect(planned?.holdDetail).toEqual(held.holdDetail);
    const patch = viewPatch.parse({ type: 'view.patch', subId: 'rail', rev: 1, view: { name: 'workRail', value: live } });
    const active = patch.view.name === 'workRail' ? patch.view.value.active[0] : undefined;
    expect(active).toMatchObject({ hold: held.hold, stepOutcomes: held.stepOutcomes });
    expect(active?.holdDetail).toEqual(held.holdDetail);
  }
  engine.conn.prepare('UPDATE slices SET milestone_id = NULL WHERE id = ?').run(SLICE);
  const quick = viewPatch.parse({ type: 'view.patch', subId: 'quick', rev: 1, view: { name: 'quickTasks', value: quickTasksSource(engine.conn).load() } });
  expect(quick.view).toHaveProperty('name', 'quickTasks');
  expect(quick.view).toHaveProperty('value.tasks.0.holdDetail', live.active[0]?.holdDetail);
}

test('pipeline.slice surfaces a review\'s explicit lookClosely, else hunks derived from its placed findings ([must] first), in the same queries', () => {
  const engine = engineOf();
  engine.conn.db.exec(SEED);
  const slice = () => (rpc(engine, 'pipeline.slice', { sliceId: SLICE }) as Promise<RpcOutput<'pipeline.slice'>>).then((out) => out.evidence.filter((e) => e.kind === 'review'));
  const set = (id: string, findings: string[] | null, looks: unknown) => engine.conn.prepare('UPDATE step_dispatches SET findings_json = ?, config_json = ? WHERE id = ?')
    .run(findings && JSON.stringify(findings), looks ? JSON.stringify({ lookClosely: looks }) : null, id);
  set('d0', ['[small] src/a.ts:4 nit', 'Acceptance check c1 is not met', '[must] src/b.ts:9 wrong'], null);
  set('d2', null, [{ file: 'x.ts', line: 1, note: 'look', by: 'opus' }]);
  return slice().then((reviews) => {
    const byStep = reviews.map((review) => review.lookClosely);
    expect(byStep).toContainEqual([{ file: 'x.ts', line: 1, note: 'look', by: 'opus' }]);
    expect(byStep).toContainEqual([{ file: 'src/b.ts', line: 9, note: 'wrong' }, { file: 'src/a.ts', line: 4, note: 'nit' }]);
  });
});

test('pipeline.runs running answers every run with a step running, however many newer runs finished', async () => {
  const engine = engineOf();
  engine.conn.db.exec(`INSERT INTO runs (id, objective, pipeline_json, state, created_at, updated_at) VALUES ('long', 'o', '{}', 'active', 1, 1), ('parked', 'o', '{}', 'active', 2, 2);
    INSERT INTO step_dispatches (id, run_id, step_name, step_type, attempt, state, created_at, updated_at)
      VALUES ('d-long', 'long', 'build', 'agent', 1, 'running', 1, 1);
    WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 25)
    INSERT INTO runs (id, objective, pipeline_json, state, created_at, updated_at, ended_at) SELECT 'done' || i, 'o', '{}', 'completed', 10 + i, 10 + i, 10 + i FROM n`);
  const { runs, more } = await rpc(engine, 'pipeline.runs', { scope: 'running' });
  expect([runs.map((run) => run.runId), more]).toEqual([['long'], false]);
});

describe('project.setup', () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  const machine = (name: string, os: string, ready = true): Machine => ({ name, where: 'worker', os, arch: 'x64', labels: [], ready });

  function setup(machines: readonly Machine[]) {
    const dir = mkdtempSync(join(tmpdir(), 'relay-setup-'));
    dirs.push(dir);
    const conn = openProjectDatabase(join(dir, 'project.db'), () => 1);
    return { conn, call: setupHandlers(conn, () => Promise.resolve(machines))['project.setup'] };
  }

  test('set saves only the fields sent, and clearing machine setup clears its paths and systems with it', async () => {
    const { conn, call } = setup([machine('Linux box', 'linux')]);
    await call({ op: 'set', machine: { command: 'make tools', path: ['bin'], os: ['linux'] }, workspaceCommand: 'npm ci', localFiles: ['.env'] });
    expect(await call({ op: 'set', localFiles: ['.env.local'] })).toMatchObject({
      machine: { command: 'make tools', path: ['bin'], os: ['linux'] }, workspaceCommand: 'npm ci', localFiles: ['.env.local'],
    });
    expect(await call({ op: 'set', machine: null })).toMatchObject({ machine: null, workspaceCommand: 'npm ci', localFiles: ['.env.local'] });
    expect(conn.prepare('SELECT machine_setup_json AS machine FROM project_settings WHERE id = 1').get()).toEqual({ machine: null });
  });

  test('get lists the ready computers that fit the system requirement, and says why none does', async () => {
    const { call } = setup([machine('Mac', 'darwin'), machine('Offline linux', 'linux', false)]);
    expect(await call({ op: 'get' })).toMatchObject({ machines: [{ name: 'Mac', where: 'worker' }] });
    const none = await call({ op: 'set', machine: { command: 'make', path: [], os: ['linux'] } });
    expect(none.machines).toEqual([]);
    expect(none.problem).toContain('It needs Linux.');
    expect(none.problem).toContain('paired but offline');
  });
});
