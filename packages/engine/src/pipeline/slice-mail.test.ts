import { seedPrimaryLead } from '../views/fixture';
import type { Workflow } from '@relay-v3/contract';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { subscription } from '../routing/fixture';
import type { Snapshots } from '../views/session';
import { PipelineCoordinator, type CoordinatorOptions } from './coordinator';
import { idleMergeQueue, addSlice, scriptedAdapters, sliceRow, testClock, testProject, workflow } from './fixture';
import type { StepResult } from './runner';

const docs = workflow('docs', { usesWorktree: false });
const gate = workflow('feature').steps.find((step) => step.step_name === 'human_gate')!;
/** Docs whose last step is the owner's gate. */
const gateLast: Workflow = { ...docs, id: 'wf-gate-last', slug: 'gate-last', steps: [docs.steps[0]!, { ...gate, enabled: true }] };
const reviewed = workflow('bugfix', { usesWorktree: false });
const empty: Workflow = { ...docs, id: 'wf-empty', slug: 'empty', steps: [] };

const BLOCKED: StepResult = { outcome: 'failed', summary: 'blocked', hold: { code: 'needs_decision', reason: 'Which way?' } };

const open: PipelineCoordinator[] = [];
afterEach(async () => {
  for (const pipeline of open.splice(0)) await pipeline.close();
  vi.restoreAllMocks();
});

function harness(script: Parameters<typeof scriptedAdapters>[0] = {}, slug = 'docs', adapters?: CoordinatorOptions['steps']) {
  const conn = testProject();
  addSlice(conn, 's1', 'planned');
  conn.prepare("UPDATE slices SET workflow_slug = ? WHERE id = 's1'").run(slug);
  seedPrimaryLead(conn, 'lead', { model: 'opus' });
  // Before the fixture's full quota window resets.
  const clock = testClock(1_000);
  const snapshots = {
    workflows: { workflows: [docs, gateLast, empty, reviewed], catalog: [{ runner: 'claude', model: 'opus', available: true }] },
    quota: { subscriptions: [subscription('claude', 0)] },
    config: null,
  } as unknown as Snapshots;
  const pipeline = new PipelineCoordinator({
    conn, steps: adapters ?? scriptedAdapters(script).adapters, snapshots: () => snapshots, now: clock.now, settled: () => Promise.resolve(),
    mergeQueue: idleMergeQueue(),
    worktrees: { project: { repoDir: '/nowhere' }, removeForRun: () => Promise.resolve(), stopMilestoneSetups: () => undefined } as never,
    release: {} as never,
  });
  open.push(pipeline);
  const mail = () => (conn.prepare('SELECT body FROM agent_mail ORDER BY id').all() as { body: string }[]).map(({ body }) => body);
  const build = () => pipeline.handlers['pipeline.build']({ target: 'slice', sliceId: 's1' as never, leadSessionId: 'lead' as never });
  const stop = (actor?: 'lead') => pipeline.handlers['pipeline.stop']({ target: 'slice', sliceId: 's1' as never, ...(actor ? { actor } : {}) });
  const reaches = async (done: () => boolean) => {
    for (let turn = 0; turn < 100 && !done(); turn++) await new Promise(resolve => setImmediate(resolve));
    expect(done()).toBe(true);
  };
  const held = () => reaches(() => sliceRow(conn, 's1').hold !== null);
  return { conn, pipeline, clock, snapshots, mail, build, stop, reaches, held };
}

describe('only closing results reach the Lead outbox', () => {
  test.each([
    ['completion', {}, 'docs', true],
    ['a step that needs a decision', { build: [BLOCKED] }, 'docs', false],
    ['an owner gate', {}, 'gate-last', false],
    ['a queued slice that cannot start', {}, 'empty', false],
  ])('%s stays settled across another drive', async (_case, script, slug, completed) => {
    const h = harness(script, slug);
    await h.build();
    if (completed) await h.reaches(() => sliceRow(h.conn, 's1').state === 'completed');
    else await h.held();
    h.pipeline.carryOn();
    (h.pipeline as unknown as { drive(id: string): void }).drive('s1');

    await h.pipeline.close();
    expect(h.mail()).toEqual(completed ? [expect.stringContaining('completed in')] : []);
    expect(h.conn.prepare("SELECT listener FROM event_deliveries WHERE listener = 'lead'").all()).toHaveLength(completed ? 1 : 0);
  });

  test('a slice whose next step has no quota left stays in its batch until recovery', async () => {
    const steps = scriptedAdapters().adapters;
    const h = harness({}, 'bugfix', {
      ...steps,
      agent: { run: (context) => {
        if (context.step.step_name === 'build') h.snapshots.quota = { subscriptions: [subscription('claude', 100)] } as never;
        return steps.agent.run(context);
      } },
    });
    await h.build();
    await h.held();

    expect(sliceRow(h.conn, 's1').hold?.code).toBe('quota');
    expect(h.mail()).toHaveLength(0);
    expect(h.conn.prepare('SELECT batch_id FROM slices').get()?.batch_id).toBeTruthy();
    h.snapshots.quota = { subscriptions: [subscription('claude', 0)] } as never;
    h.pipeline.resume();
    await h.reaches(() => sliceRow(h.conn, 's1').state === 'completed');
    expect(h.mail()).toHaveLength(1);
  });

  test('a report that cannot be written rolls the completion back with it', async () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const h = harness();
    h.conn.db.exec("CREATE TRIGGER no_mail BEFORE INSERT ON agent_mail BEGIN SELECT RAISE(ABORT, 'disk full'); END");
    await h.build();
    await h.reaches(() => logged.mock.calls.length > 0);

    expect(sliceRow(h.conn, 's1').state).toBe('active');
    expect(h.conn.prepare("SELECT count(*) AS n FROM pipeline_events WHERE to_state = 'completed'").get()).toEqual({ n: 0 });
    expect(h.conn.prepare('SELECT kind FROM domain_events').all()).toEqual([]);
    expect(h.conn.prepare('SELECT batch_id FROM slices').get()?.batch_id).toBeTruthy();
    expect(h.mail()).toEqual([]);
  });

  test('repeated holds stay quiet and acceptance reports completion once', async () => {
    const h = harness({ build: [BLOCKED, BLOCKED] });
    await h.build();
    await h.held();
    h.clock.add(1);
    await h.pipeline.handlers['pipeline.retry']({ target: 'slice', sliceId: 's1' as never });
    await h.held();
    expect(h.mail()).toEqual([]);

    await h.pipeline.handlers['pipeline.resolve']({ of: 'held', settle: 'accept', sliceId: 's1' as never } as never);
    await h.reaches(() => sliceRow(h.conn, 's1').state === 'completed');
    expect(h.mail()).toEqual([expect.stringContaining('completed')]);
  });

  test.each([undefined, 'lead'] as const)('a single stop by %s stays quiet', async (actor) => {
    const h = harness({ build: ['hang'] });
    await h.build();
    await h.reaches(() => sliceRow(h.conn, 's1').state === 'active');
    await h.stop(actor);

    expect(h.mail()).toHaveLength(0);
  });

  test.each([true, false])('a final gate reports only a completed milestone (approve %s)', async (approve) => {
    const h = harness({}, 'gate-last');
    await h.build();
    await h.held();
    h.clock.add(125_000);
    await h.pipeline.handlers['pipeline.resolve']({ of: 'gate', sliceId: 's1' as never, approve });
    await h.pipeline.close();

    expect(h.mail()).toEqual(approve ? ['Slice "Slice s1" completed in 2m 5s.\nMilestone "Engine" is complete: 1 slice(s) done.'] : []);
  });
});
