import {
  BUILT_IN_WORKFLOW_SLUGS, canTransition, FAILURE_POLICIES, LIFECYCLE_STATES, REVIEW_VERDICTS, STEP_TYPES, type Workflow, type WorkflowStep,
} from '@relay-v3/contract';
import { BlobStore, writeSetup, type SqlConnection } from '@relay-v3/storage';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, onTestFinished, test } from 'vitest';
import { mockRunner } from '../acp/fixture';
import { commit, sh, tempRepo, testWorktrees } from '../git/fixture';
import { MergeQueue } from '../git/merge-queue';
import type { Worktrees } from '../git/worktrees';
import { subscription } from '../routing/fixture';
import { ToolServer } from '../tools/server';
import { verdictTool } from '../tools/verdict';
import { checksSignOffHold, unruledChecks } from './acceptance-gate';
import { liveAdapters, stepTask } from './adapters';
import { addSlice, drive, runtimeRow, scriptedAdapters, sliceRow, testClock, testProject, testRunner, workflow } from './fixture';
import { holdOf, writeMove } from './fsm';
import { pairedWorkflow, pairedWorkOf } from './paired';
import { onFailure } from './policy';
import { loadReviewHistory } from './review-scope';
import { currentDecision, StaleHold, type StepAdapter, type StepContext } from './runner';
import { reconcileAfterRestart, RuntimeStore } from './runtime';
import { sweepStaleDispatches } from './watchdog';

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

test.each(['retry', 'accept'])('remote-loss-fallback-policy: one lost worker link runs the step again here, a second holds until the owner\'s %s, and an owner stop never reruns', async (answer) => {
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
  if (answer === 'accept') runner.accept('s1');
  else {
    conn.transaction(() => writeMove(conn, { sliceId: 's1', event: 'retry', runId, at: clock.now(), hold: null }));
    await runner.advance('s1');
  }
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
  test.each(BUILT_IN_WORKFLOW_SLUGS.filter((slug) => workflow(slug).kind === 'delivery'))('%s runs its enabled happy-path steps in order and completes', async (slug) => {
    const conn = testProject();
    const clock = testClock();
    const { adapters, calls } = scriptedAdapters();
    const runner = testRunner(conn, adapters, clock);
    const flow = workflow(slug);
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

  test('a stopped slice cannot be answered at its gate', async () => {
    const conn = testProject();
    const runner = testRunner(conn, scriptedAdapters().adapters);
    addSlice(conn, 's1');
    runner.start('s1', workflow('feature', {}, { human_gate: { enabled: true } }));
    await runner.run('s1');
    conn.transaction(() => writeMove(conn, { sliceId: 's1', event: 'stop', at: 1, hold: { code: 'stopped', reason: 'Stopped by the owner' } }));

    expect(() => runner.resolveGate('s1', true)).toThrow('This slice changed.');
    expect(sliceRow(conn, 's1')).toMatchObject({ step: 'human_gate', hold: { code: 'stopped' } });
  });

  test('holds at the merge, not before it, while acceptance checks remain unruled, listing the unruled checks', async () => {
    const conn = testProject();
    const clock = testClock();
    const scripted = scriptedAdapters();
    const { calls } = scripted;
    const runner = testRunner(conn, { ...scripted.adapters, merge: signingMerge(conn, scripted.adapters.merge) }, clock);
    addSlice(conn, 's1');
    conn.prepare(`INSERT INTO acceptance_checks (slice_id, check_key, position, text, proof, met) VALUES
      ('s1', 'tests-ok', 1, 'Tests pass', 'tests', 1),
      ('s1', 'manual-ok', 3, 'Owner verified', 'manual', 0),
      ('s1', 'docs-ok', 2, 'Docs updated; links work', 'review', 0)`).run();
    conn.prepare("UPDATE acceptance_checks SET ruled_by = 'review', ruled_at = 7, ruled_reason = 'Broken; see guide' WHERE check_key = 'docs-ok'").run();
    conn.prepare("UPDATE project_settings SET delivery_mode = 'pull_request', target_branch = 'develop'").run();
    runner.start('s1', workflow('feature'));

    conn.prepare("UPDATE pipeline_runtime SET settled_check_json = '[\"earlier\"]' WHERE slice_id = 's1'").run();
    expect(await drive(runner, clock, 's1')).toEqual({ status: 'held' });
    expect(calls).toEqual(['build', 'review']);
    expect(runtimeRow(conn, 's1').settled_check_json).toBe('[]');
    expect(sliceRow(conn, 's1')).toMatchObject({
      state: 'active',
      step: 'merge',
      hold: {
        code: 'owner_requested',
        reason: 'Confirm these checks before merging: Docs updated; links work; Owner verified',
      },
    });

    conn.prepare("UPDATE project_settings SET delivery_mode = 'direct', target_branch = 'main'").run();
    expect(new RuntimeStore(conn).load('s1')?.holdDetail).toEqual({
      code: 'owner_requested', kind: 'checks_sign_off', destination: { mode: 'pull_request', branch: 'develop', autoMerge: false },
      checks: [
        { checkId: 'docs-ok', text: 'Docs updated; links work', proof: 'review', status: 'failed', reason: 'Broken; see guide', ruledBy: 'review', ruledAt: 7 },
        { checkId: 'manual-ok', text: 'Owner verified', proof: 'manual', status: 'unruled', reason: null, ruledBy: null, ruledAt: null },
      ],
    });

    const previous = signOffToken(conn);
    expect(() => runner.accept('s1', previous)).toThrow(expect.objectContaining({
      current: expect.objectContaining({ holdDetail: expect.objectContaining({ destination: { mode: 'direct', branch: 'main' } }) }),
    }));
    expect(() => runner.accept('s1', previous)).toThrow(StaleHold);
    expect(conn.prepare("SELECT ruled_reason FROM acceptance_checks WHERE check_key = 'docs-ok'").get()).toEqual({ ruled_reason: 'Broken; see guide' });

    expect(runner.accept('s1', signOffToken(conn))).toBe('active');
    expect(await drive(runner, clock, 's1')).toEqual({ status: 'done' });
    expect(sliceRow(conn, 's1')).toMatchObject({ state: 'completed', step: null, hold: null });
    expect(calls).toEqual(['build', 'review', 'merge']);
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

  test.each([false, true])('a workflow with no merge requires sign-off before completion (skip failed review: %s)', async (skipReview) => {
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

  test('approving a gate leaves the manual checks to the merge, which holds for their sign-off', async () => {
    const conn = testProject();
    const clock = testClock();
    const scripted = scriptedAdapters();
    const runner = testRunner(conn, { ...scripted.adapters, merge: signingMerge(conn, scripted.adapters.merge) }, clock);
    addSlice(conn, 's1');
    addManualCheck(conn);
    conn.prepare(`INSERT INTO external_links (id, provider, scope_id, kind, remote_id, external_key, url, title_cache, slice_id, pr_number, pr_branch, updated_at)
      VALUES ('l1', 'github', 'o/r', 'pr_fix', '7', 'o/r#7', 'u7', 'PR 7', 's1', 7, 'fix/guide', 1)`).run();
    runner.start('s1', workflow('feature', {}, { human_gate: { enabled: true } }));
    expect(await drive(runner, clock, 's1')).toEqual({ status: 'held' });
    expect(sliceRow(conn, 's1')).toMatchObject({ step: 'human_gate', hold: { code: 'waiting_owner' } });

    runner.resolveGate('s1', true);

    expect(await drive(runner, clock, 's1')).toEqual({ status: 'held' });
    expect(sliceRow(conn, 's1')).toMatchObject({ step: 'merge', hold: { code: 'owner_requested', detail: {
      destination: { mode: 'pr_fix', number: 7, branch: 'fix/guide' },
    } } });
    expect(checks(conn)).toEqual([{ met: 0, by: null, at: null, reason: null }]);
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

describe('live model steps', () => {
  test('a thinking workflow runs in its isolated worktree when usesWorktree is set, and in the project repo otherwise', async () => {
    const conn = testProject();
    const clock = testClock();
    const cwds: string[] = [];
    const agent = (name: string, role: string) => ({ name, role, instructions: '', tools: [] as never[], custom: false });
    const flow = workflow('research', { usesWorktree: true });
    const worktrees = { project: { repoDir: '/repo' }, buildFor: () => ({ path: '/wt' }), setUpIfPending: async () => undefined, toolsEnv: async () => ({}) } as unknown as Worktrees;
    const live = liveSteps(conn, clock, worktrees, flow, { agents: [agent('Researcher', 'researcher'), agent('Coder', 'coder')], onPrompt: (cwd) => cwds.push(cwd) });
    const runner = testRunner(conn, live.steps, clock);
    addSlice(conn, 's1');
    runner.start('s1', flow);

    expect(await drive(runner, clock, 's1')).toEqual({ status: 'done' });
    expect(cwds).toEqual(['/wt']);

    // the same thinking run with no isolated worktree runs in the project repository itself
    cwds.length = 0;
    const inPlace = workflow('research', { usesWorktree: false });
    const looking = liveSteps(conn, clock, worktrees, inPlace, { agents: [agent('Researcher', 'researcher'), agent('Coder', 'coder')], onPrompt: (cwd) => cwds.push(cwd) });
    const lookingRunner = testRunner(conn, looking.steps, clock);
    addSlice(conn, 's2');
    lookingRunner.start('s2', inPlace);

    expect(await drive(lookingRunner, clock, 's2')).toEqual({ status: 'done' });
    expect(cwds).toEqual(['/repo']);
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
    { name: 'selective-checks-and-skip: a Checks step naming no project check skips cleanly', names: ['e2e'], built: 'ok',
      steps: ['build', 'checks', 'review', 'merge'], ran: ['unit'] },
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
    { names: undefined, ran: 2 },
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

  test('a repair that touches five unrelated source files warns instead of reverting and spotlights them to the next review', async () => {
    const { conn, root, repo, worktrees, cleanup } = deliveryProject();
    try {
      const clock = testClock();
      const flow = workflow('feature', {}, { review: { models: [REVIEWER_SLOT] } });
      const repairPrompts: string[] = [];
      const reviewPrompts: string[] = [];
      const unrelated = Array.from({ length: 5 }, (_, i) => `unrelated-${i}.ts`);
      const onPrompt = (cwd: string, prompt: string): void => {
        if (prompt.includes('Do step \\"build\\"')) writeFileSync(join(cwd, 'built.txt'), 'built\n');
        if (prompt.includes('Review the change')) {
          reviewPrompts.push(prompt);
          const verdict = reviewPrompts.length === 1
            ? "verdict = 'changes_needed', findings_json = '[\"Fix built.txt\"]'"
            : "verdict = 'approve'";
          conn.prepare(`UPDATE step_dispatches SET ${verdict} WHERE step_type = 'review' AND ended_at IS NULL`).run();
        }
        if (!prompt.includes('Repair this slice')) return;
        repairPrompts.push(prompt);
        for (const file of unrelated) writeFileSync(join(cwd, file), 'export {};\n');
        writeFileSync(join(cwd, 'built.txt'), 'fixed\n');
      };
      const runner = testRunner(conn, liveSteps(conn, clock, worktrees, flow, { blobs: new BlobStore(join(root, 'blobs')), onPrompt }).steps, clock);
      runner.start('s1', flow);

      expect(await drive(runner, clock, 's1')).toEqual({ status: 'done' });

      expect(repairPrompts).toHaveLength(1);
      expect(repairPrompts[0]).toContain('build changed these files');
      expect(repairPrompts[0]).toContain('- built.txt');
      expect(conn.prepare("SELECT outcome, failure_kind AS kind FROM step_dispatches WHERE step_name = 'repair' ORDER BY rowid").all())
        .toEqual([{ outcome: 'succeeded', kind: null }]);
      const warnings = conn.prepare("SELECT data_json AS data FROM pipeline_events WHERE kind = 'repair_scope_warning'").all() as { data: string }[];
      expect(warnings.map(({ data }) => JSON.parse(data) as unknown)).toEqual([{ step: 'repair', files: unrelated }]);
      expect(reviewPrompts).toHaveLength(2);
      expect(reviewPrompts[1]).toContain('Out-of-scope files a repair touched (audit these carefully for test-weakening or scope drift):');
      for (const file of unrelated) expect(reviewPrompts[1]).toContain(`- ${file}`);
      const landed = sh(repo, 'ls-tree', '-r', '--name-only', 'main').split('\n');
      expect(landed).toEqual(expect.arrayContaining(['built.txt', ...unrelated]));
      expect(worktrees.buildFor(String(runtimeRow(conn, 's1').run_id))).toBeUndefined();
    } finally {
      cleanup();
    }
  });

  test('a review-less workflow still reverts unimplicated test edits as scope_violation during repair', async () => {
    const { conn, root, repo, worktrees, cleanup } = deliveryProject();
    try {
      conn.prepare('INSERT OR REPLACE INTO project_checks (position, command) VALUES (0, ?)').run("grep -q '^ok$' built.txt");
      const clock = testClock();
      const flow = workflow('feature', {}, { review: { enabled: false } });
      let repairs = 0;
      const onPrompt = (cwd: string, prompt: string): void => {
        if (prompt.includes('Do step \\"build\\"')) writeFileSync(join(cwd, 'built.txt'), 'broken\n');
        if (!prompt.includes('Repair this slice')) return;
        repairs += 1;
        if (repairs === 1) writeFileSync(join(cwd, 'other.test.ts'), 'it.skip("poison", () => {});\n');
        else writeFileSync(join(cwd, 'built.txt'), 'ok\n');
      };
      const runner = testRunner(conn, liveSteps(conn, clock, worktrees, flow, { blobs: new BlobStore(join(root, 'blobs')), onPrompt }).steps, clock);
      runner.start('s1', flow);

      expect(await drive(runner, clock, 's1')).toEqual({ status: 'done' });
      expect(conn.prepare("SELECT outcome, failure_kind AS kind FROM step_dispatches WHERE step_name = 'check_repair' ORDER BY rowid").all())
        .toEqual([{ outcome: 'failed', kind: 'scope_violation' }, { outcome: 'succeeded', kind: null }]);
      const landed = sh(repo, 'ls-tree', '-r', '--name-only', 'main').split('\n');
      expect(landed).toContain('built.txt');
      expect(landed).not.toContain('other.test.ts');
      expect(conn.prepare("SELECT 1 FROM pipeline_events WHERE kind = 'repair_scope_warning'").all()).toEqual([]);
    } finally {
      cleanup();
    }
  });

  test('an unreviewed workflow reverts unrelated source edits as scope_violation with no repair_scope_warning event', async () => {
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

  test('two blocking reviewers merge into one repair carrying every must finding, though the first lane holds the ruling', async () => {
    const conn = testProject();
    const { adapters, contexts } = reviewers({
      'gpt-5': [{ verdict: 'changes_needed', findings: ['[must] a.ts:1 crash', '[small] a.ts:2 nit'] }],
      'gemini-3-pro': [{ verdict: 'changes_needed', findings: ['[must] b.ts:3 leak', '[must] a.ts:1 crash'] }],
    });
    const runner = testRunner(conn, adapters);
    addSlice(conn, 's1');
    runner.start('s1', dual());
    for (let step = 0; step < 3; step++) await runner.advance('s1');

    // Both lanes end in one instant; the first (lower rowid) carries the merged ruling, and that is what the repair is handed.
    const repair = contexts.find((context) => context.step.step_type === 'repair');
    expect(repair).toBeDefined();
    const task = stepTask({ conn, blobs: new BlobStore('/nonexistent/relay-blobs') }, repair as StepContext, true);
    expect(task).toContain("Apply each of the reviewer's findings:\n- [must] a.ts:1 crash\n- [must] b.ts:3 leak\n");
    expect(task).not.toContain('[small] a.ts:2 nit');
    expect(conn.prepare("SELECT count(*) AS n FROM step_dispatches WHERE step_name = 'repair'").get()).toEqual({ n: 1 });
    // With repairs run out nothing is marked `required_repair`: an owner retry's repair still gets the merged ruling, not the later lane's own.
    conn.prepare('UPDATE step_dispatches SET required_repair = 0').run();
    expect(stepTask({ conn, blobs: new BlobStore('/nonexistent/relay-blobs') }, repair as StepContext, true))
      .toContain("Apply each of the reviewer's findings:\n- [must] a.ts:1 crash\n- [must] b.ts:3 leak\n");
    // Each reviewer's round 2 verifies only its own round 1 findings.
    const runId = String(runtimeRow(conn, 's1').run_id);
    expect(loadReviewHistory(conn, runId, A).previous).toMatchObject({ summary: 'gpt-5: changes_needed', findings: ['[must] a.ts:1 crash', '[small] a.ts:2 nit'] });
    expect(loadReviewHistory(conn, runId, B).previous).toMatchObject({ summary: 'gemini-3-pro: changes_needed', findings: ['[must] b.ts:3 leak', '[must] a.ts:1 crash'] });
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

  test('interrupting a dual review marks every lane interrupted so resume starts cleanly as round 1', async () => {
    const conn = testProject();
    const { adapters } = scriptedAdapters();
    let lane1Id = '';
    let started = 0;
    const review: StepAdapter = {
      async run(context) {
        const lane = started++;
        const route = lane === 0 ? A : B;
        context.routed(route);
        if (lane === 0) return { outcome: 'succeeded', route, verdict: 'changes_needed', summary: 'Fix A', findings: ['[must] a.ts:1 bug'] };
        lane1Id = context.dispatchId;
        return new Promise(() => undefined);
      },
    };
    const runner = testRunner(conn, { ...adapters, review });
    addSlice(conn, 's1');
    runner.start('s1', dual());
    await runner.advance('s1');
    const reviewing = runner.advance('s1');
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(conn.prepare("SELECT count(*) AS n FROM step_dispatches WHERE step_name = 'review' AND ended_at IS NOT NULL").get()).toEqual({ n: 1 });
    runner.interrupt(lane1Id, 'Stopped by owner');
    expect(await reviewing).toEqual({ status: 'waiting', until: null });

    const runId = String(runtimeRow(conn, 's1').run_id);
    expect(conn.prepare("SELECT outcome FROM step_dispatches WHERE step_name = 'review' ORDER BY rowid").all())
      .toEqual([{ outcome: 'interrupted' }, { outcome: 'interrupted' }]);
    expect(new RuntimeStore(conn).standingApprovers(runId, 'review')).toEqual([]);
    expect(loadReviewHistory(conn, runId, A)).toEqual({ round: 1, previous: null, scopeWarnedFiles: [] });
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

  test('standingApprovers distinguishes effort on identical runner/model slots', async () => {
    const conn = testProject();
    const high = { runner: 'claude', model: 'opus', effort: 'high' } as const;
    const low = { runner: 'claude', model: 'opus', effort: 'low' } as const;
    const seen: (string | undefined)[] = [];
    const { adapters, calls } = scriptedAdapters();
    const review: StepAdapter = {
      async run(context) {
        const taken = [...context.failedRoutes, ...(context.reserved ?? [])];
        const route = context.step.models.find((slot) => !taken.some((other) => other.runner === slot.runner && other.model === slot.model && other.effort === slot.effort));
        if (!route) return { outcome: 'failed', summary: 'No slot' };
        context.routed(route);
        calls.push('review');
        seen.push(route.effort);
        await Promise.resolve();
        if (route.effort === 'low' && seen.filter((e) => e === 'low').length === 1) {
          return { outcome: 'succeeded', route, verdict: 'changes_needed', summary: 'fix', findings: ['[must] x.ts:1 bug'] };
        }
        return { outcome: 'succeeded', route, verdict: 'approve', summary: 'ok', findings: [] };
      },
    };
    const runner = testRunner(conn, { ...adapters, review });
    addSlice(conn, 's1');
    runner.start('s1', workflow('feature', {}, { review: { models: [high, low], parallelModels: 2 } }));

    expect(await runner.run('s1')).toEqual({ status: 'done' });
    expect(seen).toEqual(['high', 'low', 'low']);
    expect(calls).toEqual(['build', 'review', 'review', 'repair', 'review', 'merge']);
  });

  test('clamps parallel lanes to configured models and stops fallback retries when no unused slot remains', async () => {
    // 1 configured model with parallelModels: 2 opens only 1 lane (no dead second dispatch).
    const conn1 = testProject();
    const single = reviewers({ 'gpt-5': [{ verdict: 'approve' }] });
    const runner1 = testRunner(conn1, single.adapters);
    addSlice(conn1, 's1');
    runner1.start('s1', workflow('feature', {}, { review: { models: [A], parallelModels: 2 } }));
    expect(await runner1.run('s1')).toEqual({ status: 'done' });
    expect(conn1.prepare("SELECT outcome, model_id AS model FROM step_dispatches WHERE step_name = 'review'").all())
      .toEqual([{ outcome: 'succeeded', model: 'gpt-5' }]);

    // Round 2: B is a standing approver; dissenter A crashes on the only remaining slot -> no extra dead dispatch and immediate review_switch (0 ms backoff).
    const conn2 = testProject();
    const clock = testClock();
    const twoSlots = reviewers({
      'gpt-5': [{ verdict: 'changes_needed', findings: ['[must] a.ts:1 bug'] }, 'crash'],
      'gemini-3-pro': [{ verdict: 'approve' }],
    });
    const runner2 = testRunner(conn2, twoSlots.adapters, clock);
    addSlice(conn2, 's1');
    runner2.start('s1', workflow('feature', {}, { review: { models: [A, B], parallelModels: 2 } }));
    for (let i = 0; i < 4; i++) await runner2.advance('s1'); // build, dual review R1, repair, dual review R2 (A crashes)

    expect(conn2.prepare("SELECT outcome, model_id AS model, failure_kind AS kind FROM step_dispatches WHERE step_name = 'review' ORDER BY rowid").all()).toEqual([
      { outcome: 'succeeded', model: 'gpt-5', kind: null },
      { outcome: 'succeeded', model: 'gemini-3-pro', kind: null },
      { outcome: 'failed', model: 'gpt-5', kind: 'runner_error' },
    ]);
    // Lanes carry round, slot and first-try in config_json; single-model steps stay untagged. R1 lanes 0/1 share a round; R2's lane 0 is a new round.
    const tags = conn2.prepare("SELECT step_name AS step, json_extract(config_json, '$.round') AS round, json_extract(config_json, '$.lane') AS lane, json_extract(config_json, '$.firstTry') AS first FROM step_dispatches ORDER BY rowid").all() as { step: string; round: string | null; lane: number | null; first: number | null }[];
    expect(tags.filter((t) => t.step !== 'review').every((t) => t.round === null && t.lane === null && t.first === null)).toBe(true);
    const reviews = tags.filter((t) => t.step === 'review');
    expect(reviews.map((t) => [t.lane, t.first])).toEqual([[0, 1], [1, 1], [0, 1]]);
    expect(reviews[0]?.round).toBe(reviews[1]?.round);
    expect(reviews[2]?.round).not.toBe(reviews[0]?.round);
    expect(runtimeRow(conn2, 's1')).toMatchObject({ retry_count: 0, next_retry_at: clock.now() });
    expect(conn2.prepare("SELECT count(*) AS n FROM pipeline_events WHERE kind = 'review_switch'").get()).toEqual({ n: 1 });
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

  test('a blocker beside a timed-out reviewer repairs once, then only the dissenter reviews again', async () => {
    const conn = testProject();
    const { adapters, calls, ran } = reviewers({
      'gpt-5': [{ verdict: 'changes_needed', findings: ['[must] a.ts:1 crash'] }],
      opus: ['crash'],
    });
    const runner = testRunner(conn, adapters);
    addSlice(conn, 's1');
    runner.start('s1', triple());
    for (let step = 0; step < 4; step++) await runner.advance('s1');
    expect(calls).toEqual(['build', 'review', 'review', 'review', 'repair', 'review']);
    // Round 2 skips the approver (gemini-3-pro) and re-runs the dissenter alone, holding the approver's route back.
    expect(ran.slice(3).map(({ model }) => model)).toEqual(['gpt-5']);
    expect(ran[3]?.reserved).toContainEqual(B);
  });

  test('ignores standing approvers removed from step.models when review models are replaced', async () => {
    const conn = testProject();
    const clock = testClock();
    const D = { runner: 'codex', model: 'gpt-5-mini' } as const;
    const { adapters, ran, peak } = reviewers({
      'gpt-5': [{ verdict: 'changes_needed', findings: ['[must] a.ts:1 bug'] }],
      'gemini-3-pro': [{ verdict: 'approve' }],
      'opus': [{ verdict: 'approve' }],
      'gpt-5-mini': [{ verdict: 'approve' }],
    });
    const runner = testRunner(conn, adapters, clock);
    addSlice(conn, 's1');
    runner.start('s1', workflow('feature', {}, { review: { models: [A, B], parallelModels: 2 } }));
    for (let i = 0; i < 3; i++) await runner.advance('s1'); // build, R1 (A changes_needed, B approve), repair

    // Owner replaces review models from [A, B] to [C, D]: B's prior approval must not reduce Round 2 to 1 lane.
    const runId = String(runtimeRow(conn, 's1').run_id);
    conn.transaction(() => new RuntimeStore(conn).saveWorkflow(runId, workflow('feature', {}, { review: { models: [C, D], parallelModels: 2 } }), clock.now()));
    expect(await runner.run('s1')).toEqual({ status: 'done' });
    expect(ran.map(({ model }) => model)).toEqual(['gpt-5', 'gemini-3-pro', 'opus', 'gpt-5-mini']);
    expect(ran.slice(2).every(({ reserved }) => !reserved.some((slot) => slot.model === 'gemini-3-pro'))).toBe(true);
    expect(peak()).toBe(2);
  });

  test('does not open a fallback dispatch when a sibling lane was interrupted as this lane crashed', async () => {
    const conn = testProject();
    const { adapters, calls } = scriptedAdapters();
    let started = 0;
    let lane1Ready!: () => void;
    const waitLane1 = new Promise<void>((resolve) => { lane1Ready = resolve; });
    let lane1Id = '';
    const review: StepAdapter = {
      async run(context) {
        const lane = started++;
        const route = lane === 0 ? A : lane === 1 ? B : C;
        context.routed(route);
        calls.push(`review:${route.model}`);
        if (lane === 0) {
          await waitLane1;
          runner.interrupt(lane1Id, 'Stopped by owner');
          return { outcome: 'failed', route, summary: 'Runner crashed', failureKind: 'runner_error' };
        }
        lane1Id = context.dispatchId;
        lane1Ready();
        return new Promise(() => undefined);
      },
    };
    const runner = testRunner(conn, { ...adapters, review });
    addSlice(conn, 's1');
    runner.start('s1', dual());
    await runner.advance('s1'); // build

    expect(await runner.advance('s1')).toEqual({ status: 'waiting', until: null });
    expect(calls).toEqual(['build', 'review:gpt-5', 'review:gemini-3-pro']);
    expect(conn.prepare("SELECT outcome FROM step_dispatches WHERE step_name = 'review' ORDER BY rowid").all())
      .toEqual([{ outcome: 'interrupted' }, { outcome: 'interrupted' }]);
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
    { code: 'no_model' as const, hold: holdOf({ code: 'no_model', workflowSlug: 'feature', stepName: 'review', stepType: 'review', missingSlots: [{ runner: 'claude', model: 'opus', reason: 'signed_out' }] }) },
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

  test('a review that ruled is not recorded as tried, so the same reviewer judges the repair; only a runner abort is', async () => {
    const conn = testProject();
    const { adapters, calls } = scriptedAdapters({ review: [{ outcome: 'succeeded', route: GPT, verdict: 'changes_needed' }, { outcome: 'succeeded', route: GPT, verdict: 'approve' }] });
    const runner = testRunner(conn, adapters);
    addSlice(conn, 's1');
    runner.start('s1', workflow('feature'));

    expect(await runner.run('s1')).toEqual({ status: 'done' });
    expect(calls).toEqual(['build', 'review', 'repair', 'review', 'merge']);
    expect(JSON.parse(String(runtimeRow(conn, 's1').tried_routes_json)).filter((tried: { step: string }) => tried.step === 'review')).toEqual([]);
  });

  test('a repair with a scope warning is audited, and its build is checked and reviewed again', async () => {
    const conn = testProject();
    const warned = { outcome: 'succeeded' as const, route: GPT, scopeWarning: ['lib/other.ts'] };
    const { adapters, calls } = scriptedAdapters({ review: ['changes_needed', 'approve'], repair: [warned] });
    const runner = testRunner(conn, adapters);
    addSlice(conn, 's1');
    runner.start('s1', workflow('feature'));

    expect(await runner.run('s1')).toEqual({ status: 'done' });
    expect(calls).toEqual(['build', 'review', 'repair', 'review', 'merge']);
    expect(conn.prepare("SELECT data_json AS data FROM pipeline_events WHERE kind = 'repair_scope_warning'").all())
      .toEqual([{ data: JSON.stringify({ step: 'repair', files: ['lib/other.ts'] }) }]);
  });
});

describe('onFailure policies', () => {
  test.each([
    { failureKind: 'empty_build' as const, step: 'merge', code: 'merge_failed', files: ['shared.txt'] },
  ])('a step that fails as $failureKind holds at once as $code, with no retry and no repair', async ({ failureKind, step, code, files }) => {
    const conn = testProject();
    const clock = testClock();
    const { adapters, calls } = scriptedAdapters({ [step]: [{ outcome: 'failed', summary: 'Environment fault', failureKind, ...(files ? { files } : {}) }] });
    const runner = testRunner(conn, adapters, clock);
    addSlice(conn, 's1');
    runner.start('s1', workflow('feature'));

    // Held without a retry backoff: the clock never moves.
    expect(await runner.run('s1')).toEqual({ status: 'held' });

    expect(calls.filter((c) => c === step)).toHaveLength(1);
    expect(calls).not.toContain('repair');
    expect(sliceRow(conn, 's1')).toMatchObject({ step, hold: { code } });
    if (files) expect(sliceRow(conn, 's1').hold?.detail).toEqual({ code, files, lastError: 'Environment fault' });
  });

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
    { name: 'a resolution that fails', spent: 1, script: { merge: ['c'], resolve_conflict: ['c'] }, calls: ['build', 'review', 'merge', 'resolve_conflict'] },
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

    test('whose workspace is gone holds the slice instead of building an empty copy', async () => {
      const { conn, worktrees, pair, cleanup } = await paired();
      try {
        conn.prepare("UPDATE worktrees SET removed_at = 2, state = 'removed' WHERE id = ?").run(pair.id);
        expect(pairedWorkOf(conn, 's1')).toEqual({ sessionId: 'chat1', worktreeId: null, free: false });
        const clock = testClock();
        const flow = pairedWorkflow(workflow('feature'));
        const runner = testRunner(conn, liveSteps(conn, clock, worktrees, flow, {}).steps, clock);
        runner.start('s1', flow);

        expect(await runner.run('s1')).toEqual({ status: 'held' });
        expect(sliceRow(conn, 's1')).toMatchObject({ step: 'review', hold: { code: 'owner_requested', reason: expect.stringContaining('pairing workspace') } });
        expect(conn.prepare('SELECT count(*) AS n FROM worktrees WHERE removed_at IS NULL').get()).toEqual({ n: 0 });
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

  test.each([
    { name: 'a post-rebase repair that fails runs again while repairs are left', script: { merge: ['t'], post_rebase_repair: ['fail'] }, basis: 'rebased', calls: ['build', 'review', 'merge', 'post_rebase_repair', 'post_rebase_repair', 'merge'] },
    { name: 'a check repair that fails runs again while repairs are left', script: { merge: ['t'], check_repair: ['fail'] }, basis: 'as_built', calls: ['build', 'review', 'merge', 'check_repair', 'check_repair', 'merge'] },
    { name: 'tests failing again after a post-rebase repair are repaired once more', script: { merge: ['t', 't'] }, basis: 'rebased', calls: ['build', 'review', 'merge', 'post_rebase_repair', 'merge', 'post_rebase_repair', 'merge'] },
  ] as const)('merge recovery: $name, then merged', async ({ script, basis, calls: expected }) => {
    const conn = testProject();
    const conflict = { outcome: 'failed' as const, summary: 'Conflicts with main', failureKind: 'merge_conflict' as const };
    const answers = Object.fromEntries(Object.entries(script).map(([step, list]) => [step, (list as readonly string[]).map((each) => (each === 'c' ? conflict : each === 't' ? testsFailed : each as 'ok' | 'fail'))]));
    const { adapters, calls } = scriptedAdapters(answers);
    if (basis) stamping(conn, adapters, { basis });
    const runner = testRunner(conn, adapters);
    addSlice(conn, 's1');
    runner.start('s1', workflow('feature'));

    expect(await runner.run('s1')).toEqual({ status: 'done' });
    expect(calls).toEqual(expected);
    expect(calls).not.toContain('repair');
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

  test.each([
    { slug: 'feature', keys: ['a', 'a', 'land', 'a'], repeated: false },
    { slug: 'feature', keys: ['a', 'b', 'a'], repeated: false },
    { slug: 'feature', keys: ['a', 'a', 'a'], repeated: true },
    { slug: 'quick', keys: ['a', 'split', 'lost', 'a', 'a'], repeated: true },
  ] as const)('runner-third-repeat-stop: $slug at exhaustion with $keys', async ({ slug, keys, repeated }) => {
    const conn = testProject();
    const quick = slug === 'quick';
    const { adapters, calls } = scriptedAdapters({ merge: keys.map(key =>
      key === 'land' ? { outcome: 'failed', summary: 'Fast-forward refused' } :
      key === 'split' || key === 'lost' ? { outcome: 'requeue', workerLost: key === 'lost' } : testsFailed) });
    stamping(conn, adapters, { basis: quick ? 'as_built' : 'rebased', keys });
    const clock = testClock();
    const runner = testRunner(conn, adapters, clock);
    addSlice(conn, 's1');
    if (quick) conn.prepare("UPDATE slices SET milestone_id = NULL WHERE id = 's1'").run();
    const landingFailed = keys.some(key => key === 'land');
    runner.start('s1', workflow(slug, {}, { merge: { max_retries: 1 } }));

    if (landingFailed) {
      expect(await runner.run('s1')).toEqual({ status: 'waiting', until: expect.any(Number) });
      const row = runtimeRow(conn, 's1');
      expect(row.settled_check_json).toBe('[]');
      clock.set(Number(row.next_retry_at));
    }
    expect(await runner.run('s1')).toEqual({ status: 'held' });
    expect(calls).toEqual(quick
      ? ['build', 'merge', 'check_repair', 'merge', 'merge', 'merge', 'check_repair', 'merge']
      : ['build', 'review', 'merge', 'post_rebase_repair', 'merge', 'post_rebase_repair', 'merge', ...(landingFailed ? ['merge'] : [])]);
    expect(sliceRow(conn, 's1')).toMatchObject({
      step: 'merge',
      state: 'active',
      hold: repeated
        ? { code: 'escalation_exhausted', detail: { repeatedClass: { lane: 'check', key: 'a' }, lastError: '1 test failed' } }
        : { code: 'merge_failed', reason: 'The build still fails the project’s checks once it’s brought up to date with the main branch after 2 automatic repairs. Fix it on the slice’s branch, then retry the merge.', detail: { code: 'merge_failed', lastError: '1 test failed' } },
    });
    expect(runtimeRow(conn, 's1')).toMatchObject({ [quick ? 'check_repairs' : 'rebase_repairs']: 2, merge_queue_seq: null, next_retry_at: null });
  });

  test.for([true, false])('runner-third-repeat-stop: Quick guard without commands, same migration = %s', async (same, { onTestFinished }) => {
    const { root, repo, cleanup } = tempRepo();
    onTestFinished(cleanup);
    const conn = testProject();
    onTestFinished(() => conn.db.close());
    addSlice(conn, 's1');
    conn.prepare("UPDATE slices SET milestone_id = NULL WHERE id = 's1'").run();
    const a = 'migrations/001_init.sql';
    const b = 'migrations/002_next.sql';
    commit(repo, { [a]: 'original', [b]: 'original' });
    const worktrees = testWorktrees(conn, root, repo);
    const merge = new MergeQueue({ conn, worktrees, retest: () => { throw new Error('No commands configured'); } });
    const { adapters } = scriptedAdapters();
    const runner = testRunner(conn, { ...adapters, merge, repair: {
      run(context) {
        if (!same) {
          const second = context.attempt === 1;
          commit(build.path, { [a]: second ? 'original' : 'changed', [b]: second ? 'changed' : 'original' });
        }
        return adapters.repair.run(context);
      },
    } });
    runner.start('s1', workflow('quick'));
    const build = await worktrees.createBuild(String(runtimeRow(conn, 's1').run_id), 'quick/guard');
    commit(build.path, { [a]: 'changed' });

    expect(await runner.run('s1')).toEqual({ status: 'held' });
    expect(runtimeRow(conn, 's1').check_repairs).toBe(2);
    expect(sliceRow(conn, 's1').hold).toMatchObject(same
      ? { code: 'escalation_exhausted', detail: { repeatedClass: { lane: 'check', key: expect.stringMatching(/^guard:migration:/) } } }
      : { code: 'merge_failed', detail: { lastError: expect.stringContaining(a) } });
  });

  test.each(['check_repair', 'post_rebase_repair'] as const)('a %s that strays out of scope has its build reviewed again before it merges', async (repair) => {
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

  test('a workflow that does not repair holds a failed merge check as merge_failed at once, told by what it ran on', async () => {
    const conn = testProject();
    const { adapters, calls } = scriptedAdapters({ merge: [testsFailed] });
    const runner = testRunner(conn, adapters);
    addSlice(conn, 's1');
    runner.start('s1', workflow('feature', { onFailure: 'pause_owner' }, { merge: { max_retries: 3 } }));

    expect(await runner.run('s1')).toEqual({ status: 'held' });
    expect(calls).toEqual(['build', 'review', 'merge']);
    expect(sliceRow(conn, 's1')).toMatchObject({ step: 'merge', hold: { code: 'merge_failed', reason: 'The build fails the project’s checks. Fix it on the slice’s branch, then retry the merge.', detail: { lastError: '1 test failed' } } });
  });

  test.each(['checking', 'batch_checking', 'rechecking'])('a merge the watchdog reaps for its time limit while %s pauses as a check that did not run: never retried', async (phase) => {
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

  test('a new run starts its merge recoveries over', () => {
    const conn = testProject();
    const store = new RuntimeStore(conn);
    addSlice(conn, 's1');
    testRunner(conn, scriptedAdapters().adapters).start('s1', workflow('feature'));
    conn.prepare("UPDATE pipeline_runtime SET conflict_resolutions = 1, rebase_repairs = 2 WHERE slice_id = 's1'").run();
    expect(store.load('s1')).toMatchObject({ conflictResolutions: 1, rebaseRepairs: 2 });

    conn.transaction(() => store.openRun('s1', workflow('feature'), 2));
    expect(store.load('s1')).toMatchObject({ conflictResolutions: 0, rebaseRepairs: 0 });
  });

  test.each(['approve', 'approve_with_fixes'] as const)('%s passes straight to the merge: no repair, no second review, no failure counted', async (verdict) => {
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
  });

  test('a merge check still failing once its repairs are spent holds with the worktree intact instead of replanning', async () => {
    const conn = testProject();
    const clock = testClock();
    const { adapters, calls } = scriptedAdapters({ merge: Array(20).fill(testsFailed), review: ['changes_needed'] });
    const runner = testRunner(conn, adapters, clock);
    addSlice(conn, 's1');
    runner.start('s1', workflow('feature'));

    expect(await drive(runner, clock, 's1')).toEqual({ status: 'held' });

    expect(calls).not.toContain('replan');
    expect(calls.filter((call) => call === 'build')).toHaveLength(1);
    expect(sliceRow(conn, 's1')).toMatchObject({ hold: { code: 'merge_failed' } });
    expect(runtimeRow(conn, 's1')).toMatchObject({ review_repairs: 1 });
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

  test('a review asking for changes is repaired and the checks run again before the merge', async () => {
    const conn = testProject();
    const clock = testClock();
    const { adapters, calls } = scriptedAdapters({ review: ['changes_needed', 'approve'] });
    const runner = testRunner(conn, adapters, clock);
    addSlice(conn, 's1');
    runner.start('s1', workflow('feature'));

    expect(await drive(runner, clock, 's1')).toEqual({ status: 'done' });

    expect(calls).toEqual(['build', 'review', 'repair', 'review', 'merge']);
    const repaired = conn.prepare("SELECT verdict, required_repair AS r FROM step_dispatches WHERE step_name = 'review' ORDER BY attempt").all();
    expect(repaired).toEqual([{ verdict: 'changes_needed', r: 1 }, { verdict: 'approve', r: 0 }]);
  });

  test.each(FAILURE_POLICIES)('under %s a needs_decision verdict goes straight to the owner with the milestone decisions shown', async (policy) => {
    const conn = testProject();
    const clock = testClock();
    const { adapters, calls, contexts } = scriptedAdapters({ review: ['needs_decision'] });
    const runner = testRunner(conn, adapters, clock);
    addSlice(conn, 's1');
    runner.start('s1', workflow('feature', { onFailure: policy }));

    expect(await drive(runner, clock, 's1')).toEqual({ status: 'held' });

    expect(calls).toEqual(['build', 'review']);
    const review = contexts[1];
    expect(review?.decisions).toEqual([{ n: 1, sentence: 'Six states only', reason: 'Spec' }]);
    expect(sliceRow(conn, 's1')).toMatchObject({
      step: 'review',
      hold: {
        code: 'needs_decision', reason: 'Reviewer: needs_decision', since: clock.now(),
        detail: { code: 'needs_decision', dispatchId: review?.dispatchId, summary: 'Reviewer: needs_decision', findings: ['One finding'] },
      },
    });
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
