import {
  BUILT_IN_WORKFLOW_SLUGS, canTransition, FAILURE_POLICIES, LIFECYCLE_STATES, REVIEW_VERDICTS, STEP_TYPES, type WorkflowStep,
} from '@relay-v3/contract';
import { BlobStore } from '@relay-v3/storage';
import { describe, expect, test } from 'vitest';
import { mockRunner } from '../acp/fixture';
import type { Worktrees } from '../git/worktrees';
import { subscription } from '../routing/fixture';
import { ToolServer, type ToolCaller } from '../tools/server';
import { liveAdapters } from './adapters';
import { addSlice, drive, runtimeRow, scriptedAdapters, sliceRow, testClock, testProject, testRunner, workflow } from './fixture';
import { holdOf, writeMove } from './fsm';
import { onFailure } from './policy';
import { RuntimeStore } from './runtime';

const fails = (n: number): 'fail'[] => Array<'fail'>(n).fill('fail');

describe('workflow shapes', () => {
  test.each(BUILT_IN_WORKFLOW_SLUGS)('%s runs its enabled happy-path steps in order and completes', async (slug) => {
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
      state: 'active', step: 'human_gate', hold: { code: 'waiting_owner', reason: 'Waiting for approval at human_gate' },
    });

    runner.resolveGate('s1', false, 'Not yet');

    expect(sliceRow(conn, 's1')).toMatchObject({ state: 'active', step: 'human_gate', hold: { code: 'owner_requested', reason: 'Not yet' } });
    expect(await runner.run('s1')).toEqual({ status: 'held' });
    expect(() => runner.resolveGate('s1', true)).toThrow('not waiting at a gate');
  });

  test('a stopped slice cannot be answered at its gate', async () => {
    const conn = testProject();
    const runner = testRunner(conn, scriptedAdapters().adapters);
    addSlice(conn, 's1');
    runner.start('s1', workflow('feature', {}, { human_gate: { enabled: true } }));
    await runner.run('s1');
    conn.transaction(() => writeMove(conn, { sliceId: 's1', event: 'stop', at: 1, hold: { code: 'stopped', reason: 'Stopped by the owner' } }));

    expect(() => runner.resolveGate('s1', true)).toThrow('not waiting at a gate');
    expect(sliceRow(conn, 's1')).toMatchObject({ step: 'human_gate', hold: { code: 'stopped' } });
  });
});

describe('live model steps', () => {
  test('a read-only agent only looks at the build worktree while an edit-capable one may change it', async () => {
    const conn = testProject();
    const clock = testClock();
    const server = new ToolServer({});
    const granted: ToolCaller[] = [];
    const grant = server.grant.bind(server);
    server.grant = (caller) => (granted.push(caller), grant(caller));
    const agent = (name: string, role: string, readOnly: boolean) => ({ name, role, instructions: '', readOnly, tools: [], knowledgePacks: [] });
    // Spike works in a worktree; its report step is handed to the Coder here.
    const flow = workflow('spike', {}, { report: { role: 'coder' } });
    const live = liveAdapters({
      conn, blobs: new BlobStore('/nonexistent/relay-blobs'), now: clock.now, recipe: () => Promise.resolve({ kind: 'none' }),
      worktrees: { project: { repoDir: '/repo' }, buildFor: () => ({ path: '/wt' }) } as unknown as Worktrees,
      tools: { server, url: 'http://127.0.0.1:1', mcpCommand: ['relay-mcp'] },
      spawn: () => mockRunner(7, {
        notification: () => undefined,
        request: (method) => Promise.resolve(method === 'session/new' ? { sessionId: 't1', configOptions: [{ id: 'model', category: 'model' }] } : method === 'session/prompt' ? { stopReason: 'end_turn' } : {}),
      }).child,
      snapshots: () => ({
        workflows: { type: 'snapshot.workflows', workflows: [flow], catalog: [{ runner: 'claude', model: 'opus', available: true }] },
        quota: { subscriptions: [subscription('claude', 0)] },
        agents: [agent('Researcher', 'researcher', true), agent('Coder', 'coder', false)],
        config: null,
      }),
    });
    const runner = testRunner(conn, live.steps, clock);
    addSlice(conn, 's1');
    runner.start('s1', flow);

    expect(await drive(runner, clock, 's1')).toEqual({ status: 'done' });

    expect(granted.map(({ readOnly }) => readOnly)).toEqual([true, false]);
  });
});

describe('onFailure policies', () => {
  test.each([
    {
      name: 'repair_then_replan repairs up to its budget, replans once on a fresh run, then holds',
      slug: 'feature' as const, script: { test: fails(20) },
      expected: { repair: 6, replan: 1, build: 2, test: 8 },
    },
    {
      name: 'repair_only repairs up to its budget, never replans, then holds',
      slug: 'docs' as const, script: { test: fails(20) },
      expected: { repair: 2, replan: 0, build: 1, test: 3 },
    },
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

    expect(calls).toEqual(['build', 'test', 'review', 'repair', 'test', 'review', 'merge']);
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

    expect(calls).toEqual(['build', 'test', 'review']);
    const review = contexts[2];
    expect(review?.decisions).toEqual([{ n: 1, sentence: 'Six states only', reason: 'Spec' }]);
    expect(sliceRow(conn, 's1')).toMatchObject({
      hold: { code: 'needs_decision' }, step: 'review',
      holdReason: { code: 'needs_decision', dispatchId: review?.dispatchId, summary: 'Reviewer: needs_decision', findings: ['One finding'] },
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
      hold: { code: 'escalation_exhausted', reason: 'The build step failed after 1 attempts' },
      holdReason: { code: 'escalation_exhausted', stepName: 'build', lastError: 'Budget cap 1 reached: spent 1.5' },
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
      repair: (c) => c.policy !== 'pause_owner' && c.verdict !== 'needs_decision' && c.repairsUsed <= repairRetries,
      replan: (c) => c.policy === 'repair_then_replan' && !c.replanUsed && c.repairsUsed > repairRetries,
      owner: () => true,
    };
    for (const policy of FAILURE_POLICIES) {
      for (const type of STEP_TYPES) {
        for (const verdict of [null, ...REVIEW_VERDICTS.filter((v) => v !== 'approve')]) {
          for (let used = 0; used < 16; used += 1) {
            const [retriesUsed, repairsUsed, replanUsed] = [used % 2, (used >> 1) % 4, used >= 8];
            const step: WorkflowStep = { ...base.steps[0]!, step_name: 'x', step_type: type, max_retries: 1 };
            const action = onFailure({
              workflow: { ...base, onFailure: policy }, step, verdict, retriesUsed, repairsUsed, replanUsed,
              dispatchId: '00000000-0000-4000-8000-000000000000' as never, attempt: 1, error: 'e', findings: [],
            });
            const where = `${policy}/${type}/${String(verdict)}/${used}`;
            if (verdict === 'needs_decision') expect(action, where).toMatchObject({ kind: 'owner', reason: { code: 'needs_decision' } });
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
