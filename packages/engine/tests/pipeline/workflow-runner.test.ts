import { FAILURE_POLICIES, REVIEW_VERDICTS, STEP_TYPES, type Workflow, type WorkflowStep, type DispatchId, canTransition, LIFECYCLE_STATES } from '@relay-v3/contract';
import { BlobStore, writeSetup, type SqlConnection } from '@relay-v3/storage';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, onTestFinished, test } from 'vitest';
import { mockRunner, dispatchProject } from '../_helpers/acp';
import { sh, tempRepo, testWorktrees } from '../_helpers/git';
import type { Worktrees } from '../../src/git/worktrees';
import { subscription } from '../_helpers/routing';
import { ToolServer } from '../../src/tools/server';
import { verdictTool } from '../../src/tools/verdict';
import { checksSignOffHold, unruledChecks } from '../../src/pipeline/acceptance-gate';
import { liveAdapters, stepTask, reviewResult } from '../../src/pipeline/adapters';
import { addSlice, drive, runtimeRow, scriptedAdapters, sliceRow, testClock, testProject, testRunner, workflow } from '../_helpers/pipeline';
import { holdOf, writeMove, type HoldDetail } from '../../src/pipeline/fsm';
import { pairedWorkflow, pairedWorkOf } from '../../src/pipeline/paired';
import { onFailure, CHECK_REPAIR, type Failure, POST_REBASE_REPAIR, stepNamed } from '../../src/pipeline/policy';
import { loadReviewHistory, scopeWarningsSection } from '../../src/pipeline/review-scope';
import { currentDecision, StaleHold, type StepAdapter, type StepContext } from '../../src/pipeline/runner';
import { reconcileAfterRestart, RuntimeStore } from '../../src/pipeline/runtime';
import { sweepStaleDispatches } from '../../src/pipeline/watchdog';
import { settleDefectRound } from '../../src/pipeline/defect-rounds';
import { reviewRound } from '../../src/pipeline/dual-review';
import { parkedStepName, roundOf, shownAttemptOf, stepStatusOf } from '../../src/pipeline/playbook-steps';

const fails = (n: number): 'fail'[] => Array<'fail'>(n).fill('fail');
/** A check or re-test whose tests ran and failed. */
const testsFailed = { outcome: 'failed', summary: '1 test failed', failureKind: 'tests_failed' } as const;
/** A second reviewer slot after the builder's own model. */
const REVIEWER_SLOT = { runner: 'claude', model: 'gemini' } as const;

/**
 * The live adapters over `worktrees`, with one Claude model and the host's `agents`; each runner turn calls `onPrompt`
 * with the folder it runs in before it ends.
 */
function liveSteps(
  conn: SqlConnection, clock: ReturnType<typeof testClock>, worktrees: Worktrees, flow: Workflow,
  { server = new ToolServer({}), blobs = new BlobStore('/nonexistent/relay-blobs'), agents = [], onPrompt = () => undefined }:
    { server?: ToolServer; blobs?: BlobStore; agents?: { name: string; role: string; instructions: string; tools: never[]; custom: boolean }[]; onPrompt?: (cwd: string, prompt: string) => void },
) {
  return liveAdapters({
    conn, blobs, worktrees, now: clock.now, deployment: () => Promise.resolve({ integrationKey: 'relay', mode: 'none' }),
    tools: { server, url: 'http://127.0.0.1:1', mcpCommand: ['relay-mcp'] },
    spawn: (_command, _args, cwd) => mockRunner(7, {
      notification: () => undefined,
      request: (method, params) => {
        if (method === 'session/prompt') onPrompt(cwd, JSON.stringify(params));
        return Promise.resolve(method === 'session/new' ? { sessionId: 't1', configOptions: [{ id: 'model', category: 'model' }] } : method === 'session/prompt' ? { stopReason: 'end_turn' } : {});
      },
    }).child,
    snapshots: () => ({
      workflows: { type: 'snapshot.workflows', workflows: [flow], catalog: [{ runner: 'claude', model: 'opus', available: true }, REVIEWER_SLOT].map((slot) => ({ ...slot, available: true })) },
      quota: { subscriptions: [subscription('claude', 0)] },
      agents,
      config: null,
    }),
  });
}

/** A throwaway repository and project whose check prints a vitest summary and passes only once `built.txt` exists. */
function deliveryProject(): { conn: ReturnType<typeof testProject>; root: string; repo: string; worktrees: Worktrees; cleanup: () => void } {
  const { root, repo, cleanup } = tempRepo();
  const conn = testProject();
  conn.prepare('INSERT OR REPLACE INTO project_checks (position, command) VALUES (0, ?)').run("printf ' Tests  2 passed (2)\\n'; test -f built.txt");
  addSlice(conn, 's1');
  return { conn, root, repo, worktrees: testWorktrees(conn, root, repo), cleanup };
}

test('remote-loss-fallback-policy: one lost worker link runs the step again here, a second holds until the owner\'s retry, and an owner stop never reruns', async () => {
  const conn = testProject();
  const clock = testClock();
  const lost = { outcome: 'requeue', workerLost: true } as const;
  // the build loses its link, and again on its rerun here
  const { adapters, contexts } = scriptedAdapters({ build: [lost, lost], review: ['hang', 'hang'] });
  const runner = testRunner(conn, adapters, clock);
  addSlice(conn, 's1');
  runner.start('s1', workflow('feature'));

  await runner.advance('s1');
  expect(sliceRow(conn, 's1')).toMatchObject({ step: 'build', hold: null });

  expect(await runner.run('s1')).toEqual({ status: 'held' });
  expect(contexts.map((context) => context.lostWorker)).toEqual([false, true]);
  expect(sliceRow(conn, 's1')).toMatchObject({ state: 'active', step: 'build', hold: { code: 'owner_requested', reason: expect.stringContaining('lost contact with the computer doing this work twice') } });
  expect(runtimeRow(conn, 's1')).toMatchObject({ retry_count: 0, failure_count: 0 });

  // the owner's answer starts a fresh count, and an owner's stop is no loss: its dispatch ends and nothing runs it again
  const runId = String(runtimeRow(conn, 's1').run_id);
  expect(new RuntimeStore(conn).workerLosses(runId)).toBe(2);
  conn.transaction(() => writeMove(conn, { sliceId: 's1', event: 'retry', runId, at: clock.now(), hold: null }));
  await runner.advance('s1');
  const review = runner.advance('s1');
  runner.interrupt(contexts.at(-1)!.dispatchId, 'Stopped by the owner');
  expect(await review).toEqual({ status: 'waiting', until: null });
  expect(conn.prepare("SELECT outcome, last_error AS error FROM step_dispatches WHERE step_name = 'review'").all())
    .toEqual([{ outcome: 'interrupted', error: 'Stopped by the owner' }]);
  expect(new RuntimeStore(conn).workerLosses(runId)).toBe(0);
  expect(sliceRow(conn, 's1').hold).toBeNull();
});

/** Stands in for the merge's own gate: open checks hold the merge for the owner's sign-off, after its check and before landing. */
const signingMerge = (conn: SqlConnection, merge: StepAdapter): StepAdapter => ({
  run: (context) => {
    const unruled = unruledChecks(conn, context.sliceId);
    return unruled === null ? merge.run(context) : Promise.resolve({ outcome: 'failed', hold: checksSignOffHold(unruled) });
  },
});

describe('workflow shapes', () => {
  test('feature runs its enabled happy-path steps in order and completes', async () => {
    const conn = testProject();
    const clock = testClock();
    const { adapters, calls } = scriptedAdapters();
    const runner = testRunner(conn, adapters, clock);
    const flow = workflow('feature');
    addSlice(conn, 's1');
    runner.start('s1', flow);

    let result = await drive(runner, clock, 's1');
    while (result.status === 'held' && sliceRow(conn, 's1').hold?.code === 'waiting_owner') {
      runner.resolveGate('s1', true);
      result = await drive(runner, clock, 's1');
    }

    expect(result).toEqual({ status: 'done' });
    expect(sliceRow(conn, 's1')).toMatchObject({ state: 'completed', step: null, hold: null });
    const dispatched = flow.steps.filter((s) => s.enabled && s.step_type !== 'repair' && s.step_type !== 'gate');
    expect(calls).toEqual(dispatched.map((s) => s.step_name));
    expect(calls.includes('merge')).toBe(flow.kind === 'delivery');
  });

  test('a gate holds the active slice for the owner; a refusal keeps it held and only a gate hold can be answered', async () => {
    const conn = testProject();
    const runner = testRunner(conn, scriptedAdapters().adapters);
    addSlice(conn, 's1');
    runner.start('s1', workflow('feature', {}, { human_gate: { enabled: true } }));
    expect(await runner.run('s1')).toEqual({ status: 'held' });
    expect(sliceRow(conn, 's1')).toMatchObject({
      state: 'active', step: 'human_gate', hold: { code: 'waiting_owner', reason: 'Waiting for your approval at the “Human gate” step.' },
    });

    runner.resolveGate('s1', false, 'Not yet');

    expect(sliceRow(conn, 's1')).toMatchObject({ state: 'active', step: 'human_gate', hold: { code: 'owner_requested', reason: 'Not yet' } });
    expect(await runner.run('s1')).toEqual({ status: 'held' });
    expect(() => runner.resolveGate('s1', true)).toThrow('This slice changed.');
  });

  test('requesting changes at a gate sends the slice to repair with the note in its prompt, once; it needs a note and not an approval', async () => {
    const conn = testProject();
    const clock = testClock();
    const { adapters, contexts } = scriptedAdapters();
    const blobs = new BlobStore('/nonexistent/relay-blobs');
    const prompts: string[] = [];
    const repairing = { run: (context: StepContext) => (prompts.push(stepTask({ conn, blobs }, context, true)), adapters.repair.run(context)) };
    const runner = testRunner(conn, { ...adapters, repair: repairing }, clock);
    addSlice(conn, 's1');
    runner.start('s1', workflow('feature', {}, { human_gate: { enabled: true } }));
    expect(await runner.run('s1')).toEqual({ status: 'held' });

    expect(() => runner.resolveGate('s1', false, '  ', true)).toThrow('needs a note');
    expect(() => runner.resolveGate('s1', true, 'Rename it', true)).toThrow('give approve false');
    runner.resolveGate('s1', false, 'Rename foo in src/foo.ts', true);

    expect(sliceRow(conn, 's1')).toMatchObject({ state: 'active', step: 'repair', hold: null });
    expect(conn.prepare("SELECT kind FROM pipeline_events WHERE slice_id = 's1' ORDER BY id DESC LIMIT 1").get()).toEqual({ kind: 'gate_changes_requested' });
    clock.add(10);
    await runner.advance('s1');
    clock.add(10);
    const repair = contexts.find((context) => context.step.step_type === 'repair') as StepContext;
    expect(prompts).toHaveLength(1);
    expect(prompts[0]).toContain('asked for these changes. Make them:\nRename foo in src/foo.ts');
    expect(prompts[0]).not.toContain('Its last check failed.');
    // Once the repair has run, the request is spent: a later repair is not told it again.
    expect(stepTask({ conn, blobs }, repair, true)).not.toContain('Rename foo');
  });

  test('requesting changes at a gate starts a fresh repair window: clears repair triedRoutes, mergeQueueSeq, and budget cap spend', async () => {
    const conn = testProject();
    const clock = testClock();
    const costly = { outcome: 'succeeded' as const, route: { runner: 'claude', model: 'opus' }, usage: { inputTokens: 10, outputTokens: 10, costUsd: 1.5 } };
    const { adapters, calls } = scriptedAdapters({ review: ['changes_needed', 'approve', 'approve'], repair: [costly, 'ok'] });
    const runner = testRunner(conn, adapters, clock);
    addSlice(conn, 's1');
    runner.start('s1', workflow('feature', {}, { human_gate: { enabled: true }, repair: { token_or_cost_cap: 1 } }));
    expect(await drive(runner, clock, 's1')).toEqual({ status: 'held' });
    expect(sliceRow(conn, 's1')).toMatchObject({ step: 'human_gate', hold: { code: 'waiting_owner' } });
    // Simulate a prior route recorded for repair and a lingering merge queue position.
    conn.prepare('UPDATE pipeline_runtime SET tried_routes_json = ?, merge_queue_seq = 4 WHERE slice_id = ?')
      .run(JSON.stringify([{ step: 'repair', runner: 'claude', model: 'opus' }, { step: 'build', runner: 'claude', model: 'opus' }]), 's1');

    runner.resolveGate('s1', false, 'Tighten wording', true);
    expect(runtimeRow(conn, 's1')).toMatchObject({
      merge_queue_seq: null,
      tried_routes_json: JSON.stringify([{ step: 'build', runner: 'claude', model: 'opus' }]),
    });

    // Repair's prior 1.5 spend does not breach its cap of 1 after gate_changes_requested.
    expect(await drive(runner, clock, 's1')).toEqual({ status: 'held' });
    expect(sliceRow(conn, 's1')).toMatchObject({ step: 'human_gate', hold: { code: 'waiting_owner' } });
    expect(calls).toEqual(['build', 'review', 'repair', 'review', 'repair', 'review']);
  });

});

function signOffToken(conn: SqlConnection) {
  const { holdDetail } = currentDecision(conn, 's1');
  if (holdDetail?.code !== 'owner_requested') throw new Error('Expected pending checks');
  return holdDetail.expectedHold;
}

describe('the owner signs off unruled checks', () => {
  const addManualCheck = (conn: SqlConnection): void => {
    conn.prepare("INSERT INTO acceptance_checks (slice_id, check_key, position, text, proof, met) VALUES ('s1', 'manual-ok', 1, 'Owner verified', 'manual', 0)").run();
  };
  const checks = (conn: SqlConnection) => conn.prepare("SELECT met, ruled_by AS by, ruled_at AS at, ruled_reason AS reason FROM acceptance_checks WHERE slice_id = 's1'").all();

  test('signing off the merge hold rules the checks, then the merge lands and the slice completes', async () => {
    const conn = testProject();
    const clock = testClock();
    const scripted = scriptedAdapters();
    const runner = testRunner(conn, { ...scripted.adapters, merge: signingMerge(conn, scripted.adapters.merge) }, clock);
    addSlice(conn, 's1');
    addManualCheck(conn);
    conn.prepare("UPDATE project_settings SET delivery_mode = 'milestone_branch'").run();
    conn.prepare("UPDATE milestones SET branch_name = 'milestone/engine' WHERE id = 'm1'").run();
    runner.start('s1', workflow('feature'));
    expect(await drive(runner, clock, 's1')).toEqual({ status: 'held' });
    expect(sliceRow(conn, 's1')).toMatchObject({ step: 'merge', hold: { code: 'owner_requested', detail: {
      destination: { mode: 'milestone_branch', milestoneId: 'm1', branch: 'milestone/engine' },
    } } });

    const original = signOffToken(conn);
    expect(() => runner.accept('s1')).toThrow(expect.objectContaining({ current: currentDecision(conn, 's1') }));
    const replacement = holdOf({ code: 'merge_failed', files: ['guide.md'], lastError: 'Conflict' });
    conn.transaction(() => writeMove(conn, { sliceId: 's1', event: 'hold', at: clock.now(), hold: replacement }));
    expect(() => runner.accept('s1', original)).toThrow(expect.objectContaining({
      current: expect.objectContaining({ holdDetail: replacement.detail }),
    }));

    // Before structured holds, only the original prefix identified this decision.
    conn.prepare("UPDATE slices SET hold_code = 'owner_requested', hold_message = 'Checks not ruled: Owner verified', hold_detail_json = NULL WHERE id = 's1'").run();
    expect(() => runner.accept('s1')).toThrow(expect.objectContaining({
      current: expect.objectContaining({ holdDetail: expect.objectContaining({ expectedHold: expect.any(Object) }) }),
    }));
    expect(() => runner.accept('s1', original)).toThrow(StaleHold);
    const held = signOffToken(conn);
    conn.prepare("UPDATE step_dispatches SET config_json = json_set(config_json, '$.checked', 1), head_commit = 'new-tip' WHERE step_type = 'merge'").run();
    expect(() => runner.accept('s1', held)).toThrow(StaleHold);
    expect(checks(conn)).toEqual([{ met: 0, by: null, at: null, reason: null }]);
    const beforeEdit = signOffToken(conn);
    conn.prepare("UPDATE acceptance_checks SET text = 'Changed'").run();
    expect(() => runner.accept('s1', beforeEdit)).toThrow(expect.objectContaining({
      current: expect.objectContaining({ holdDetail: expect.objectContaining({ checks: [expect.objectContaining({ text: 'Changed' })] }) }),
    }));
    const fresh = signOffToken(conn);
    expect(fresh.evidenceHash).not.toBe(beforeEdit.evidenceHash);
    expect(runner.accept('s1', fresh)).toBe('active');
    expect(() => runner.accept('s1', fresh)).toThrow(expect.objectContaining({ current: expect.objectContaining({ hold: null }) }));
    expect(checks(conn)).toEqual([{ met: 1, by: 'owner', at: expect.any(Number), reason: null }]);
    expect(await drive(runner, clock, 's1')).toEqual({ status: 'done' });
    expect(scripted.calls).toEqual(['build', 'review', 'merge']);
    expect(sliceRow(conn, 's1')).toMatchObject({ state: 'completed', step: null, hold: null });
  });

  test('accepting a held review enters the merge without ruling the checks: the merge asks for the sign-off itself', async () => {
    const conn = testProject();
    const clock = testClock();
    const { adapters, calls } = scriptedAdapters({ review: ['needs_decision'] });
    const runner = testRunner(conn, adapters, clock);
    addSlice(conn, 's1');
    addManualCheck(conn);
    runner.start('s1', workflow('feature'));
    expect(await drive(runner, clock, 's1')).toEqual({ status: 'held' });
    expect(sliceRow(conn, 's1')).toMatchObject({ step: 'review', hold: { code: 'needs_decision' } });

    expect(runner.accept('s1')).toBe('active');
    expect(sliceRow(conn, 's1')).toMatchObject({ step: 'merge', hold: null });
    expect(checks(conn)).toEqual([{ met: 0, by: null, at: null, reason: null }]);
    expect(await drive(runner, clock, 's1')).toEqual({ status: 'done' });
    expect(calls).toEqual(['build', 'review', 'merge']);
  });

  test('accepting a held repair re-verifies from the review without ruling the checks', async () => {
    const conn = testProject();
    const clock = testClock();
    const { adapters, calls } = scriptedAdapters({ review: ['changes_needed'], repair: fails(10) });
    const runner = testRunner(conn, adapters, clock);
    addSlice(conn, 's1');
    addManualCheck(conn);
    runner.start('s1', workflow('feature'));
    await drive(runner, clock, 's1');
    expect(sliceRow(conn, 's1').step).toBe('repair');

    runner.accept('s1');
    expect(sliceRow(conn, 's1').step).toBe('review');
    expect(checks(conn)).toEqual([{ met: 0, by: null, at: null, reason: null }]);
    expect(calls).not.toContain('merge');
  });

  test.each([true])('a workflow with no merge requires sign-off before completion (skip failed review: %s)', async (skipReview) => {
    const conn = testProject();
    const clock = testClock();
    const { adapters, calls } = scriptedAdapters(skipReview ? { review: ['needs_decision'] } : {});
    const runner = testRunner(conn, adapters, clock);
    addSlice(conn, 's1');
    addManualCheck(conn);
    runner.start('s1', workflow('feature', {}, { merge: { enabled: false } }));
    expect(await drive(runner, clock, 's1')).toEqual({ status: 'held' });
    if (skipReview) {
      conn.prepare("UPDATE acceptance_checks SET ruled_by = 'review', ruled_at = 7, ruled_reason = 'Missing evidence'").run();
      expect(runner.accept('s1')).toBe('held');
      expect(checks(conn)).toEqual([{ met: 0, by: 'review', at: 7, reason: 'Missing evidence' }]);
    }
    expect(sliceRow(conn, 's1')).toMatchObject({ hold: {
      code: 'owner_requested', reason: 'Confirm these checks before merging: Owner verified',
      detail: { destination: { mode: 'no_merge' }, checks: [{ checkId: 'manual-ok', status: skipReview ? 'failed' : 'unruled' }] },
    } });

    expect(testRunner(conn, adapters, clock).accept('s1', signOffToken(conn))).toBe('completed');
    expect(calls).not.toContain('merge');
    expect(sliceRow(conn, 's1')).toMatchObject({ state: 'completed', step: null, hold: null });
    expect(checks(conn)).toEqual([{ met: 1, by: 'owner', at: expect.any(Number), reason: null }]);
  });

  test('a failed merge still cannot be accepted', async () => {
    const conn = testProject();
    const clock = testClock();
    const { adapters } = scriptedAdapters({ merge: [testsFailed] });
    const runner = testRunner(conn, adapters, clock);
    addSlice(conn, 's1');
    runner.start('s1', workflow('feature', { onFailure: 'pause_owner' }, { merge: { max_retries: 3 } }));
    expect(await runner.run('s1')).toEqual({ status: 'held' });

    expect(() => runner.accept('s1')).toThrow('cannot be accepted without landing');
  });
});

describe('live delivery steps', () => {
  test('a build that changed nothing fails; one that did is committed, checked with its evidence kept, and lands as built', async () => {
    const { conn, root, repo, worktrees, cleanup } = deliveryProject();
    try {
      conn.prepare("INSERT INTO acceptance_checks (slice_id, check_key, position, text) VALUES ('s1', 'built', 1, 'It is built')").run();
      const clock = testClock();
      const flow = workflow('feature', {}, { review: { enabled: false } });
      let prompts = 0;
      // The first build turn leaves the worktree as it was; the retry writes the file the check looks for.
      const onPrompt = (cwd: string): void => void (prompts++ > 0 && writeFileSync(join(cwd, 'built.txt'), 'built\n'));
      const runner = testRunner(conn, liveSteps(conn, clock, worktrees, flow, { blobs: new BlobStore(join(root, 'blobs')), onPrompt }).steps, clock);
      runner.start('s1', flow);

      expect(await drive(runner, clock, 's1')).toEqual({ status: 'done' });

      const builds = conn.prepare("SELECT outcome, last_error AS error, head_commit AS head, worktree_id AS worktree FROM step_dispatches WHERE step_name = 'build' ORDER BY attempt").all();
      expect(builds).toEqual([
        { outcome: 'failed', error: 'Step build made no changes: an empty build is not a build', head: null, worktree: null },
        { outcome: 'succeeded', error: null, head: sh(repo, 'rev-parse', 'main'), worktree: expect.any(String) },
      ]);
      const check = conn.prepare('SELECT outcome, exit_code AS exitCode, classification, counts_known AS known, passed, failed, length(output_hash) AS hash FROM check_runs').all();
      expect(check).toEqual([{ outcome: 'passed', exitCode: 0, classification: 'passed', known: 1, passed: 2, failed: 0, hash: 64 }]);
      expect(conn.prepare('SELECT met FROM acceptance_checks').all()).toEqual([{ met: 1 }]);
      expect(sh(repo, 'log', '-1', '--format=%s')).toBe('Slice s1');
      expect(sh(repo, 'log', '-1', '--format=%b').trim()).toBe('Slice: s1');
    } finally {
      cleanup();
    }
  });

  /** The feature workflow with a Checks step, picking `checkNames`, between its build and its review. */
  const checked = (checkNames: string[]): Workflow => {
    const flow = workflow('feature', {}, { review: { models: [REVIEWER_SLOT] }, merge: { checkNames: ['unit'] } });
    const checks: WorkflowStep = { step_name: 'checks', step_type: 'command', adapter: 'project-check', enabled: true, models: [], max_retries: 0, timeout_ms: null, idle_timeout_ms: null, checkNames };
    return { ...flow, steps: flow.steps.flatMap((step) => (step.step_name === 'build' ? [step, checks] : [step])) };
  };
  const namedChecks = (conn: SqlConnection): void => {
    conn.prepare('DELETE FROM project_checks').run();
    const insert = conn.prepare('INSERT INTO project_checks (position, command, name) VALUES (?, ?, ?)');
    insert.run(0, "grep -q '^ok$' built.txt", 'lint');
    insert.run(1, 'test -f built.txt', 'unit');
  };

  test.each([
    { name: 'delivery-checks-step-repair: a failing Checks step is repaired and run again before review and merge', names: ['Lint'], built: 'broken',
      steps: ['build', 'checks', 'repair', 'checks', 'review', 'merge'], ran: ['lint', 'lint', 'unit'] },
  ])('$name', async ({ names, built, steps, ran }) => {
    const { conn, root, worktrees, cleanup } = deliveryProject();
    try {
      namedChecks(conn);
      const clock = testClock();
      const flow = checked(names);
      const onPrompt = (cwd: string, prompt: string): void => {
        if (prompt.includes('Do step \\"build\\"')) writeFileSync(join(cwd, 'built.txt'), `${built}\n`);
        if (prompt.includes('Repair this slice')) writeFileSync(join(cwd, 'built.txt'), 'ok\n');
        if (prompt.includes('Review the change')) conn.prepare("UPDATE step_dispatches SET verdict = 'approve' WHERE step_type = 'review' AND ended_at IS NULL").run();
      };
      const runner = testRunner(conn, liveSteps(conn, clock, worktrees, flow, { blobs: new BlobStore(join(root, 'blobs')), onPrompt }).steps, clock);
      runner.start('s1', flow);

      expect(await drive(runner, clock, 's1')).toEqual({ status: 'done' });

      expect(conn.prepare('SELECT step_name AS step FROM step_dispatches ORDER BY rowid').all().map((row) => row['step'])).toEqual(steps);
      const commands = conn.prepare('SELECT command FROM check_runs ORDER BY id').all().map((row) => (String(row['command']).startsWith('grep') ? 'lint' : 'unit'));
      expect(commands).toEqual(ran);
      if (names[0] === 'e2e') {
        expect(conn.prepare("SELECT outcome, summary FROM step_dispatches WHERE step_name = 'checks'").get())
          .toEqual({ outcome: 'succeeded', summary: 'Skipped: no matching check configured' });
      }
    } finally {
      cleanup();
    }
  });

  test.each([
    { names: ['lint'], ran: 3 },
  ])('a Checks step picking $names spares the merge a second run only when it ran all the merge asks for', async ({ names, ran }) => {
    const { conn, root, worktrees, cleanup } = deliveryProject();
    try {
      namedChecks(conn);
      const clock = testClock();
      const picked = checked([]);
      const flow: Workflow = { ...picked, steps: picked.steps.filter((step) => step.step_type !== 'review').map((step) => {
        const { checkNames: _, ...bare } = step;
        return step.step_type === 'command' && names ? { ...bare, checkNames: names } : bare;
      }) };
      const onPrompt = (cwd: string): void => writeFileSync(join(cwd, 'built.txt'), 'ok\n');
      const runner = testRunner(conn, liveSteps(conn, clock, worktrees, flow, { blobs: new BlobStore(join(root, 'blobs')), onPrompt }).steps, clock);
      runner.start('s1', flow);

      expect(await drive(runner, clock, 's1')).toEqual({ status: 'done' });

      // Both checks once when the step ran them all; `lint`, then the merge's own two, when it did not.
      expect(conn.prepare('SELECT count(*) AS n FROM check_runs').get()).toEqual({ n: ran });
    } finally {
      cleanup();
    }
  });

  test.each([
    { name: 'a worktree whose setup fails', setup: (conn: SqlConnection) => conn.transaction(() => writeSetup(conn, { workspaceCommand: 'exit 3' })), flow: workflow('docs'), step: 'build' },
  ])('$name never passes: the check did not run, and the slice holds with no retry or repair', async ({ setup, flow, step }) => {
    const { conn, worktrees, cleanup } = deliveryProject();
    try {
      setup(conn);
      const clock = testClock();
      const runner = testRunner(conn, liveSteps(conn, clock, worktrees, flow, {}).steps, clock);
      runner.start('s1', flow);

      expect(await runner.run('s1')).toEqual({ status: 'held' });

      expect(conn.prepare('SELECT step_name AS step, outcome FROM step_dispatches').all()).toEqual([{ step, outcome: 'failed' }]);
      expect(sliceRow(conn, 's1')).toMatchObject({ step, hold: { code: 'check_did_not_run' } });
    } finally {
      cleanup();
    }
  });

  test('an unreviewed workflow reverts unrelated source and test edits as scope_violation with no repair_scope_warning event', async () => {
    const { conn, root, repo, worktrees, cleanup } = deliveryProject();
    try {
      conn.prepare('INSERT OR REPLACE INTO project_checks (position, command) VALUES (0, ?)').run("grep -q '^ok$' built.ts");
      const clock = testClock();
      const flow = workflow('revert');
      let repairs = 0;
      const onPrompt = (cwd: string, prompt: string): void => {
        if (prompt.includes('Do step \\"build\\"')) writeFileSync(join(cwd, 'built.ts'), 'broken\n');
        if (!prompt.includes('Repair this slice')) return;
        repairs += 1;
        if (repairs === 1) {
          writeFileSync(join(cwd, 'unrelated.ts'), 'export const drifted = true;\n');
          writeFileSync(join(cwd, 'other.test.ts'), 'it.skip("poison", () => {});\n');
          writeFileSync(join(cwd, 'built.ts'), 'ok\n');
        } else {
          writeFileSync(join(cwd, 'built.ts'), 'ok\n');
        }
      };
      const runner = testRunner(conn, liveSteps(conn, clock, worktrees, flow, { blobs: new BlobStore(join(root, 'blobs')), onPrompt }).steps, clock);
      runner.start('s1', flow);

      expect(await drive(runner, clock, 's1')).toEqual({ status: 'done' });
      expect(conn.prepare("SELECT outcome, failure_kind AS kind FROM step_dispatches WHERE step_name = 'check_repair' ORDER BY rowid").all())
        .toEqual([{ outcome: 'failed', kind: 'scope_violation' }, { outcome: 'succeeded', kind: null }]);
      expect(conn.prepare("SELECT 1 FROM pipeline_events WHERE kind = 'repair_scope_warning'").all()).toEqual([]);
      const landed = sh(repo, 'ls-tree', '-r', '--name-only', 'main').split('\n');
      expect(landed).toContain('built.ts');
      expect(landed).not.toContain('unrelated.ts');
      expect(landed).not.toContain('other.test.ts');
    } finally {
      cleanup();
    }
  });


test('changes_needed hands the reviewer\'s findings to a repair, whose commit is re-checked and reviewed again before it lands', async () => {
    const { conn, root, repo, worktrees, cleanup } = deliveryProject();
    try {
      const clock = testClock();
      const flow = workflow('feature', {}, { review: { models: [REVIEWER_SLOT] } });
      const repairPrompts: string[] = [];
      let reviews = 0;
      const onPrompt = (cwd: string, prompt: string): void => {
        if (prompt.includes('Do step \\"build\\"')) writeFileSync(join(cwd, 'built.txt'), 'built\n');
        // The reviewer records its verdict and findings on its running dispatch, as the relay tools do.
        if (prompt.includes('Review the change')) {
          const [verdict, findings] = reviews++ === 0 ? ['changes_needed', '["Rename x"]'] : ['approve', null];
          conn.prepare("UPDATE step_dispatches SET verdict = ?, findings_json = ? WHERE step_type = 'review' AND ended_at IS NULL").run(verdict, findings);
        }
        if (!prompt.includes('Repair this slice')) return;
        repairPrompts.push(prompt);
        // In scope: the file the build changed.
        writeFileSync(join(cwd, 'built.txt'), 'fixed\n');
      };
      const runner = testRunner(conn, liveSteps(conn, clock, worktrees, flow, { blobs: new BlobStore(join(root, 'blobs')), onPrompt }).steps, clock);
      runner.start('s1', flow);

      expect(await drive(runner, clock, 's1')).toEqual({ status: 'done' });

      expect(repairPrompts).toHaveLength(1);
      expect(repairPrompts[0]).toContain('- Rename x');
      const steps = conn.prepare('SELECT step_name AS step, findings_json AS findings, head_commit AS head, worktree_id AS worktree FROM step_dispatches ORDER BY rowid').all();
      expect(steps).toEqual([
        { step: 'build', findings: null, head: expect.any(String), worktree: expect.any(String) },
        { step: 'review', findings: '["Rename x"]', head: null, worktree: null },
        { step: 'repair', findings: null, head: sh(repo, 'rev-parse', 'main'), worktree: expect.any(String) },
        { step: 'review', findings: null, head: null, worktree: null },
        { step: 'merge', findings: null, head: null, worktree: null },
      ]);
      expect(conn.prepare("SELECT outcome FROM check_runs ORDER BY id").all()).toEqual([{ outcome: 'passed' }]);
      expect(conn.prepare("SELECT json_extract(config_json, '$.timeoutMs') AS ms FROM step_dispatches WHERE step_name = 'merge'").get()).toEqual({ ms: 20 * 60_000 });
    } finally {
      cleanup();
    }
  });
});

describe('dual parallel review', () => {
  const A = { runner: 'codex', model: 'gpt-5' } as const;
  const B = { runner: 'agy', model: 'gemini-3-pro' } as const;
  const C = { runner: 'claude', model: 'opus' } as const;
  type Route = { runner: string; model: string };
  type Answer = 'crash' | { verdict: 'approve' | 'changes_needed' | 'needs_decision'; findings?: string[] };

  /** A reviewer adapter that routes like the live one: the first slot not failed or held by a peer, scripted per model. */
  function reviewers(script: Record<string, Answer[]>) {
    const ran: { model: string; reserved: readonly Route[] }[] = [];
    let running = 0;
    let peak = 0;
    const { adapters, calls, contexts } = scriptedAdapters();
    const review: StepAdapter = {
      async run(context) {
        const taken = [...context.failedRoutes, ...(context.reserved ?? [])];
        const route = context.step.models.find((slot) => !taken.some((other) => other.model === slot.model));
        if (!route) return { outcome: 'failed', summary: 'No model can run the review' };
        context.routed(route);
        calls.push('review');
        ran.push({ model: route.model, reserved: context.reserved ?? [] });
        peak = Math.max(peak, ++running);
        await Promise.resolve();
        running--;
        const answer = script[route.model]?.shift() ?? { verdict: 'approve' };
        if (answer === 'crash') return { outcome: 'failed', route, summary: 'The reviewer gave no verdict', failureKind: 'runner_error' };
        return { outcome: 'succeeded', route, verdict: answer.verdict, summary: `${route.model}: ${answer.verdict}`, findings: answer.findings ?? [] };
      },
    };
    return { adapters: { ...adapters, review }, calls, contexts, ran, peak: () => peak };
  }
  const dual = (): Workflow => workflow('feature', {}, { review: { models: [A, B, C], parallelModels: 2 } });

  test('the top two slots review at once and both approving merges directly, small notes kept on the record', async () => {
    const conn = testProject();
    const { adapters, calls, ran, peak } = reviewers({ 'gpt-5': [{ verdict: 'approve', findings: ['[small] a.ts:1 rename'] }] });
    const runner = testRunner(conn, adapters);
    addSlice(conn, 's1');
    runner.start('s1', dual());

    expect(await runner.run('s1')).toEqual({ status: 'done' });
    expect(calls).toEqual(['build', 'review', 'review', 'merge']);
    expect(ran.map(({ model }) => model)).toEqual(['gpt-5', 'gemini-3-pro']);
    expect(peak()).toBe(2);
    expect(conn.prepare("SELECT verdict, findings_json AS findings FROM step_dispatches WHERE step_name = 'review' ORDER BY rowid").all())
      .toEqual([{ verdict: 'approve', findings: '["[small] a.ts:1 rename"]' }, { verdict: 'approve', findings: '[]' }]);
  });

  test('both reviewers\' must findings reach one repair, then only the dissenter reviews again', async () => {
    const conn = testProject();
    const { adapters, calls, ran } = reviewers({
      'gpt-5': [{ verdict: 'changes_needed', findings: ['[must] a.ts:1 crash'] }],
      'gemini-3-pro': [{ verdict: 'approve' }],
    });
    const runner = testRunner(conn, adapters);
    addSlice(conn, 's1');
    runner.start('s1', dual());

    expect(await runner.run('s1')).toEqual({ status: 'done' });
    expect(calls).toEqual(['build', 'review', 'review', 'repair', 'review', 'merge']);
    // Round 2: the approver is held back, so the one lane left is the dissenter's.
    expect(ran.map(({ model }) => model)).toEqual(['gpt-5', 'gemini-3-pro', 'gpt-5']);
    expect(ran[2]?.reserved).toEqual([B]);
    expect(runtimeRow(conn, 's1').settled_review_json).toBe('[]');
  });

  test('needs_decision outranks a peer\'s changes_needed: the slice holds for the owner and nothing is repaired', async () => {
    const conn = testProject();
    const { adapters, calls } = reviewers({
      'gpt-5': [{ verdict: 'changes_needed', findings: ['[must] a.ts:1 crash'] }],
      'gemini-3-pro': [{ verdict: 'needs_decision', findings: ['[must] which API to keep'] }],
    });
    const runner = testRunner(conn, adapters);
    addSlice(conn, 's1');
    runner.start('s1', dual());

    expect(await runner.run('s1')).toEqual({ status: 'held' });
    expect(calls).toEqual(['build', 'review', 'review']);
    expect(sliceRow(conn, 's1').hold?.code).toBe('needs_decision');
  });

  test('a crashing reviewer switches to the next slot inside its lane while its peer keeps running', async () => {
    const conn = testProject();
    const { adapters, calls, ran } = reviewers({ 'gpt-5': ['crash'] });
    const runner = testRunner(conn, adapters);
    addSlice(conn, 's1');
    runner.start('s1', dual());

    expect(await runner.run('s1')).toEqual({ status: 'done' });
    expect(calls).toEqual(['build', 'review', 'review', 'review', 'merge']);
    expect(ran.map(({ model }) => model)).toEqual(['gpt-5', 'gemini-3-pro', 'opus']);
    expect(conn.prepare("SELECT outcome, model_id AS model FROM step_dispatches WHERE step_name = 'review' ORDER BY rowid").all())
      .toEqual([{ outcome: 'failed', model: 'gpt-5' }, { outcome: 'succeeded', model: 'gemini-3-pro' }, { outcome: 'succeeded', model: 'opus' }]);
    expect(JSON.parse(String(runtimeRow(conn, 's1').tried_routes_json))).toContainEqual({ step: 'review', route: A, executionFailed: true });
  });

  test('an early-finishing lane closes immediately so the watchdog cannot reap it while its slower peer runs past idle_timeout_ms', async () => {
    const conn = testProject();
    const clock = testClock();
    const { adapters, calls } = scriptedAdapters();
    let releasePeer!: () => void;
    let peerContext!: StepContext;
    let started = 0;
    const review: StepAdapter = {
      async run(context) {
        const lane = started++;
        const route = lane === 0 ? A : B;
        context.routed(route);
        calls.push('review');
        if (lane === 0) return { outcome: 'succeeded', route, verdict: 'approve', summary: 'fast ok', usage: { inputTokens: 100, outputTokens: 20, costUsd: 0.01 } };
        peerContext = context;
        await new Promise<void>((resolve) => { releasePeer = resolve; });
        return { outcome: 'succeeded', route, verdict: 'approve', summary: 'slow ok', usage: { inputTokens: 200, outputTokens: 40, costUsd: 0.02 } };
      },
    };
    const runner = testRunner(conn, { ...adapters, review }, clock);
    addSlice(conn, 's1');
    runner.start('s1', dual());
    await runner.advance('s1'); // build
    const reviewing = runner.advance('s1');
    // Flush microtasks so lane 0 finishes and closes its dispatch while lane 1 is still running.
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(conn.prepare("SELECT count(*) AS n FROM step_dispatches WHERE step_name = 'review' AND ended_at IS NOT NULL").get()).toEqual({ n: 1 });
    // Advance past the 20 min default idle timeout; lane 1 heartbeats, lane 0 is already closed and must not be reaped.
    clock.add(18 * 60_000);
    peerContext.heartbeat();
    clock.add(4 * 60_000);
    expect(sweepStaleDispatches(conn, clock.now())).toEqual([]);
    releasePeer();
    await reviewing;

    expect(await runner.run('s1')).toEqual({ status: 'done' });
    expect(calls).toEqual(['build', 'review', 'review', 'merge']);
    expect(conn.prepare("SELECT outcome, verdict, input_tokens AS tokens FROM step_dispatches WHERE step_name = 'review' ORDER BY rowid").all())
      .toEqual([{ outcome: 'succeeded', verdict: 'approve', tokens: 100 }, { outcome: 'succeeded', verdict: 'approve', tokens: 200 }]);
  });

  test('concurrent verdictTool check rulings merge deterministically (AND of met) regardless of completion order', async () => {
    const conn = testProject();
    const clock = testClock();
    const server = new ToolServer({ verdict: verdictTool(conn, clock.now) });
    const { adapters } = scriptedAdapters();
    let resolveFast!: () => void;
    let started = 0;
    const review: StepAdapter = {
      async run(context) {
        const lane = started++;
        const route = lane === 0 ? A : B;
        context.routed(route);
        const token = server.grant({ role: 'worker', sessionId: `sess-${lane}`, dispatchId: context.dispatchId });
        if (lane === 0) {
          // Reviewer A finishes first with needs_decision and rules c1 unmet.
          await server.call(token, 'verdict', { verdict: 'needs_decision', summary: 'Need API choice', checks: [{ checkId: 'c1', met: false, reason: 'Missing guard' }] });
          resolveFast();
          return { outcome: 'succeeded', route, verdict: 'needs_decision', summary: 'Need API choice', findings: ['Acceptance check c1 is not met: Missing guard'] };
        }
        // Reviewer B finishes second with approve and rules c1 met; must not overwrite Reviewer A's met=0.
        await new Promise<void>((resolve) => { resolveFast = resolve; });
        await server.call(token, 'verdict', { verdict: 'approve', summary: 'Looks fine', checks: [{ checkId: 'c1', met: true, reason: 'Ok to me' }] });
        return { outcome: 'succeeded', route, verdict: 'approve', summary: 'Looks fine', findings: [] };
      },
    };
    const runner = testRunner(conn, { ...adapters, review }, clock);
    addSlice(conn, 's1');
    conn.prepare("INSERT INTO acceptance_checks (slice_id, check_key, position, text, proof) VALUES ('s1', 'c1', 1, 'Guard present', 'review')").run();
    runner.start('s1', dual());

    expect(await runner.run('s1')).toEqual({ status: 'held' });
    expect(sliceRow(conn, 's1').hold?.code).toBe('needs_decision');
    expect(conn.prepare("SELECT met, ruled_reason AS reason FROM acceptance_checks WHERE slice_id = 's1' AND check_key = 'c1'").get())
      .toEqual({ met: 0, reason: 'Missing guard' });
  });

  test('remote-turn-interrupt-handling: a reviewer whose worker is lost makes the whole dual round run again, at no cost', async () => {
    const conn = testProject();
    const { adapters } = scriptedAdapters();
    let started = 0;
    const review: StepAdapter = {
      async run(context) {
        const route = started++ === 0 ? A : B;
        context.routed(route);
        if (route === A) return { outcome: 'requeue', route, workerLost: true };
        return { outcome: 'succeeded', route, verdict: 'approve', summary: 'Fine' };
      },
    };
    const runner = testRunner(conn, { ...adapters, review });
    addSlice(conn, 's1');
    runner.start('s1', dual());
    for (let i = 0; i < 2; i++) await runner.advance('s1');
    expect(conn.prepare("SELECT outcome FROM step_dispatches WHERE step_name = 'review' ORDER BY rowid").all())
      .toEqual([{ outcome: 'interrupted' }, { outcome: 'interrupted' }]);
    expect(runtimeRow(conn, 's1')).toMatchObject({ retry_count: 0 });
    // the round counts as one loss, however many of its lanes it took down: the next round's is the second
    expect(sliceRow(conn, 's1').hold).toBeNull();
    started = 0;
    await runner.advance('s1');
    expect(sliceRow(conn, 's1').hold).toMatchObject({ code: 'owner_requested' });
  });

  test('an engine restart mid-review interrupts the lane that already finished too, so resume is a clean round 1', async () => {
    const conn = testProject();
    const clock = testClock();
    const { adapters } = scriptedAdapters();
    let started = 0;
    const review: StepAdapter = {
      async run(context) {
        const route = started++ === 0 ? A : B;
        context.routed(route);
        if (route === A) return { outcome: 'succeeded', route, verdict: 'changes_needed', summary: 'Fix A', findings: ['[must] a.ts:1 bug'] };
        return new Promise(() => undefined);
      },
    };
    const runner = testRunner(conn, { ...adapters, review }, clock);
    addSlice(conn, 's1');
    runner.start('s1', dual());
    await runner.advance('s1');
    void runner.advance('s1');
    await new Promise<void>((resolve) => setImmediate(resolve));

    // The old engine died here: a fresh one reconciles from the database alone.
    expect(reconcileAfterRestart(conn, clock.now())).toEqual(['s1']);
    const runId = String(runtimeRow(conn, 's1').run_id);
    expect(conn.prepare("SELECT outcome FROM step_dispatches WHERE step_name = 'review' ORDER BY rowid").all())
      .toEqual([{ outcome: 'interrupted' }, { outcome: 'interrupted' }]);
    expect(loadReviewHistory(conn, runId, A)).toEqual({ round: 1, previous: null, scopeWarnedFiles: [] });
  });

  test('does not merge when one parallel lane approves and its peer crashes with no fallback slot', async () => {
    const conn = testProject();
    const clock = testClock();
    const { adapters, calls, ran } = reviewers({
      'gpt-5': [{ verdict: 'approve' }],
      'gemini-3-pro': ['crash'],
      'opus': [{ verdict: 'approve' }],
    });
    const runner = testRunner(conn, adapters, clock);
    addSlice(conn, 's1');
    runner.start('s1', workflow('feature', {}, { review: { models: [A, B], parallelModels: 2 } }));

    await runner.advance('s1'); // build
    await runner.advance('s1'); // dual review: A approves, B crashes with no fallback slot

    const runId = String(runtimeRow(conn, 's1').run_id);
    expect(calls).toEqual(['build', 'review', 'review']);
    expect(sliceRow(conn, 's1')).toMatchObject({ state: 'active', step: 'review', hold: null });
    expect(new RuntimeStore(conn).standingApprovers(runId, 'review')).toEqual([A]);
    expect(JSON.parse(String(runtimeRow(conn, 's1').tried_routes_json))).toContainEqual({ step: 'review', route: B, executionFailed: true });
    expect(conn.prepare("SELECT count(*) AS n FROM pipeline_events WHERE kind = 'review_switch'").get()).toEqual({ n: 1 });

    // Once a replacement slot C is configured, only the missing reviewer runs (A's standing approval is preserved) and the slice merges.
    conn.transaction(() => new RuntimeStore(conn).saveWorkflow(runId, workflow('feature', {}, { review: { models: [A, B, C], parallelModels: 2 } }), clock.now()));
    expect(await runner.run('s1')).toEqual({ status: 'done' });
    expect(ran.map(({ model }) => model)).toEqual(['gpt-5', 'gemini-3-pro', 'opus']);
    expect(ran[2]?.reserved).toEqual([A]);
    expect(calls).toEqual(['build', 'review', 'review', 'review', 'merge']);
  });

  test('a lane whose runnerLaunch fails stamps its route before returning so its peer picks a different slot', async () => {
    const conn = testProject();
    // The live review prompt is larger than an inline payload, so it needs a blob folder it can write to.
    const blobDir = mkdtempSync(join(tmpdir(), 'relay-blobs-'));
    onTestFinished(() => rmSync(blobDir, { recursive: true, force: true }));
    const clock = testClock();
    const { adapters } = scriptedAdapters();
    const flow = workflow('feature', { usesWorktree: false }, { review: { models: [A, B, C], parallelModels: 2 } });
    const multiCatalog = [A, B, C].map((slot) => ({ ...slot, available: true }));
    const brokenCodex = { ...subscription('codex', 0), launch: { command: '', args: [], env: {} } };
    const agySub = { ...subscription('agy', 0), launch: { command: 'agy', args: [], env: {} } };
    const claudeSub = { ...subscription('claude', 0), launch: { command: 'claude', args: [], env: {} } };
    const live = liveAdapters({
      conn, blobs: new BlobStore(blobDir), now: clock.now,
      deployment: () => Promise.resolve({ integrationKey: 'relay', mode: 'none' }),
      worktrees: { project: { repoDir: '/nonexistent' }, toolsEnv: async () => ({}) } as unknown as Worktrees,
      tools: { server: new ToolServer({}), url: 'http://127.0.0.1:1', mcpCommand: ['relay-mcp'] },
      snapshots: () => ({
        workflows: { type: 'snapshot.workflows', workflows: [flow], catalog: multiCatalog },
        quota: { subscriptions: [brokenCodex, agySub, claudeSub] }, agents: null, config: null,
      }),
      spawn: (cmd) => mockRunner(7, {
        notification: () => undefined,
        request: (method) => {
          if (method === 'session/new') return Promise.resolve({ sessionId: 't1', configOptions: [{ id: 'model', category: 'model' }] });
          if (method === 'session/prompt') {
            conn.prepare("UPDATE step_dispatches SET verdict = 'approve', summary = 'ok', findings_json = '[]' WHERE ended_at IS NULL AND runner_kind = ?").run(cmd);
            return Promise.resolve({ stopReason: 'end_turn' });
          }
          return Promise.resolve({});
        },
      }).child,
    });
    const runner = testRunner(conn, { ...adapters, review: live.steps.review }, clock);
    addSlice(conn, 's1');
    runner.start('s1', flow);

    // Build and test pass; dual review: lane 0 fails launch on A (stamps A), lane 1 picks B (not A), lane 0 falls back to C, then merges.
    expect(await runner.run('s1')).toEqual({ status: 'done' });
    const dispatches = conn.prepare("SELECT outcome, model_id AS model FROM step_dispatches WHERE step_name = 'review' ORDER BY rowid").all() as { outcome: string; model: string }[];
    // A failed exactly once (never duplicated by lane 1), and both B and C succeeded.
    expect(dispatches.filter((d) => d.model === 'gpt-5')).toEqual([{ outcome: 'failed', model: 'gpt-5' }]);
    expect(dispatches.filter((d) => d.outcome === 'succeeded').map((d) => d.model).sort()).toEqual(['gemini-3-pro', 'opus']);
  });

  test.each([
    { code: 'quota' as const, hold: holdOf({ code: 'quota', runners: ['claude'], earliestResetAt: 10_000 }) },
  ])('preserves typed $code hold when a dual-review fallback slot is unroutable instead of flattening into escalation_exhausted', async ({ code, hold }) => {
    const conn = testProject();
    const clock = testClock();
    const { adapters } = scriptedAdapters();
    const review: StepAdapter = {
      async run(context) {
        const taken = [...context.failedRoutes, ...(context.reserved ?? [])];
        const route = context.step.models.find((slot) => !taken.some((other) => other.model === slot.model));
        if (!route) return { outcome: 'failed', summary: 'No model' };
        if (route.model === 'opus') return { outcome: 'failed', summary: `No model can run review now (${hold.code}: ${hold.reason})`, hold };
        context.routed(route);
        await Promise.resolve();
        if (route.model === 'gpt-5') return { outcome: 'failed', route, summary: 'Runner crashed', failureKind: 'runner_error' };
        return { outcome: 'succeeded', route, verdict: 'approve', summary: 'ok', findings: [] };
      },
    };
    const runner = testRunner(conn, { ...adapters, review }, clock);
    addSlice(conn, 's1');
    runner.start('s1', workflow('feature', {}, { review: { models: [A, B, C], parallelModels: 2, max_retries: 0 } }));

    await runner.advance('s1'); // build
    await runner.advance('s1'); // dual review: A crashes, B approves, fallback C returns typed hold

    const runId = String(runtimeRow(conn, 's1').run_id);
    expect(sliceRow(conn, 's1')).toMatchObject({ state: 'active', step: 'review', hold: { code } });
    expect(new RuntimeStore(conn).standingApprovers(runId, 'review')).toEqual([B]);
    expect(JSON.parse(String(runtimeRow(conn, 's1').tried_routes_json))).toContainEqual({ step: 'review', route: A, executionFailed: true });
  });

const triple = (): Workflow => workflow('feature', {}, { review: { models: [A, B, C], parallelModels: 3 } });

test('three reviewers run side by side and merge; two approvals with a timed-out third never approve', async () => {
    const conn = testProject();
    const happy = reviewers({});
    const runner = testRunner(conn, happy.adapters);
    addSlice(conn, 's1');
    runner.start('s1', triple());
    expect(await runner.run('s1')).toEqual({ status: 'done' });
    expect(happy.ran.map(({ model }) => model)).toEqual(['gpt-5', 'gemini-3-pro', 'opus']);
    expect(happy.peak()).toBe(3);

    const missing = testProject();
    const { adapters, calls } = reviewers({ opus: ['crash'] });
    const second = testRunner(missing, adapters);
    addSlice(missing, 's1');
    second.start('s1', triple());
    for (let step = 0; step < 2; step++) await second.advance('s1');
    expect(calls).toEqual(['build', 'review', 'review', 'review']);
    expect(sliceRow(missing, 's1')).toMatchObject({ state: 'active', step: 'review', hold: null });
    expect(new RuntimeStore(missing).standingApprovers(String(runtimeRow(missing, 's1').run_id), 'review')).toEqual([A, B]);
  });
});

describe('review execution failures', () => {
  const GPT = { runner: 'codex', model: 'gpt-5' } as const;
  const GEMINI = { runner: 'agy', model: 'gemini-3-pro' } as const;
  const abort = (route: { runner: string; model: string }, failureKind: 'no_verdict' | 'runner_error') =>
    ({ outcome: 'failed' as const, route, summary: 'The reviewer gave no verdict', failureKind });

  test('switch at once to the next reviewer, marked executionFailed, never repairing or replanning working code', async () => {
    const conn = testProject();
    const clock = testClock();
    const { adapters, calls, contexts } = scriptedAdapters({ review: [abort(GPT, 'runner_error'), abort(GEMINI, 'no_verdict'), 'approve'] });
    const runner = testRunner(conn, adapters, clock);
    addSlice(conn, 's1');
    runner.start('s1', workflow('feature'));

    // No backoff: the clock never moves.
    expect(await runner.run('s1')).toEqual({ status: 'done' });
    expect(calls).toEqual(['build', 'review', 'review', 'review', 'merge']);
    expect(calls).not.toContain('repair');
    const reviews = contexts.filter((context) => context.step.step_name === 'review');
    expect(reviews.map((context) => context.failedRoutes)).toEqual([[], [GPT], [GPT, GEMINI]]);
    const tried = JSON.parse(String(runtimeRow(conn, 's1').tried_routes_json)) as unknown[];
    expect(tried).toEqual(expect.arrayContaining([
      { step: 'review', route: GPT, executionFailed: true }, { step: 'review', route: GEMINI, executionFailed: true },
    ]));
    expect(conn.prepare("SELECT failure_kind AS kind FROM step_dispatches WHERE step_name = 'review' ORDER BY rowid").all())
      .toEqual([{ kind: 'runner_error' }, { kind: 'no_verdict' }, { kind: null }]);
    expect(runtimeRow(conn, 's1')).toMatchObject({ retry_count: 0 });
    expect(conn.prepare("SELECT count(*) AS n FROM pipeline_events WHERE kind = 'review_switch'").get()).toEqual({ n: 2 });
  });

  test('a review the watchdog reaps keeps the route it hung on, so the next review switches off it instead of rerunning it', async () => {
    const conn = testProject();
    const clock = testClock();
    const { adapters, calls, contexts } = scriptedAdapters({ review: ['hang_routed'] });
    const runner = testRunner(conn, adapters, clock);
    addSlice(conn, 's1');
    runner.start('s1', workflow('feature'));
    await runner.advance('s1');
    const settled = runner.advance('s1');

    clock.add(2 * 60 * 60_000);
    for (const reaped of sweepStaleDispatches(conn, clock.now())) runner.abort(reaped.id, reaped.reason);
    await settled;

    expect(await runner.run('s1')).toEqual({ status: 'done' });
    expect(calls).toEqual(['build', 'review', 'review', 'merge']);
    const hung = { runner: 'claude', model: 'opus' };
    expect(contexts.filter((context) => context.step.step_name === 'review').map((context) => context.failedRoutes)).toEqual([[], [hung]]);
    expect(JSON.parse(String(runtimeRow(conn, 's1').tried_routes_json))).toContainEqual({ step: 'review', route: hung, executionFailed: true });
    expect(conn.prepare("SELECT outcome, runner_kind AS runner, model_id AS model FROM step_dispatches WHERE step_name = 'review' ORDER BY rowid").all())
      .toEqual([{ outcome: 'timed_out', runner: 'claude', model: 'opus' }, { outcome: 'succeeded', runner: 'claude', model: 'opus' }]);
  });

});

describe('onFailure policies', () => {

  test('a merge conflict gives up its queue place, is resolved once, re-checked and merged without another review', async () => {
    const conn = testProject();
    const conflict = { outcome: 'failed' as const, summary: 'Gave way in the merge queue', failureKind: 'merge_conflict' as const, files: ['shared.txt'] };
    const { adapters, calls } = scriptedAdapters({ merge: [conflict] });
    const runner = testRunner(conn, adapters);
    addSlice(conn, 's1');
    runner.start('s1', workflow('feature'));

    expect(await runner.run('s1')).toEqual({ status: 'done' });
    expect(calls).toEqual(['build', 'review', 'merge', 'resolve_conflict', 'merge']);
    expect(runtimeRow(conn, 's1')).toMatchObject({ conflict_resolutions: 1, merge_queue_seq: null });
    const events = conn.prepare("SELECT kind, data_json AS data FROM pipeline_events WHERE slice_id = 's1' AND kind = 'resolve_conflict'").all();
    expect(events).toEqual([{ kind: 'resolve_conflict', data: JSON.stringify({ files: ['shared.txt'] }) }]);
    expect(conn.prepare("SELECT failure_kind AS kind FROM step_dispatches WHERE step_name = 'merge' ORDER BY rowid").all())
      .toEqual([{ kind: 'merge_conflict' }, { kind: null }]);
  });

  test.each([
    { name: 'a fourth conflict', spent: 3, script: { merge: ['c', 'c', 'c', 'c'] }, calls: ['build', 'review', 'merge', ...Array.from({ length: 3 }, () => ['resolve_conflict', 'merge']).flat()] },
  ])('$name holds as merge_failed at the merge, and a retry grants a fresh resolution', async ({ spent, script, calls: expected }) => {
    const conn = testProject();
    const conflict = { outcome: 'failed' as const, summary: 'Conflicts with main', failureKind: 'merge_conflict' as const };
    const answers = Object.fromEntries(Object.entries(script).map(([step, list]) => [step, list.map((each) => (each === 'c' ? conflict : each as 'ok'))]));
    const { adapters, calls } = scriptedAdapters(answers);
    const runner = testRunner(conn, adapters);
    addSlice(conn, 's1');
    runner.start('s1', workflow('feature'));

    expect(await runner.run('s1')).toEqual({ status: 'held' });
    expect(calls).toEqual(expected);
    expect(calls).not.toContain('repair');
    expect(sliceRow(conn, 's1')).toMatchObject({ step: 'merge', hold: { code: 'merge_failed' } });
    expect(runtimeRow(conn, 's1')).toMatchObject({ conflict_resolutions: spent, merge_queue_seq: null });
  });

  describe('a handed-off pairing workspace', () => {
    /** A slice `s1` whose pairing chat `chat1` worked in its own workspace, with the owner's two messages and the file the check wants. */
    async function paired() {
      const project = deliveryProject();
      const { conn, worktrees } = project;
      conn.db.exec("INSERT INTO sessions (id, agent_name, runner_kind, state, created_at, updated_at) VALUES ('chat1', 'Pair', 'claude', 'idle', 1, 1)");
      const add = conn.prepare("INSERT INTO items (session_id, item_key, ordinal, kind, payload_json, hidden, created_at, updated_at) VALUES ('chat1', ?, ?, ?, ?, 0, 1, 1)");
      add.run('a', 1, 'user_message', JSON.stringify({ text: 'Keep the header sticky', source: 'owner' }));
      add.run('b', 2, 'assistant_message', JSON.stringify({ text: 'Done, sticky now' }));
      add.run('c', 3, 'user_message', JSON.stringify({ text: 'Use the existing token', source: 'owner' }));
      const pair = await worktrees.createPair('chat1', { sliceId: 's1' });
      // The handoff commits the paired work before queuing it, so the checked commit holds it.
      writeFileSync(join(pair.path, 'built.txt'), 'built\n');
      sh(pair.path, 'add', '-A');
      sh(pair.path, 'commit', '--quiet', '-m', 'paired work');
      return { ...project, pair };
    }

    test('is attached to its run, skips the build, is reviewed with the pairing messages and survives a put-back', async () => {
      const { conn, root, worktrees, pair, cleanup } = await paired();
      try {
        const clock = testClock();
        const flow = pairedWorkflow(workflow('feature', {}, { review: { models: [REVIEWER_SLOT] } }));
        const prompts: string[] = [];
        const onPrompt = (_cwd: string, prompt: string): void => {
          prompts.push(prompt);
          conn.prepare("UPDATE step_dispatches SET verdict = 'approve' WHERE step_type = 'review' AND ended_at IS NULL").run();
        };
        const runner = testRunner(conn, liveSteps(conn, clock, worktrees, flow, { blobs: new BlobStore(join(root, 'blobs')), onPrompt }).steps, clock);
        expect(pairedWorkOf(conn, 's1')).toEqual({ sessionId: 'chat1', worktreeId: pair.id, free: true });
        expect(flow.steps.filter((step) => step.enabled && step.step_type === 'agent')).toEqual([]);
        expect(flow.onFailure).toBe('repair_only');

        runner.start('s1', flow, pair.id);
        const runId = String(runtimeRow(conn, 's1').run_id);
        expect(worktrees.buildFor(runId)?.id).toBe(pair.id);
        await runner.advance('s1');

        expect(conn.prepare('SELECT step_name AS step, head_commit AS head, worktree_id AS worktree FROM step_dispatches ORDER BY created_at, rowid').all())
          .toEqual([{ step: 'review', head: null, worktree: null }]);
        expect(sh(pair.path, 'diff', '--name-only', 'main', sh(pair.path, 'rev-parse', 'HEAD'))).toBe('built.txt');
        expect(prompts).toHaveLength(1);
        expect(prompts[0]).toContain('Keep the header sticky');
        expect(prompts[0]).toContain('Use the existing token');
        expect(prompts[0]).not.toContain('Done, sticky now');

        await worktrees.removeForRun(runId);
        expect(worktrees.buildFor(runId)).toBeUndefined();
        expect(existsSync(pair.path)).toBe(true);
        expect(sh(pair.path, 'rev-parse', '--abbrev-ref', 'HEAD')).toBe('pair/chat1');
      } finally {
        cleanup();
      }
    });

  });

  /** What a merge dispatch is doing when it ends: stamps `$.mergePhase` and what its check ran on, as the merge queue does live. */
  const stamping = (conn: SqlConnection, adapters: ReturnType<typeof scriptedAdapters>['adapters'], mark: { phase?: string; basis?: 'as_built' | 'rebased'; keys?: readonly string[] }): void => {
    const inner = adapters.merge;
    (adapters as { merge: StepAdapter }).merge = {
      run(context: StepContext) {
        if (mark.keys?.[context.attempt - 1] === 'land') {
          conn.prepare("UPDATE step_dispatches SET config_json = json_set(config_json, '$.checked', json('true')) WHERE id = ?").run(context.dispatchId);
        } else if (mark.keys) {
          conn.prepare("UPDATE step_dispatches SET config_json = json_set(config_json, '$.commandEvidence', json(?)) WHERE id = ?")
            .run(JSON.stringify({ outcome: 'tests_failed', keys: [mark.keys[context.attempt - 1]] }), context.dispatchId);
        }
        if (mark.phase) conn.prepare("UPDATE step_dispatches SET config_json = json_set(coalesce(config_json, '{}'), '$.mergePhase', ?) WHERE id = ?").run(mark.phase, context.dispatchId);
        if (mark.basis) conn.prepare("UPDATE step_dispatches SET config_json = json_set(coalesce(config_json, '{}'), '$.mergeCheck', json(?)) WHERE id = ?").run(JSON.stringify({ basis: mark.basis }), context.dispatchId);
        return inner.run(context);
      },
    };
  };
  const repairBudget = (workflow('feature').steps.find((step) => step.step_type === 'repair')?.max_retries ?? 0) + 1;

  test('a failed check on a branch that never moved gives up its queue place, is repaired in place and merged again, never retried blind', async () => {
    const conn = testProject();
    // the merge would allow 3 reruns: none is spent re-testing the same failing build
    const { adapters, calls } = scriptedAdapters({ merge: [testsFailed] });
    stamping(conn, adapters, { basis: 'as_built' });
    const runner = testRunner(conn, adapters);
    addSlice(conn, 's1');
    runner.start('s1', workflow('feature', {}, { merge: { max_retries: 3 } }));

    expect(await runner.run('s1')).toEqual({ status: 'done' });
    // the merge checks again itself: no test step in between
    expect(calls).toEqual(['build', 'review', 'merge', 'check_repair', 'merge']);
    expect(runtimeRow(conn, 's1')).toMatchObject({ check_repairs: 1, rebase_repairs: 0, conflict_resolutions: 0, merge_queue_seq: null, retry_count: 0, review_repairs: 0 });
    const events = conn.prepare("SELECT data_json AS data FROM pipeline_events WHERE slice_id = 's1' AND kind = 'check_repair'").all();
    expect(events).toEqual([{ data: JSON.stringify({ failedStep: 'merge', attempt: 1 }) }]);
  });

  test('a failed check after rebasing onto newer work runs a post-rebase repair, not a check repair, and merges again', async () => {
    const conn = testProject();
    const { adapters, calls } = scriptedAdapters({ merge: [testsFailed] });
    stamping(conn, adapters, { basis: 'rebased' });
    const runner = testRunner(conn, adapters);
    addSlice(conn, 's1');
    runner.start('s1', workflow('feature'));

    expect(await runner.run('s1')).toEqual({ status: 'done' });
    expect(calls).toEqual(['build', 'review', 'merge', 'post_rebase_repair', 'merge']);
    expect(runtimeRow(conn, 's1')).toMatchObject({ rebase_repairs: 1, check_repairs: 0, merge_queue_seq: null });
    expect(conn.prepare("SELECT data_json AS data FROM pipeline_events WHERE slice_id = 's1' AND kind = 'post_rebase_repair'").all()).toEqual([{ data: JSON.stringify({ failedStep: 'merge', attempt: 1 }) }]);
  });

  test('when automatic check repairs run out the slice pauses for the owner with its reviewed code intact: never a replan', async () => {
    const conn = testProject();
    const { adapters, calls } = scriptedAdapters({ merge: Array.from({ length: repairBudget + 1 }, () => testsFailed) });
    stamping(conn, adapters, { basis: 'as_built' });
    const runner = testRunner(conn, adapters);
    addSlice(conn, 's1');
    runner.start('s1', workflow('feature'));

    expect(await runner.run('s1')).toEqual({ status: 'held' });
    expect(calls).toEqual(['build', 'review', ...Array.from({ length: repairBudget }, () => ['merge', 'check_repair']).flat(), 'merge']);
    expect(calls).not.toContain('replan');
    expect(sliceRow(conn, 's1')).toMatchObject({
      step: 'merge',
      hold: { code: 'merge_failed', reason: `The build still fails the project’s checks after ${repairBudget} automatic repairs. Fix it on the slice’s branch, then retry the merge.`, detail: { lastError: '1 test failed' } },
    });
    expect(runtimeRow(conn, 's1')).toMatchObject({ check_repairs: repairBudget, merge_queue_seq: null, next_retry_at: null });
  });

  test.each(['check_repair'] as const)('a %s that strays out of scope has its build reviewed again before it merges', async (repair) => {
    const conn = testProject();
    const strayed = { outcome: 'succeeded' as const, scopeWarning: ['lib/other.ts'] };
    const { adapters, calls } = scriptedAdapters({ merge: [testsFailed], [repair]: [strayed] });
    stamping(conn, adapters, { basis: repair === 'check_repair' ? 'as_built' : 'rebased' });
    const runner = testRunner(conn, adapters);
    addSlice(conn, 's1');
    runner.start('s1', workflow('feature'));

    expect(await runner.run('s1')).toEqual({ status: 'done' });
    expect(calls).toEqual(['build', 'review', 'merge', repair, 'review', 'merge']);
  });

  test.each(['checking'])('a merge the watchdog reaps for its time limit while %s pauses as a check that did not run: never retried', async (phase) => {
    const conn = testProject();
    const clock = testClock();
    const { adapters, calls } = scriptedAdapters({ merge: ['hang'] });
    stamping(conn, adapters, { phase });
    const runner = testRunner(conn, adapters, clock);
    addSlice(conn, 's1');
    runner.start('s1', workflow('feature', {}, { merge: { max_retries: 3 } }));
    await runner.advance('s1');
    await runner.advance('s1');
    const settled = runner.run('s1');
    // The merge is dispatched after a few microtasks, with no timer to wait on.
    for (let turn = 0; turn < 50 && !calls.includes('merge'); turn += 1) await Promise.resolve();
    expect(calls).toContain('merge');

    clock.add(60 * 60_000);
    for (const reaped of sweepStaleDispatches(conn, clock.now())) runner.abort(reaped.id, reaped.reason);

    expect(await settled).toEqual({ status: 'held' });
    expect(calls).toEqual(['build', 'review', 'merge']);
    expect(sliceRow(conn, 's1')).toMatchObject({ step: 'merge', hold: { code: 'check_did_not_run' } });
    expect(runtimeRow(conn, 's1')).toMatchObject({ retry_count: 0 });
  });

  test.each(['approve_with_fixes'] as const)('%s passes straight to the merge: no repair, no second review, no failure counted', async (verdict) => {
    const conn = testProject();
    const clock = testClock();
    const { adapters, calls } = scriptedAdapters({ review: [verdict] });
    const runner = testRunner(conn, adapters, clock);
    addSlice(conn, 's1');
    runner.start('s1', workflow('feature'));

    expect(await drive(runner, clock, 's1')).toEqual({ status: 'done' });

    expect(calls).toEqual(['build', 'review', 'merge']);
    expect(runtimeRow(conn, 's1')).toMatchObject({ failure_count: 0, check_repairs: 0, review_repairs: 0 });
    // the small findings stay recorded on the review dispatch
    expect(conn.prepare("SELECT findings_json AS findings, required_repair AS r FROM step_dispatches WHERE step_name = 'review'").all())
      .toEqual([{ findings: '["One finding"]', r: 0 }]);
  });

  test('M74 slice 3a: review and check repairs interleave on separate budgets, and the passing worktree is never replanned away', async () => {
    const conn = testProject();
    const clock = testClock();
    const { adapters, calls } = scriptedAdapters({ merge: [testsFailed], review: ['changes_needed', 'changes_needed', 'approve_with_fixes'] });
    const runner = testRunner(conn, adapters, clock);
    addSlice(conn, 's1');
    runner.start('s1', workflow('feature'));

    expect(await drive(runner, clock, 's1')).toEqual({ status: 'done' });

    expect(calls).toEqual(['build', 'review', 'repair', 'review', 'repair', 'review', 'merge', 'check_repair', 'merge']);
    expect(conn.prepare("SELECT verdict, required_repair AS r FROM step_dispatches WHERE step_name = 'review' ORDER BY attempt").all())
      .toEqual([{ verdict: 'changes_needed', r: 1 }, { verdict: 'changes_needed', r: 1 }, { verdict: 'approve_with_fixes', r: 0 }]);
  });

  test.each([
    {
      name: 'pause_owner retries the step, never repairs, then holds',
      slug: 'research' as const, script: { investigate: fails(20) },
      expected: { investigate: 2, repair: 0, replan: 0 },
    },
  ])('$name', async ({ slug, script, expected }) => {
    const conn = testProject();
    const clock = testClock();
    const { adapters, calls } = scriptedAdapters(script);
    const runner = testRunner(conn, adapters, clock);
    addSlice(conn, 's1');
    runner.start('s1', workflow(slug));

    expect(await drive(runner, clock, 's1')).toEqual({ status: 'held' });

    for (const [step, times] of Object.entries(expected)) expect(calls.filter((c) => c === step), step).toHaveLength(times);
    expect(sliceRow(conn, 's1')).toMatchObject({ state: 'active', hold: { code: 'escalation_exhausted' } });
    expect(runtimeRow(conn, 's1')).toMatchObject({ next_retry_at: null });
  });

  test('a step whose spend reaches its budget cap pauses for the owner instead of dispatching again', async () => {
    const conn = testProject();
    const clock = testClock();
    const costly = { outcome: 'failed' as const, summary: 'Broke', usage: { inputTokens: 10, outputTokens: 10, costUsd: 1.5 } };
    const { adapters, calls } = scriptedAdapters({ build: [costly, costly] });
    const runner = testRunner(conn, adapters, clock);
    addSlice(conn, 's1');
    runner.start('s1', workflow('feature', {}, { build: { token_or_cost_cap: 1 } }));

    // Held at once, with no retry backoff to sit through first: the clock never moves.
    expect(await runner.run('s1')).toEqual({ status: 'held' });

    expect(calls).toEqual(['build']);
    expect(sliceRow(conn, 's1')).toMatchObject({
      hold: {
        code: 'escalation_exhausted', reason: 'The “Build” step failed once. Open the build to see why.', since: clock.now(),
        detail: { code: 'escalation_exhausted', stepName: 'build', lastError: 'Budget cap 1 reached: spent 1.5' },
      },
    });
  });
});

describe('invariants', () => {
  test('the failure policy keeps its rules over every combination of policy, step, verdict and spend', () => {
    const base = workflow('feature');
    const repairRetries = 2;
    type Case = { policy: string; type: string; verdict: string | null; retriesUsed: number; repairsUsed: number; replanUsed: boolean };
    /** When each action may be chosen: a retry only for a failed dispatch with retries left, a repair within its budget, one replan. */
    const allowed: Record<ReturnType<typeof onFailure>['kind'], (c: Case) => boolean> = {
      retry: (c) => c.verdict === null && c.type !== 'repair' && c.retriesUsed < 1,
      // a review that gave no verdict never repairs or replans: it says nothing of the work
      repair: (c) => c.policy !== 'pause_owner' && c.verdict !== 'needs_decision' && c.repairsUsed <= repairRetries && !(c.type === 'review' && c.verdict === null),
      // never from a review (its lane is the review's) and only while no check has passed, which these cases never have
      replan: (c) => c.policy === 'repair_then_replan' && !c.replanUsed && c.repairsUsed > repairRetries && c.type !== 'review',
      owner: () => true,
      // only a runner abort switches, only a merge conflict resolves and only a failed merge check repairs at the merge: none is in these cases
      switch: () => false,
      resolve_conflict: () => false,
      check_repair: () => false,
      post_rebase_repair: () => false,
    };
    for (const policy of FAILURE_POLICIES) {
      for (const type of STEP_TYPES) {
        for (const verdict of [null, ...REVIEW_VERDICTS.filter((v) => v !== 'approve' && v !== 'approve_with_fixes')]) {
          for (let used = 0; used < 16; used += 1) {
            const [retriesUsed, repairsUsed, replanUsed] = [used % 2, (used >> 1) % 4, used >= 8];
            const step: WorkflowStep = { ...base.steps[0]!, step_name: 'x', step_type: type, max_retries: 1 };
            const action = onFailure({
              workflow: { ...base, onFailure: policy }, step, verdict, retriesUsed, checkRepairs: repairsUsed, reviewRepairs: repairsUsed, repairLane: null, replanUsed,
              dispatchId: '00000000-0000-4000-8000-000000000000' as never, attempt: 1, error: 'e', findings: [],
            });
            const where = `${policy}/${type}/${String(verdict)}/${used}`;
            if (verdict === 'needs_decision') expect(action, where).toMatchObject({ kind: 'owner', hold: { code: 'needs_decision' } });
            if (action.kind === 'owner') {
              const code = verdict === 'needs_decision' ? 'needs_decision' : type === 'merge' ? 'merge_failed' : 'escalation_exhausted';
              expect(action.hold, where).toMatchObject({ code, reason: expect.stringMatching(/\S/), detail: { code } });
            }
            expect(allowed[action.kind]({ policy, type, verdict, retriesUsed, repairsUsed, replanUsed }), where).toBe(true);
          }
        }
      }
    }
  });

  test('a hold is written once in the unified columns, read back by the runtime, and keeps the slice out of the resume list', () => {
    const conn = testProject();
    const store = new RuntimeStore(conn);
    addSlice(conn, 's1');
    testRunner(conn, scriptedAdapters().adapters).start('s1', workflow('feature'));
    const hold = holdOf({ code: 'merge_failed', files: ['a.ts'], lastError: 'conflict' });
    conn.transaction(() => writeMove(conn, { sliceId: 's1', event: 'hold', at: 7, hold }));
    const columns = 'SELECT hold_code AS code, hold_message AS message, hold_since AS since, hold_detail_json AS detail FROM slices WHERE id = ?';
    expect(conn.prepare(columns).get('s1')).toEqual({ code: 'merge_failed', message: hold.reason, since: 7, detail: JSON.stringify(hold.detail) });
    expect(store.load('s1')?.hold).toEqual({ code: 'merge_failed', reason: hold.reason, since: 7 });
    expect(store.activeSlices()).toEqual([]);

    conn.transaction(() => writeMove(conn, { sliceId: 's1', event: 'carry_on', at: 8, hold: null }));
    expect(conn.prepare(columns).get('s1')).toEqual({ code: null, message: null, since: null, detail: null });
    expect(store.load('s1')?.hold).toBeNull();
    expect(store.activeSlices()).toEqual(['s1']);
  });


test('a lifecycle move commits only along the allowlist; a refused one leaves the slice and its events untouched', () => {
    const conn = testProject();
    for (const from of LIFECYCLE_STATES) {
      for (const to of LIFECYCLE_STATES.filter((state) => state !== from)) {
        const id = `${from}-${to}`;
        addSlice(conn, id, from);
        const move = (): unknown => conn.transaction(() => writeMove(conn, { sliceId: id, event: 'transition', to, at: 2 }));
        if (canTransition(from, to)) expect(move()).toBe(to);
        else expect(move).toThrow(/not allowed/);
        const events = conn.prepare('SELECT count(*) AS n FROM pipeline_events WHERE slice_id = ?').get(id);
        expect(sliceRow(conn, id).state, id).toBe(canTransition(from, to) ? to : from);
        expect(events, id).toEqual({ n: canTransition(from, to) ? 1 : 0 });
      }
    }
  });
});

describe('policy', () => {
const feature = workflow('feature');
const stepOf = (name: string): WorkflowStep => feature.steps.find((step) => step.step_name === name)!;

/** A failure of `step` with nothing spent on recovering yet, `patch` applied. */
const failure = (step: string, patch: Partial<Failure> = {}): Failure => ({
  workflow: feature, step: stepOf(step), dispatchId: 'd1' as DispatchId, attempt: 1, verdict: null, error: 'It failed',
  findings: [], retriesUsed: 0, checkRepairs: 0, reviewRepairs: 0, repairLane: null, replanUsed: false, ...patch,
});

test('a merge check that did not run or ran out of time holds as check_did_not_run at once: no retry, no repair', () => {
  for (const failureKind of ['did_not_run', 'timed_out'] as const) {
    expect(onFailure(failure('merge', { failureKind }))).toMatchObject({ kind: 'owner', hold: { code: 'check_did_not_run' } });
  }
});

test('a repair that changed nothing holds at once: at the merge for a merge repair, at the repair otherwise', () => {
  const idle = { failureKind: 'empty_build' as const };
  for (const name of [CHECK_REPAIR, POST_REBASE_REPAIR]) {
    const merge = onFailure({ ...failure('repair', idle), step: stepNamed(feature, name, null)! });
    expect(merge).toMatchObject({ kind: 'owner', hold: { code: 'merge_failed', reason: 'The repair found nothing to change. Retry to check the merge again.' } });
  }
  expect(onFailure(failure('repair', { ...idle, repairLane: 'check', checkRepairs: 1 }))).toMatchObject({ kind: 'owner', hold: { code: 'escalation_exhausted' } });
  const reviewLane = onFailure(failure('repair', { ...idle, repairLane: 'review', reviewRepairs: 1 }));
  expect(reviewLane).toMatchObject({ kind: 'owner', hold: { code: 'escalation_exhausted' } });
});

test.for(['repairs', 'repeat'] as const)('repeat-hold-routing-proof: the %s limit keeps only the latest blocking review findings', async (limit, { onTestFinished }) => {
  const conn = testProject();
  onTestFinished(() => conn.db.close());
  addSlice(conn, 's1');
  const verdict = verdictTool(conn, () => 1);
  const store = new RuntimeStore(conn);
  const { adapters, calls } = scriptedAdapters();
  const runner = testRunner(conn, { ...adapters, review: {
    async run({ dispatchId, attempt }) {
      verdict({
        verdict: 'changes_needed', summary: 'Saving failed',
        findings: [
          { severity: 'must', defectClass: 'lost-write', text: `Write lost on attempt ${attempt}` },
          { severity: 'small', text: 'Rename variable' },
        ],
      }, { role: 'worker', sessionId: 'reviewer', dispatchId });
      return { ...reviewResult(store, dispatchId), usage: { inputTokens: 1, outputTokens: 0, costUsd: 1 } };
    },
  } });
  runner.start('s1', workflow('feature', {}, {
    review: { token_or_cost_cap: 10 },
    repair: { max_retries: limit === 'repairs' ? 0 : 3 },
  }));
  expect(await runner.run('s1')).toEqual({ status: 'held' });
  const attempts = limit === 'repeat' ? 3 : 2;
  expect(calls).toEqual(limit === 'repeat' ? ['build', 'repair', 'repair'] : ['build', 'repair']);
  const detail = sliceRow(conn, 's1').hold?.detail;
  expect(detail).toMatchObject({
    code: 'escalation_exhausted', stepName: 'review', attempts, findings: [`[must] Write lost on attempt ${attempts}`],
  });
  if (limit === 'repeat') expect(detail).toMatchObject({ lastError: 'Saving failed', repeatedClass: { lane: 'review', key: 'class:lost-write' } });
  else expect(detail).not.toHaveProperty('repeatedClass');
  expect(detail).not.toHaveProperty('budgetCapReached');
});

test('every hold tells its step by display name and its tools by product name, never a slug, key or id', () => {
  const details: HoldDetail[] = [
    { code: 'no_model', workflowSlug: 'feature', stepName: 'plan-review', stepType: 'agent', missingSlots: [] },
    { code: 'no_model', workflowSlug: 'feature', stepName: 'plan-review', stepType: 'agent', missingSlots: [{ runner: 'codex', model: 'gpt-5', reason: 'over_quota' }] },
    { code: 'no_reviewer', workflowSlug: 'feature', stepName: 'plan-review', builderFamily: 'agy', configuredCount: 1 },
    { code: 'quota', runners: ['agy', 'codex'], earliestResetAt: 10 },
    { code: 'needs_decision', dispatchId: '22222222-3333-4444-8555-666666666666' as DispatchId, summary: '', findings: [] },
    { code: 'escalation_exhausted', stepName: 'plan-review', attempts: 3, lastError: 'tests_failed' },
    { code: 'baseline_failing', commitId: 'abc1234def', summary: '' },
    { code: 'check_did_not_run', stepName: 'plan-review', lastError: 'command not found' },
    { code: 'merge_failed', files: ['a.ts'], lastError: 'CONFLICT (content): a.ts' },
  ];
  for (const detail of details) {
    const { reason } = holdOf(detail);
    expect(reason, detail.code).not.toMatch(/plan-review|_|\bagy\b|abc1234|[0-9a-f]{8}-|CONFLICT|a\.ts/u);
  }
  expect(holdOf(details[2] as HoldDetail).reason).toContain('Edit the workflow to choose a different AI tool for “Plan review”');
  expect(holdOf(details[5] as HoldDetail).reason).toBe('The “Plan review” step failed 3 times in a row. Open the build to see why.');
  expect(holdOf(details[3] as HoldDetail).reason).toContain('Gemini, Codex');
  expect(holdOf(details[8] as HoldDetail).reason).toBe('Its changes clash with newer work on the main branch, and Relay couldn’t combine them automatically. Open the build to see the files, then try again.');
  const empty = onFailure(failure('merge', { failureKind: 'empty_build', error: 'Nothing committed to merge: rebuild needed (run 0a1b2c3d-… has no build worktree to repair)' }));
  expect(empty).toMatchObject({ kind: 'owner', hold: { reason: 'The build didn’t change anything, so there’s nothing to merge. Retry to build it again.', detail: { lastError: expect.stringContaining('0a1b2c3d') } } });
});
});

describe('review-scope', () => {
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

});

describe('defect-rounds', () => {
const blocked = (dispatchId: string, ...keys: string[]) => ({
  dispatchId, blockingKeys: new Set(keys), outcome: 'blocked' as const, stepName: 'review', lastError: 'Changes needed',
});

test('three primary reviews pause on a shared blocker even when other findings change', () => {
  const first = blocked('1', 'A', 'B');
  const second = blocked('2', 'B', 'C');
  expect(settleDefectRound('review', [], first)).toEqual({ settledIds: ['1'], hold: null });
  expect(settleDefectRound('review', [first], second)).toEqual({ settledIds: ['1', '2'], hold: null });
  expect(settleDefectRound('review', [first, second], second)).toEqual({ settledIds: ['1', '2'], hold: null });
  expect(settleDefectRound('review', [first, second], blocked('3', 'C', 'A', 'B'))).toEqual({
    settledIds: ['2', '3'],
    hold: {
      code: 'escalation_exhausted', reason: expect.stringMatching(/three reviews in a row.*root cause/u),
      detail: {
        code: 'escalation_exhausted', stepName: 'review', attempts: 3, lastError: 'Changes needed',
        repeatedClass: { lane: 'review', key: 'B' },
      },
    },
  });
});

test('A,B,A and pairwise overlaps continue, and a pass clears the lane', () => {
  const first = blocked('1', 'A');
  const second = blocked('2', 'B');
  expect(settleDefectRound('review', [first, second], blocked('3', 'A'))).toEqual({ settledIds: ['2', '3'], hold: null });
  expect(settleDefectRound('review', [blocked('1', 'A', 'B'), blocked('2', 'B', 'C')], blocked('3', 'C', 'A')).hold).toBeNull();
  expect(settleDefectRound('review', [first, blocked('2', 'A')], { outcome: 'passed' })).toEqual({ settledIds: [], hold: null });
});

});

describe('dual-review', () => {

test('a review round keeps prior approvals still configured and runs only the rest; with every slot approved all review afresh', () => {
  const [a, b, c] = [{ runner: 'claude', model: 'a' }, { runner: 'codex', model: 'b' }, { runner: 'claude', model: 'c' }] as const;
  expect(reviewRound([], [a, b, c], 2)).toEqual({ kept: [], lanes: 2 });
  expect(reviewRound([a], [a, b, c], 2)).toEqual({ kept: [a], lanes: 1 });
  expect(reviewRound([c], [a, b], 2)).toEqual({ kept: [], lanes: 2 });
  expect(reviewRound([a, b], [a, b, c], 2)).toEqual({ kept: [], lanes: 2 });
  expect(reviewRound([a], [a], 2)).toEqual({ kept: [], lanes: 1 });
  expect(reviewRound([], [a, b, c], 3)).toEqual({ kept: [], lanes: 3 });
  expect(reviewRound([a, b], [a, b, c], 3)).toEqual({ kept: [a, b], lanes: 1 });
  expect(reviewRound([a, b, c], [a, b, c], 3)).toEqual({ kept: [], lanes: 3 });
});

test('runner-third-repeat-stop: a peer blocker counts once per merged review across restarts', async () => {
  const conn = testProject();
  const models = ['first', 'second', 'third'].map(model => ({ runner: 'claude' as const, model }));
  const { adapters, calls } = scriptedAdapters();
  const record = conn.prepare("UPDATE step_dispatches SET config_json = json_set(config_json, '$.defectKeys', json(?)) WHERE id = ?");
  const runner = () => testRunner(conn, { ...adapters, review: {
    async run(context) {
      const route = models[context.reserved?.length ?? 0]!;
      context.routed(route);
      const key = route.model === 'second' ? 'class:stale-read' : 'class:other-' + context.attempt;
      record.run(JSON.stringify([key]), context.dispatchId);
      return { outcome: 'succeeded', route, verdict: 'changes_needed' };
    },
  } });
  addSlice(conn, 's1');
  runner().start('s1', workflow('feature', {}, { review: { models, parallelModels: 3 }, repair: { max_retries: 4 } }));
  await runner().advance('s1');
  await runner().advance('s1');
  const first = runtimeRow(conn, 's1');
  expect(JSON.parse(String(first.settled_review_json))).toHaveLength(1);
  expect(loadReviewHistory(conn, String(first.run_id), models[0]!).previous?.defectKeys).toEqual(['class:other-1']);
  expect(await runner().run('s1')).toEqual({ status: 'held' });
  expect(calls).toEqual(['build', 'repair', 'repair']);
  // Side-by-side lanes share their round's number; only a genuine re-review reads as a second attempt.
  const events = conn.prepare(`SELECT json_extract(data_json, '$.attempt') AS attempt, json_extract(data_json, '$.lane') AS lane FROM pipeline_events
    WHERE kind = 'dispatch' AND json_extract(data_json, '$.step') = 'review' ORDER BY id`).all();
  expect(events).toEqual([1, 2, 3].flatMap((attempt) => [1, 2, 3].map((lane) => ({ attempt, lane }))));
  expect(sliceRow(conn, 's1')).toMatchObject({
    state: 'active', step: 'review',
    hold: { code: 'escalation_exhausted', detail: { repeatedClass: { lane: 'review', key: 'class:stale-read' } } },
  });
  expect(conn.prepare("SELECT count(*) AS n FROM pipeline_events WHERE kind = 'hold'").get()).toEqual({ n: 1 });
});
});

describe('playbook-steps', () => {
const attempt = (stepName: string, outcome: string | null, lane: number | null = null, round: string | null = lane === null ? null : 'r1') =>
  ({ stepName, outcome, endedAt: outcome === null ? null : 5, round, lane, sessionId: `s-${lane ?? 0}`, summary: `lane ${lane}` });
const open = { state: 'awaiting_gate', endedAt: null };
const ended = { state: 'completed', endedAt: 9 };

test('a round with a failed last lane and a succeeded peer reads succeeded, and its gate is the next step', () => {
  const attempts = [attempt('design', 'succeeded', 0), attempt('design', 'failed', 1), attempt('design', 'failed', 2)];
  expect(roundOf(attempts, 'design')).toHaveLength(3);
  expect(stepStatusOf(roundOf(attempts, 'design'), ended, false)).toBe('succeeded');
  expect(parkedStepName(open, ['design', 'approve'], attempts)).toBe('approve');
  expect(shownAttemptOf(roundOf(attempts, 'design'))?.sessionId).toBe('s-0');
});

});
