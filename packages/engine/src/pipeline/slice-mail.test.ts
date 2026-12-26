import type { Workflow } from '@relay-v3/contract';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { subscription } from '../routing/fixture';
import type { Snapshots } from '../views/session';
import { PipelineCoordinator, type CoordinatorOptions } from './coordinator';
import { addSlice, scriptedAdapters, sliceRow, testClock, testProject, workflow } from './fixture';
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
  conn.db.exec("INSERT INTO sessions (id, agent_name, runner_kind, model_id, state, created_at, updated_at) VALUES ('lead', 'Lead', 'claude', 'opus', 'idle', 1, 1)");
  // Before the fixture's full quota window resets.
  const clock = testClock(1_000);
  const snapshots = {
    workflows: { workflows: [docs, gateLast, empty, reviewed], catalog: [{ runner: 'claude', model: 'opus', available: true }] },
    quota: { subscriptions: [subscription('claude', 0)] },
    config: null,
  } as unknown as Snapshots;
  const woken: string[] = [];
  const notified: string[] = [];
  const pipeline = new PipelineCoordinator({
    conn, steps: adapters ?? scriptedAdapters(script).adapters, snapshots: () => snapshots, now: clock.now, settled: () => Promise.resolve(),
    mergeQueue: { on: () => undefined as never, resume: () => undefined, awaitsSharedCheck: () => Promise.resolve(false) },
    worktrees: { project: { repoDir: '/nowhere' }, removeForRun: () => Promise.resolve(), stopMilestoneSetups: () => undefined } as never,
    release: {} as never,
    onMail: (id) => woken.push(id), onNotify: (event) => notified.push(event.event),
  });
  open.push(pipeline);
  const mail = () => (conn.prepare('SELECT body FROM agent_mail ORDER BY id').all() as { body: string }[]).map(({ body }) => body);
  const build = () => pipeline.handlers['pipeline.build']({ target: 'slice', sliceId: 's1' as never, leadSessionId: 'lead' as never });
  const stop = (actor?: 'lead') => pipeline.handlers['pipeline.stop']({ target: 'slice', sliceId: 's1' as never, ...(actor ? { actor } : {}) });
  const reaches = (done: () => boolean) => vi.waitFor(() => expect(done()).toBe(true), { interval: 1 });
  const held = () => reaches(() => sliceRow(conn, 's1').hold !== null);
  return { conn, pipeline, clock, snapshots, woken, notified, mail, build, stop, reaches, held };
}

describe('a slice outcome is mailed by the transaction that makes it', () => {
  test.each([
    ['completion', {}, 'docs', /completed in/, 'sliceCompleted'],
    ['a step that needs a decision', { build: [BLOCKED] }, 'docs', /held after .*Which way\?/, 'questions'],
    ['an owner gate', {}, 'gate-last', /Waiting for approval/, 'questions'],
    ['a queued slice that cannot start', {}, 'empty', /no enabled step/, 'failures'],
  ])('%s: once, woken and notified, and never again on another drive', async (_case, script, slug, body, event) => {
    const h = harness(script as Parameters<typeof scriptedAdapters>[0], slug);
    await h.build();
    await h.reaches(() => h.mail().length > 0);
    h.pipeline.carryOn();
    (h.pipeline as unknown as { drive(id: string): void }).drive('s1');

    await h.pipeline.close();
    expect(h.mail()).toEqual([expect.stringMatching(body) as string]);
    expect(h.woken).toEqual(['lead']);
    expect(h.notified).toEqual([event]);
  });

  test('a slice whose next step has no quota left is held and mailed', async () => {
    const steps = scriptedAdapters().adapters;
    const h = harness({}, 'bugfix', {
      ...steps,
      agent: { run: (context) => (h.snapshots.quota = { subscriptions: [subscription('claude', 100)] } as never, steps.agent.run(context)) },
    });
    await h.build();
    await h.held();

    expect(sliceRow(h.conn, 's1').hold?.code).toBe('quota');
    expect(h.mail()).toHaveLength(1);
    expect(h.notified).toEqual(['usageLimit']);
  });

  test('a report that cannot be written rolls the completion back with it', async () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const h = harness();
    h.conn.db.exec("CREATE TRIGGER no_mail BEFORE INSERT ON agent_mail BEGIN SELECT RAISE(ABORT, 'disk full'); END");
    await h.build();
    await h.reaches(() => logged.mock.calls.length > 0);

    expect(sliceRow(h.conn, 's1').state).toBe('active');
    expect(h.conn.prepare("SELECT count(*) AS n FROM pipeline_events WHERE to_state = 'completed'").get()).toEqual({ n: 0 });
    expect([h.mail(), h.woken, h.notified]).toEqual([[], [], []]);
  });

  test('a retried slice that is held again is a new report; accepting it through to completion reports that too', async () => {
    const h = harness({ build: [BLOCKED, BLOCKED] });
    await h.build();
    await h.held();
    h.clock.add(1);
    await h.pipeline.handlers['pipeline.retry']({ target: 'slice', sliceId: 's1' as never });
    await h.reaches(() => h.mail().length === 2);

    await h.pipeline.handlers['pipeline.resolve']({ of: 'held', settle: 'accept', sliceId: 's1' as never } as never);
    await h.reaches(() => sliceRow(h.conn, 's1').state === 'completed');
    expect(h.mail()).toEqual([expect.stringContaining('held'), expect.stringContaining('held'), expect.stringContaining('completed')]);
  });

  test.each([[undefined, 1], ['lead' as const, 0]])('a stop by %s mails %i report and tells the owner nothing', async (actor, reports) => {
    const h = harness({ build: ['hang'] });
    await h.build();
    await h.reaches(() => sliceRow(h.conn, 's1').state === 'active');
    await h.stop(actor);

    expect(h.mail()).toHaveLength(reports);
    expect(h.notified).toEqual([]);
  });

  test.each([true, false])("the owner's own gate answer (approve %s) is not reported back", async (approve) => {
    const h = harness({}, 'gate-last');
    await h.build();
    await h.held();
    await h.pipeline.handlers['pipeline.resolve']({ of: 'gate', sliceId: 's1' as never, approve });
    await h.pipeline.close();

    expect(h.mail()).toHaveLength(1);
    expect(h.notified).toEqual(['questions']);
  });
});
