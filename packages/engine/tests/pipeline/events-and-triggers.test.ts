import type { EngineToServer, RunId, TriggerId, Workflow } from '@relay-v3/contract';
import { BlobStore, DomainEventsStore, openProjectDatabase, type SqlConnection } from '@relay-v3/storage';
import { withinBudget } from '@relay-v3/storage/testing';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, test, type TestContext, vi } from 'vitest';
import { mockRunner } from '../_helpers/acp';
import { waitUntil } from '../_helpers/assembled';
import { addSlice, plainConnection, testClock, testProject, workflow } from '../_helpers/pipeline';
import { subscription } from '../_helpers/routing';
import { rpc, seedPrimaryLead, testEngine } from '../_helpers/views';
import { settleWakeClaims, WakeScheduler } from '../../src/acp/wakes';
import { EventDispatcher } from '../../src/events/dispatcher';
import { listeners } from '../../src/events/listeners';
import { syncTargetReady } from '../../src/events/milestones';
import type { Subscription } from '../../src/events/subscription';
import { ProjectIntegrationsStore } from '../../src/integrations/registry';
import { writeMove } from '../../src/pipeline/fsm';
import { conversationListener } from '../../src/pipeline/mail';
import { PlaybookRunner } from '../../src/pipeline/playbook-runner';
import { ReminderEngine } from '../../src/pipeline/reminders';
import { reconcileAfterRestart } from '../../src/pipeline/runtime';
import { readTriggerRuns } from '../../src/pipeline/trigger-runs';
import { TriggerEngine } from '../../src/pipeline/triggers';
import { composeTools } from '../../src/tools/actions';
import { assembleLeadTools } from '../../src/tools/lead-tools';
import { HostBridge } from '../../src/tools/preview';
import { ToolServer } from '../../src/tools/server';
import { stageHandover } from '../../src/views/chat-items';
import { ChatQueue } from '../../src/views/chat-queue';
import { ChatWrites, findReply, recordReply } from '../../src/views/chat-writes';
import { commitHandover, conversationMark, reserveHandover } from '../../src/views/handover-cutover';
import { handoverEnvelope, handoverSnapshot, snapshotRevision } from '../../src/views/handover-snapshot';
import { inboxSource } from '../../src/views/inbox';
import { EngineSession } from '../../src/views/session';
import { workRailSource } from '../../src/views/work-rail';

describe('triggers', () => {
const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

const LEAD = '00000000-0000-4000-8000-00000000000f';
const HOUR = 3_600_000;
/** 2026-12-10T00:30:00Z: half past midnight, UTC. */
const T0 = Date.UTC(2026, 11, 10, 0, 30);
const OPUS = { runner: 'claude', model: 'opus' } as const;
const PROBE: Workflow = {
  ...workflow('research'), id: 'wf-pb', slug: 'pb', title: 'Probe',
  steps: [{ step_name: 'think', step_type: 'agent', role: 'researcher', adapter: null, enabled: true, models: [OPUS], max_retries: 0, timeout_ms: 60_000, idle_timeout_ms: null }],
};

/**
 * A project with Lead's chat (unless `noLead`) whose playbook runs never finish their one step (the runner never answers its prompt),
 * so a fired run stays open until stopped, unless `host.prompt` is set to answer it. `start` builds the engine's runner and trigger engine, as an engine
 * (re)started on the project does; `workflows` is what the host sent.
 */
function harness({ noLead = false } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'relay-triggers-'));
  const conn = testProject(join(dir, 'project.db'));
  const blobs = new BlobStore(join(dir, 'blobs'));
  const store = new DomainEventsStore(conn, blobs);
  if (!noLead) conn.prepare("INSERT INTO sessions (id, agent_name, runner_kind, is_primary_lead, state, created_at, updated_at) VALUES (?, 'Lead', 'claude', 1, 'open', 1, 1)").run(LEAD);
  const clock = testClock(T0);
  const host = { workflows: [PROBE, { ...workflow('feature'), id: 'wf-feature' }] as Workflow[], prompt: (): Promise<unknown> => new Promise(() => {}) };
  const server = new ToolServer(composeTools({}));
  const snapshots = () => ({
    workflows: { workflows: host.workflows, catalog: [{ ...OPUS, available: true }] }, quota: { subscriptions: [subscription('claude', 0)] }, agents: null, config: null,
  });
  const spawn = () => mockRunner(7, {
    notification: () => undefined,
    request: (method) => (method === 'session/new' ? Promise.resolve({ sessionId: 't1', configOptions: [{ id: 'model', category: 'model' }] }) : method === 'session/prompt' ? host.prompt() : Promise.resolve({})),
  }).child;
  const worktrees = { project: { repoDir: dir }, buildFor: () => undefined, removeForRun: () => Promise.resolve() } as never;
  const started: { playbooks: PlaybookRunner; triggers: TriggerEngine }[] = [];
  const start = () => {
    const playbooks = new PlaybookRunner({
      conn, blobs, worktrees, spawn, tools: { server, url: 'http://127.0.0.1:1', mcpCommand: ['relay-mcp'] },
      snapshots, recordsDir: join(dir, 'records'), now: clock.now,
    });
    const triggers = new TriggerEngine({ conn, readBlob: () => '', playbooks, workflows: () => host.workflows, recordsDir: join(dir, 'records'), now: clock.now, every: () => () => undefined });
    started.push({ playbooks, triggers });
    return { playbooks, triggers };
  };
  /** The engine stops (drains): its trigger engine first, then its runner, as `EngineSession.close` does. */
  const stop = async ({ playbooks, triggers }: { playbooks: PlaybookRunner; triggers: TriggerEngine }) => {
    triggers.close();
    await playbooks.close();
  };
  cleanups.push(async () => {
    for (const each of started) await stop(each);
    conn.db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const dispatch = () => {
    vi.useFakeTimers({ now: clock.now(), toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    const dispatcher = new EventDispatcher(conn, blobs, listeners(conn, blobs));
    dispatcher.start();
    cleanups.push(async () => {
      try {
        await dispatcher.drain();
      } finally {
        vi.useRealTimers();
      }
    });
    return dispatcher;
  };
  return { conn, dir, clock, host, start, stop, store, dispatch };
}

const runs = (conn: SqlConnection): { id: string; objective: string; chat: string | null; open: number }[] =>
  conn.prepare('SELECT id, objective, lead_session_id AS chat, ended_at IS NULL AS open FROM runs ORDER BY created_at, rowid').all() as never;
const stamp = (conn: SqlConnection, id: TriggerId): unknown =>
  conn.prepare('SELECT last_fired_at AS firedAt, last_run_id AS runId FROM workflow_triggers WHERE id = ?').get(id);

test('save validates a trigger, list reports it with its next slot, and edits keep what they leave out', () => {
  const { conn, clock, start } = harness();
  const { triggers } = start();
  const base = { workflowSlug: 'pb', objective: 'Look into it' };
  expect(() => triggers.save({ ...base, eventKind: 'baseline_failed', cronExpr: '0 * * * *' })).toThrow('exactly one of eventKind or cronExpr');
  expect(() => triggers.save(base)).toThrow('exactly one of eventKind or cronExpr');
  expect(() => triggers.save({ ...base, cronExpr: '0 0 31 2 *' })).toThrow('Invalid cron expression');
  expect(() => triggers.save({ ...base, workflowSlug: 'feature', eventKind: 'baseline_failed' })).toThrow('a trigger starts only a thinking workflow');
  expect(() => triggers.save({ ...base, workflowSlug: 'nope', eventKind: 'baseline_failed' })).toThrow('no workflow "nope"');
  expect(() => triggers.save({ ...base, objective: '  ', eventKind: 'baseline_failed' })).toThrow('objective must not be blank');
  expect(() => triggers.save({ ...base, eventKind: 'baseline_failed', cooldownMs: -1 })).toThrow('cooldownMs must be');
  expect(() => triggers.save({ ...base, eventKind: 'baseline_failed', name: 'n'.repeat(121) })).toThrow('name must be at most 120 characters');
  const unknown = '00000000-0000-4000-8000-0000000000aa' as TriggerId;
  expect(() => triggers.save({ ...base, triggerId: unknown, eventKind: 'baseline_failed' })).toThrow(`No trigger ${unknown}`);
  expect(() => triggers.toggle(unknown, true)).toThrow(`No trigger ${unknown}`);
  expect(() => triggers.remove(unknown)).toThrow(`No trigger ${unknown}`);
  expect(conn.prepare('SELECT count(*) AS n FROM workflow_triggers').get()).toEqual({ n: 0 });

  const hourly = triggers.save({ ...base, name: ' Hourly sweep ', cronExpr: ' 0 * * * * ' });
  expect(hourly).toMatchObject({ name: 'Hourly sweep', unread: false, lastReadAt: null, cronExpr: '0 * * * *', eventKind: null, enabled: true, cooldownMs: 300_000, lastRunStatus: null, nextFireAt: T0 + HOUR / 2 });
  clock.add(HOUR);
  const edited = triggers.save({ ...base, triggerId: hourly.triggerId, cronExpr: '0 * * * *', objective: 'Look again', cooldownMs: 0 });
  expect(edited).toMatchObject({ name: 'Hourly sweep', objective: 'Look again', cooldownMs: 0, enabled: true, nextFireAt: T0 + 3 * HOUR / 2, updatedAt: T0 + HOUR });
  expect(triggers.save({ ...base, triggerId: hourly.triggerId, cronExpr: '0 * * * *', name: '' })).toMatchObject({ name: '' });
  expect(triggers.toggle(hourly.triggerId, false)).toMatchObject({ enabled: false, nextFireAt: null });
  triggers.remove(hourly.triggerId);
  expect(triggers.list()).toEqual([]);
});

test('the event facts are added whole after an objective at its limit', () => {
  const { conn, start } = harness();
  const { triggers } = start();
  const objective = 'o'.repeat(8000);
  const { triggerId } = triggers.save({ workflowSlug: 'pb', objective, eventKind: 'baseline_failed' });
  expect(() => triggers.save({ workflowSlug: 'pb', objective: `${objective}o`, eventKind: 'baseline_failed' })).toThrow('at most 8000 characters');
  triggers.test(triggerId);
  expect(runs(conn)[0]!.objective).toMatch(/^o{8000}\n\n## Trigger Context\n\n- trigger: manual test \(Run now\)\n- firedAt: \S+$/);
});

test('triggers-via-outbox: a failed start retries independently while edits, removal and guards skip stale work', async () => {
  const { conn, clock, start, host, store, dispatch } = harness();
  const { playbooks, triggers } = start();
  const base = { workflowSlug: 'pb', objective: 'Investigate', eventKind: 'baseline_failed' } as const;
  // Receipts tied on event and due time are claimed in destination order. Fail the first sibling.
  const [a, b] = [triggers.save(base).triggerId, triggers.save(base).triggerId];
  const [retry, healthy] = a < b ? [a, b] : [b, a];
  const fired = triggers.save({ ...base, triggerId: healthy, objective: 'Find why the baseline broke', cooldownMs: 10 * 60_000 });
  const disabled = triggers.save({ workflowSlug: 'pb', objective: 'Off', eventKind: 'baseline_failed', enabled: false });
  triggers.save({ workflowSlug: 'pb', objective: 'Other event', eventKind: 'release_shipped' });

  const edited = triggers.save(base).triggerId;
  const removed = triggers.save(base).triggerId;
  const toggled = triggers.save(base).triggerId;
  const other = { ...PROBE, id: 'wf-other', slug: 'other' };
  host.workflows.push(other);
  triggers.save({ ...base, triggerId: retry, workflowSlug: other.slug });
  host.workflows.pop();
  const baseline = (commit: string) => conn.transaction(() => store.record({
    kind: 'baseline.failed', subject: commit, occurrence: String(clock.now()), schemaVersion: 1, occurredAt: clock.now(),
    payload: { commit, command: 'npm test', exitCode: 1 },
  }, triggers.targets('baseline_failed')));
  const event = baseline('abc123');
  triggers.save({ ...base, triggerId: healthy, objective: fired.objective });
  const state = (id: TriggerId, eventId = event) =>
    conn.prepare('SELECT state, attempts FROM event_deliveries WHERE event_id = ? AND destination = ?').get(eventId, id);
  triggers.save({ ...base, triggerId: edited, objective: 'Changed' });
  triggers.save({ ...base, triggerId: edited });
  triggers.remove(removed);
  triggers.toggle(toggled, false);
  triggers.toggle(toggled, true);
  dispatch();
  await vi.advanceTimersByTimeAsync(10);
  expect([edited, removed, toggled].map(id => state(id)?.state)).toEqual(['skipped', 'skipped', 'skipped']);
  expect(state(retry)).toEqual({ state: 'pending', attempts: 1 });
  expect(stamp(conn, retry)).toEqual({ firedAt: null, runId: null });
  expect(state(disabled.triggerId)).toBeUndefined();
  const [first] = runs(conn);
  expect(runs(conn)).toEqual([{ id: first!.id, chat: LEAD, open: 1,
    objective: 'Find why the baseline broke\n\n## Trigger Context\n\n- event: baseline_failed\n- commit: abc123\n- command: npm test\n- exitCode: 1' }]);
  expect([stamp(conn, fired.triggerId), stamp(conn, disabled.triggerId)]).toEqual([{ firedAt: T0, runId: first!.id }, { firedAt: null, runId: null }]);
  expect(JSON.parse((conn.prepare('SELECT pipeline_json AS p FROM runs').get() as { p: string }).p)).toMatchObject({ initiatedBy: 'trigger' });
  expect(conn.prepare("SELECT count(*) AS n FROM items WHERE session_id = ? AND item_key = ?").get(LEAD, `playbook:${first!.id}`)).toEqual({ n: 1 });

  host.workflows.push(other);
  await vi.advanceTimersByTimeAsync(5000);
  expect(state(retry)).toEqual({ state: 'delivered', attempts: 2 });
  expect(state(fired.triggerId)).toEqual({ state: 'delivered', attempts: 1 });
  expect(runs(conn)).toHaveLength(2);
  for (const id of [edited, toggled, retry]) triggers.remove(id);

  const next = async (minutes: number) => {
    clock.set(T0 + minutes * 60_000);
    vi.setSystemTime(clock.now());
    const id = baseline('def456');
    await vi.advanceTimersByTimeAsync(1);
    return state(fired.triggerId, id);
  };
  expect(await next(1)).toMatchObject({ state: 'skipped' });
  await playbooks.stop(first!.id, 'owner');
  expect(await next(5)).toMatchObject({ state: 'skipped' });
  expect(triggers.list().find((each) => each.triggerId === fired.triggerId)).toMatchObject({ lastRunId: first!.id, lastRunStatus: 'stopped' });

  expect(await next(10)).toMatchObject({ state: 'delivered' });
  expect(runs(conn).map((run) => run.open)).toEqual([0, 1, 1]);
  expect(triggers.revision(healthy, 'baseline_failed')).toBe(
    conn.prepare('SELECT config_revision FROM event_deliveries WHERE event_id = ? AND destination = ?').get(event, healthy)?.config_revision);
});

test('test() bypasses enabled and cooldown but not an open run; a run that cannot start leaves no run and no stamp', async () => {
  const { conn, clock, host, start, store, dispatch } = harness();
  const { playbooks, triggers } = start();
  const trigger = triggers.save({ workflowSlug: 'pb', objective: 'Probe', eventKind: 'preview_unhealthy', enabled: false, cooldownMs: HOUR });

  const { runId } = triggers.test(trigger.triggerId);
  expect(runs(conn)[0]!.objective).toContain('- trigger: manual test (Run now)');
  expect(() => triggers.test(trigger.triggerId)).toThrow(`already has run ${runId} going`);
  await playbooks.stop(runId, 'owner');
  const second = triggers.test(trigger.triggerId).runId;
  await playbooks.stop(second, 'owner');
  expect(runs(conn)).toHaveLength(2);

  // A missing workflow fails manual starts and logs once across repeated ticks of the same due slot.
  const cron = triggers.save({ workflowSlug: 'pb', objective: 'Scheduled probe', cronExpr: '0 * * * *' });
  clock.add(HOUR);
  host.workflows = [];
  const before = stamp(conn, trigger.triggerId);
  expect(() => triggers.test(trigger.triggerId)).toThrow('This project has no workflow "pb"');
  triggers.toggle(trigger.triggerId, true);
  const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  triggers.tick();
  triggers.tick();
  expect(errors.mock.calls).toEqual([[`relay-engine: trigger ${cron.triggerId} did not fire: This project has no workflow "pb"`]]);
  errors.mockRestore();
  expect(stamp(conn, cron.triggerId)).toEqual({ firedAt: null, runId: null });
  expect([runs(conn).length, stamp(conn, trigger.triggerId)]).toEqual([2, before]);

  // what the hook throws inside the run's transaction takes the run with it
  host.workflows = [PROBE];
  expect(() => playbooks.runTriggered({ slug: 'pb', objective: 'Orphan?', triggerId: trigger.triggerId, onInserted: () => { throw new Error('refused'); } })).toThrow('refused');
  expect(runs(conn)).toHaveLength(2);

  dispatch();
  conn.transaction(() => store.record({
    kind: 'preview.unhealthy', subject: 'preview', occurrence: '1', occurredAt: T0, schemaVersion: 1,
    payload: { detail: 'exited 137' },
  }, triggers.targets('preview_unhealthy')));
  await vi.advanceTimersByTimeAsync(0);
  expect(runs(conn)[2]?.objective).toContain('- event: preview_unhealthy\n- detail: exited 137\n- at: 2026-12-10T00:30:00.000Z');
});

test('a restart catches up a missed cron slot once, resumes the open run, and fires neither cron nor event twice', async () => {
  const { conn, clock, start, stop, store, dispatch } = harness();
  const engine = start();
  const hourly = engine.triggers.save({ workflowSlug: 'pb', objective: 'Hourly sweep', cronExpr: '0 * * * *', cooldownMs: 0 });
  const onEvent = engine.triggers.save({ workflowSlug: 'pb', objective: 'Ship check', eventKind: 'release_shipped', cooldownMs: 0 });
  engine.triggers.start();
  expect(runs(conn)).toEqual([]);

  // the engine is down across three slots (01:00, 02:00, 03:00)
  await stop(engine);
  clock.set(T0 + 3 * HOUR);
  const restarted = start();
  restarted.triggers.start();
  expect(runs(conn)).toHaveLength(1);
  expect(runs(conn)[0]!.objective).toContain('- dueAt: 2026-12-10T01:00:00.000Z\n- firedAt: 2026-12-10T03:30:00.000Z');
  const release = { kind: 'release.shipped', subject: 'rel-1', occurrence: 'ship', occurredAt: clock.now(),
    schemaVersion: 1, payload: { milestoneIds: ['m1', 'm2'], version: '1.2.0' } } as const;
  const record = (triggers: TriggerEngine) => conn.transaction(() => store.record(release, triggers.targets('release_shipped')));
  record(restarted.triggers);
  conn.db.exec(`CREATE TEMP TRIGGER fail_settle BEFORE UPDATE ON event_deliveries WHEN NEW.state = 'delivered'
    BEGIN SELECT RAISE(ABORT, 'lost settlement'); END`);
  const dispatcher = dispatch();
  await vi.advanceTimersByTimeAsync(0);
  expect(runs(conn)).toHaveLength(1);
  expect(stamp(conn, onEvent.triggerId)).toEqual({ firedAt: null, runId: null });
  conn.db.exec('DROP TRIGGER fail_settle');
  await vi.advanceTimersByTimeAsync(5000);
  const shipped = runs(conn)[1]!;
  expect(shipped.objective).toContain('- releaseId: rel-1\n- milestoneIds: m1,m2\n- version: 1.2.0');
  await dispatcher.drain();

  // it crashes with both runs open: the restart resumes them and neither trigger fires again while they are
  await stop(restarted);
  reconcileAfterRestart(conn, clock.now());
  clock.add(HOUR);
  const again = start();
  again.playbooks.resume();
  again.triggers.start();
  record(again.triggers);
  dispatch();
  await vi.advanceTimersByTimeAsync(1);
  expect(conn.prepare('SELECT state, attempts FROM event_deliveries').all()).toEqual([{ state: 'delivered', attempts: 2 }]);
  expect(conn.prepare('SELECT id FROM step_dispatches WHERE run_id = ? AND ended_at IS NULL').get(shipped.id)).toBeDefined();
  expect(runs(conn).map((run) => run.open)).toEqual([1, 1]);

  // once its run ended, the schedule fires its next slot only once, however many ticks come
  const [cronRun] = runs(conn);
  await again.playbooks.stop(cronRun!.id as RunId, 'owner');
  again.triggers.tick();
  again.triggers.tick();
  expect(runs(conn)).toHaveLength(3);
  expect(again.triggers.scheduleSummary()).toEqual({ nextScheduleAt: Date.UTC(2026, 11, 10, 5, 0), hasPreviewTrigger: false });
  expect(stamp(conn, onEvent.triggerId)).toMatchObject({ firedAt: T0 + 3 * HOUR });
  expect(stamp(conn, hourly.triggerId)).toMatchObject({ firedAt: T0 + 4 * HOUR });
});

test('re-enabling a schedule fires no slot from before, and close stops the ticker', () => {
  const { conn, clock, start } = harness();
  let ticker: (() => void) | null = null;
  let cancelled = 0;
  const { playbooks } = start();
  const triggers = new TriggerEngine({ conn, readBlob: () => '', playbooks, workflows: () => [PROBE], now: clock.now, every: (tick) => ((ticker = tick), () => { cancelled += 1; }) });
  const hourly = triggers.save({ workflowSlug: 'pb', objective: 'Hourly', cronExpr: '0 * * * *', enabled: false });
  triggers.start();
  clock.add(3 * HOUR);
  triggers.toggle(hourly.triggerId, true);
  ticker!();
  expect(runs(conn)).toEqual([]);

  triggers.close();
  clock.add(HOUR);
  ticker!();
  expect([runs(conn), cancelled]).toEqual([[], 1]);
});

test('each run is stamped with its trigger; unread holds while a newer run goes, and markRead clears it without moving the cron cursor', async () => {
  const { conn, clock, start } = harness();
  const { playbooks, triggers } = start();
  const { triggerId } = triggers.save({ workflowSlug: 'pb', objective: 'Sweep', cronExpr: '0 * * * *' });
  const shown = () => triggers.list()[0]!;
  const first = triggers.test(triggerId).runId;
  clock.add(60_000);
  await playbooks.stop(first, 'owner');
  expect(shown()).toMatchObject({ lastRunStatus: 'stopped', unread: true, lastReadAt: null });

  const second = triggers.test(triggerId).runId;
  expect(shown()).toMatchObject({ lastRunId: second, lastRunStatus: 'running', unread: true });
  expect(conn.prepare('SELECT trigger_id AS triggerId FROM runs ORDER BY created_at, rowid').all()).toEqual([{ triggerId }, { triggerId }]);

  clock.add(60_000);
  const before = shown();
  triggers.markRead(triggerId);
  expect(shown()).toEqual({ ...before, unread: false, lastReadAt: T0 + 120_000 });

  clock.add(60_000);
  await playbooks.stop(second, 'owner');
  expect(shown()).toMatchObject({ unread: true });
  const unknown = '00000000-0000-4000-8000-0000000000aa' as TriggerId;
  expect(() => triggers.markRead(unknown)).toThrow(`No trigger ${unknown}`);
});

test('runs() reads a bounded history in at most 4 queries, whole without a chat card, with a 16 KB report preview that stays inside reports/', async () => {
  const { conn, dir, clock, start } = harness();
  const { playbooks, triggers } = start();
  const { triggerId } = triggers.save({ workflowSlug: 'pb', objective: 'Sweep', eventKind: 'release_shipped' });
  // A run the trigger started, its card in Lead's chat, stopped by the owner.
  const carded = triggers.test(triggerId).runId;
  clock.add(1_000);
  await playbooks.stop(carded, 'owner');

  // Runs whose card is gone (no Lead chat was open): told from their dispatches alone.
  const addRun = (id: string, at: number, state: string, pipeline = '{}') => conn.prepare(`INSERT INTO runs (id, trigger_id, objective, pipeline_json, state,
    workflow_kind, created_at, updated_at, ended_at) VALUES (?, ?, 'Sweep', ?, ?, 'thinking', ?, ?, ?)`).run(id, triggerId, pipeline, state, at, at + 500, at + 500);
  const addDispatch = (id: string, runId: string, step: string, attempt: number, outcome: string, summary: string, cost: [number, string | null] = [0, null]) =>
    conn.prepare(`INSERT INTO step_dispatches (id, run_id, step_name, step_type, attempt, state, outcome, summary, last_error, cost_usd, cost_source,
      created_at, updated_at, ended_at) VALUES (?, ?, ?, 'agent', ?, 'ended', ?, ?, 'runner said no', ?, ?, ?, ?, ?)`)
      .run(id, runId, step, attempt, outcome, summary, cost[0], cost[1], T0 + attempt, T0 + attempt, T0 + 10 + attempt);
  addRun('run-done', T0 + 10_000, 'completed');
  addDispatch('d1', 'run-done', 'think', 1, 'failed', 'Timed out', [0.5, 'estimated']);
  addDispatch('d2', 'run-done', 'think', 2, 'succeeded', 'Kept report "Final": reports/final.md\nKept screenshot "Final mobile": qa/final-mobile.png\nAll good.', [0.25, 'reported']);
  conn.prepare("INSERT INTO sessions (id, agent_name, runner_kind, state, dispatch_id, created_at, updated_at) VALUES ('s2', 'Researcher', 'claude', 'ended', 'd2', 1, 1)").run();
  addRun('run-failed', T0 + 20_000, 'failed');
  addDispatch('d3', 'run-failed', 'think', 1, 'succeeded', 'Kept report "Gone": reports/gone.md');
  addDispatch('d5', 'run-failed', 'check', 2, 'failed', 'Tests failed');
  addRun('run-escape', T0 + 30_000, 'completed');
  addDispatch('d4', 'run-escape', 'think', 1, 'succeeded', 'Kept report "Escape": reports/../../escape.md');
  mkdirSync(join(dir, 'records', 'reports'), { recursive: true });
  // 16 KB cut in the middle of the euro sign: the preview ends before it.
  writeFileSync(join(dir, 'records', 'reports', 'final.md'), `${'a'.repeat(16_383)}€ tail`);
  writeFileSync(join(dir, 'escape.md'), 'secret');

  const errors = vi.spyOn(console, 'error');
  const history = await withinBudget(conn.db, { maxQueries: 5, allowScans: { json_each: 'the at most 20 run ids and chats passed in' } }, async (db) =>
    (await new TriggerEngine({ readBlob: () => '', conn: plainConnection(db), playbooks, workflows: () => [PROBE], recordsDir: join(dir, 'records') }).runs(triggerId)).runs);
  expect(errors).not.toHaveBeenCalled();
  errors.mockRestore();

  expect(history.map((run) => [run.runId, run.state, run.unread])).toEqual([
    ['run-escape', 'completed', true], ['run-failed', 'failed', true], ['run-done', 'completed', true], [carded, 'stopped', true],
  ]);
  const [escape, failed, done, stopped] = history;
  expect(done).toMatchObject({
    durationMs: 500, costUsd: 0.75, costSource: 'mixed', error: null, reportPath: 'reports/final.md', reportMarkdown: 'a'.repeat(16_383), reportTruncated: true,
    steps: [{ name: 'think', type: 'agent', status: 'succeeded', sessionId: 's2', summary: 'Kept report "Final": reports/final.md\nKept screenshot "Final mobile": qa/final-mobile.png\nAll good.',
      artifacts: [{ type: 'report', title: 'Final', path: 'reports/final.md' }, { type: 'screenshot', title: 'Final mobile', path: 'qa/final-mobile.png' }], startedAt: T0 + 2, endedAt: T0 + 12 }],
  });
  expect(failed).toMatchObject({ costSource: 'unknown', error: 'Tests failed', reportPath: 'reports/gone.md', reportMarkdown: null, reportTruncated: false });
  expect(escape).toMatchObject({ reportPath: 'reports/../../escape.md', reportMarkdown: null });
  expect(stopped).toMatchObject({ error: 'Stopped by the owner', reportPath: null, steps: [{ name: 'think', status: 'stopped', artifacts: [] }] });

  expect((await triggers.runs(triggerId, 2)).runs.map((run) => run.runId)).toEqual(['run-escape', 'run-failed']);
  await expect(triggers.runs(triggerId, 21)).rejects.toThrow('limit must be a whole number from 1 to 20');

  // Paging reaches every run once, and each page reports the whole count.
  const first = await triggers.runs(triggerId, 3);
  const rest = await triggers.runs(triggerId, 3, first.next!);
  expect([...first.runs, ...rest.runs].map((run) => run.runId)).toEqual(['run-escape', 'run-failed', 'run-done', carded]);
  expect([first.total, rest.total, rest.next]).toEqual([4, 4, null]);
});

test('a scheduled run whose model is rejected with no Lead chat open keeps its cause for the trigger history and the work rail', async () => {
  const { conn, clock, host, start } = harness({ noLead: true });
  host.prompt = () => Promise.reject(new Error('login required'));
  const { triggers } = start();
  const { triggerId } = triggers.save({ workflowSlug: 'pb', objective: 'Sweep', cronExpr: '0 * * * *' });
  clock.add(HOUR);
  triggers.start();
  await waitUntil(() => runs(conn)[0]?.open === 0);

  expect(runs(conn)).toMatchObject([{ chat: null }]);
  const [failed] = (await triggers.runs(triggerId)).runs;
  expect(failed).toMatchObject({ state: 'failed', cause: 'auth' });
  const rail = workRailSource(conn, undefined, failed!.runId).load();
  expect(rail.run).toMatchObject({ triggerId, state: 'failed', cause: 'auth' });
  expect(rail.playbooks).toMatchObject([{ triggerId, cause: 'auth' }]);
});

test('a run parked at its gate reads awaiting_gate, with its gate step waiting and the steps around it pending or succeeded', async () => {
  const { conn, start } = harness();
  const { triggers } = start();
  const { triggerId } = triggers.save({ workflowSlug: 'pb', objective: 'Sweep', eventKind: 'release_shipped' });
  const [think] = PROBE.steps;
  const gated = JSON.stringify({ ...PROBE, steps: [think, { ...think, step_name: 'approve', step_type: 'gate', adapter: 'owner-gate', models: [] }, { ...think, step_name: 'publish' }] });
  conn.prepare(`INSERT INTO runs (id, trigger_id, objective, pipeline_json, state, workflow_kind, created_at, updated_at) VALUES ('run-parked', ?, 'Sweep', ?, 'awaiting_gate', 'thinking', ?, ?)`)
    .run(triggerId, gated, T0 + 1_000, T0 + 1_000);
  conn.prepare(`INSERT INTO step_dispatches (id, run_id, step_name, step_type, attempt, state, outcome, summary, cost_usd, created_at, updated_at, ended_at)
    VALUES ('dp', 'run-parked', 'think', 'agent', 1, 'ended', 'succeeded', 'Done', 0, ?, ?, ?)`).run(T0 + 1_001, T0 + 1_001, T0 + 1_002);

  conn.prepare("UPDATE workflow_triggers SET last_run_id = 'run-parked' WHERE id = ?").run(triggerId);

  const [parked] = (await triggers.runs(triggerId)).runs;
  expect(parked).toMatchObject({ state: 'awaiting_gate', endedAt: null, durationMs: null });
  expect(parked?.steps.map((step) => [step.name, step.status])).toEqual([['think', 'succeeded'], ['approve', 'waiting'], ['publish', 'pending']]);
  expect(triggers.list().find((each) => each.triggerId === triggerId)).toMatchObject({ lastRunStatus: 'awaiting_gate' });
});

test('a gate and step the owner sent back read pending while redone and waiting once re-parked, and an interrupted attempt of an open run pending, never failed', async () => {
  const { conn, start } = harness();
  const { triggers } = start();
  const { triggerId } = triggers.save({ workflowSlug: 'pb', objective: 'Sweep', eventKind: 'release_shipped' });
  const [think] = PROBE.steps;
  const gated = JSON.stringify({ ...PROBE, steps: [think, { ...think, step_name: 'approve', step_type: 'gate', adapter: 'owner-gate', models: [] }, { ...think, step_name: 'publish' }] });
  conn.prepare(`INSERT INTO runs (id, trigger_id, objective, pipeline_json, state, workflow_kind, created_at, updated_at) VALUES ('run-redo', ?, 'Sweep', ?, 'active', 'thinking', ?, ?)`)
    .run(triggerId, gated, T0 + 1_000, T0 + 1_000);
  const addDispatch = (id: string, step: string, attempt: number, outcome: string) => conn.prepare(`INSERT INTO step_dispatches (id, run_id, step_name, step_type, attempt, state, outcome, cost_usd, created_at, updated_at, ended_at)
    VALUES (?, 'run-redo', ?, 'agent', ?, 'ended', ?, 0, ?, ?, ?)`).run(id, step, attempt, outcome, T0 + 1_000 + attempt, T0 + 1_000 + attempt, T0 + 1_100);
  addDispatch('dr1', 'think', 1, 'revised');
  addDispatch('dr2', 'approve', 1, 'revised');
  addDispatch('dr3', 'publish', 1, 'interrupted');
  const statuses = async () => (await triggers.runs(triggerId)).runs[0]?.steps.map((step) => [step.name, step.status]);
  expect(await statuses()).toEqual([['think', 'pending'], ['approve', 'pending'], ['publish', 'pending']]);

  addDispatch('dr4', 'think', 2, 'succeeded');
  conn.prepare("UPDATE runs SET state = 'awaiting_gate' WHERE id = 'run-redo'").run();
  expect(await statuses()).toEqual([['think', 'succeeded'], ['approve', 'waiting'], ['publish', 'pending']]);

  conn.prepare("UPDATE runs SET state = 'stopped', ended_at = ? WHERE id = 'run-redo'").run(T0 + 2_000);
  expect(await statuses()).toEqual([['think', 'succeeded'], ['approve', 'pending'], ['publish', 'stopped']]);
});
});

describe('trigger-runs', () => {
const TRIGGER = '00000000-0000-4000-8003-000000000001';
const RUN = '00000000-0000-4000-8002-000000000001';

test('a trigger run reads a parallel step as succeeded with every lane, in the same statements as a single-model step', async () => {
  const conn = testProject();
  conn.db.exec(`INSERT INTO runs (id, objective, pipeline_json, state, workflow_kind, trigger_id, created_at, updated_at, ended_at)
    VALUES ('${RUN}', 'o', '{"steps":[{"step_name":"design","step_type":"agent","adapter":null,"enabled":true}]}', 'completed', 'thinking', NULL, 1, 2, 3)`);
  conn.db.exec(`INSERT INTO workflow_triggers (id, workflow_slug, objective, cron_expr, created_at, updated_at) VALUES ('${TRIGGER}', 'w', 'o', '* * * * *', 1, 1)`);
  conn.db.exec(`UPDATE runs SET trigger_id = '${TRIGGER}'`);
  const insert = conn.db.prepare(`INSERT INTO step_dispatches (id, run_id, step_name, step_type, state, outcome, summary, config_json, attempt, created_at, updated_at, ended_at)
    VALUES (?, ?, 'design', 'agent', 'ended', ?, ?, ?, ?, 3, 4, 4)`);
  insert.run('l0', RUN, 'succeeded', 'Kept report "Findings": reports/a.md', '{"round":"r","lane":0}', 1);
  insert.run('l1', RUN, 'failed', 'timed out', '{"round":"r","lane":1}', 2);
  const statements: string[] = [];
  const counted = { ...plainConnection(conn.db), prepare: (text: string) => (statements.push(text), conn.db.prepare(text)) };
  const { runs: [run] } = await readTriggerRuns(counted as never, TRIGGER as never, 5, undefined, () => '');
  const [step] = run!.steps;
  expect(step?.status).toBe('succeeded');
  expect([step?.summary, step?.artifacts.map(({ path }) => path)]).toEqual(['Kept report "Findings": reports/a.md', ['reports/a.md']]);
  expect(step?.lanes?.map(({ lane, state, artifacts }) => [lane, state, artifacts.length])).toEqual([[0, 'succeeded', 1], [1, 'failed', 0]]);
  expect(statements).toHaveLength(4);
});

test('a run card kept in blobs/ still gives the run its records and error', async () => {
  const conn = testProject();
  conn.db.exec(`INSERT INTO sessions (id, agent_name, title, runner_kind, state, is_primary_lead, created_at, updated_at) VALUES ('lead', 'Lead', 'Lead', 'claude', 'idle', 1, 1, 1)`);
  conn.db.exec(`INSERT INTO runs (id, lead_session_id, objective, pipeline_json, state, workflow_kind, created_at, updated_at, ended_at)
    VALUES ('${RUN}', 'lead', 'o', '{"steps":[{"step_name":"design","step_type":"agent","adapter":null,"enabled":true}]}', 'failed', 'thinking', 1, 2, 3)`);
  conn.db.exec(`INSERT INTO workflow_triggers (id, workflow_slug, objective, cron_expr, created_at, updated_at) VALUES ('${TRIGGER}', 'w', 'o', '* * * * *', 1, 1)`);
  conn.db.exec(`UPDATE runs SET trigger_id = '${TRIGGER}'`);
  conn.db.exec(`INSERT INTO items (session_id, item_key, ordinal, kind, payload_json, created_at, updated_at) VALUES ('lead', 'playbook:${RUN}', 1, 'notice', NULL, 1, 1);
    INSERT INTO item_blobs (item_id, hash, size_bytes) SELECT id, '${'a'.repeat(64)}', 5000 FROM items`);
  const card = { steps: [{ name: 'design', artifacts: [{ type: 'report', path: 'reports/a.md' }] }], error: 'out of time' };
  const { runs: [run] } = await readTriggerRuns(conn, TRIGGER as never, 5, undefined, () => JSON.stringify({ text: JSON.stringify(card) }));
  expect([run?.error, run?.reportPath]).toEqual(['out of time', 'reports/a.md']);
});
});

describe('reminders', () => {
const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

const LEAD = '00000000-0000-4000-8000-000000000001';
const CHAT = '00000000-0000-4000-8000-000000000002';
const ENDED = '00000000-0000-4000-8000-000000000003';
/** 2026-12-21T10:00:00Z. */
const T0 = Date.UTC(2026, 11, 21, 10, 0);
const MINUTE = 60_000;
const HOUR = 3_600_000;

function addSession(conn: SqlConnection, id: string, name: string, endedAt: number | null = null): void {
  conn.prepare("INSERT INTO sessions (id, agent_name, runner_kind, state, created_at, updated_at, ended_at) VALUES (?, ?, 'claude', 'open', 1, 1, ?)").run(id, name, endedAt);
}

function fakeTimers() {
  const scheduled: { delay: number; run: () => void; cancelled: boolean; fired: boolean }[] = [];
  const setTimer = (run: () => void, delay: number) => {
    const entry = {
      delay,
      run: () => {
        if (entry.cancelled) return;
        entry.fired = true;
        run();
      },
      cancelled: false,
      fired: false,
    };
    scheduled.push(entry);
    return () => { entry.cancelled = true; };
  };
  return {
    setTimer,
    scheduled,
    active: () => scheduled.filter((entry) => !entry.cancelled && !entry.fired),
  };
}

function setup(blobs?: Pick<BlobStore, 'put'>) {
  const conn = testProject();
  seedPrimaryLead(conn, LEAD, { state: 'open' });
  addSession(conn, CHAT, 'Chat');
  addSession(conn, ENDED, 'Ended', T0 - HOUR);
  const clock = testClock(T0);
  const timers = fakeTimers();
  const engine = new ReminderEngine({ conn, ...(blobs && { blobs }), now: clock.now, setTimer: timers.setTimer });
  cleanups.push(() => {
    engine.close();
    conn.db.close();
  });
  return { conn, clock, timers, engine };
}

test('set validates note, schedule exclusivity, ISO-8601 future timestamps, positive integers, cron and open sessions', () => {
  const { engine } = setup();
  expect(() => engine.set(LEAD, { note: '   ', afterSeconds: 30 })).toThrow('note must not be blank');
  expect(() => engine.set(LEAD, { note: 'x'.repeat(4001), afterSeconds: 30 })).toThrow('note must be at most 4000 characters');
  expect(() => engine.set(LEAD, { note: 'None' })).toThrow('exactly one of at, afterSeconds or cron');
  expect(() => engine.set(LEAD, { note: 'Two', at: '2026-12-21T11:00:00Z', afterSeconds: 60 })).toThrow('exactly one of at, afterSeconds or cron');
  expect(() => engine.set(LEAD, { note: 'Past', at: '2026-12-21T10:00:00Z' })).toThrow('must be in the future');
  expect(() => engine.set(LEAD, { note: 'No tz', at: '2026-12-21T11:00:00' })).toThrow('Invalid ISO-8601');
  expect(() => engine.set(LEAD, { note: 'Rollover', at: '2026-02-30T11:00:00Z' })).toThrow('Invalid ISO-8601');
  expect(() => engine.set(LEAD, { note: 'Zero', afterSeconds: 0 })).toThrow('positive integer');
  expect(() => engine.set(LEAD, { note: 'Frac', afterSeconds: 1.5 })).toThrow('positive integer');
  expect(() => engine.set(LEAD, { note: 'Bad cron', cron: '0 0 31 2 *' })).toThrow('Invalid cron expression');
  expect(() => engine.set(ENDED, { note: 'Closed', afterSeconds: 60 })).toThrow(`Session ${ENDED} is not open`);

  const fromIso = engine.set(LEAD, { note: 'ISO check', at: '2026-12-21T12:30:00+02:00' });
  expect(fromIso.dueAt).toBe(Date.UTC(2026, 11, 21, 10, 30));
  expect(fromIso.cron).toBeNull();
  const fromCron = engine.set(CHAT, { note: 'Hourly', cron: '0 * * * *' });
  expect(fromCron.dueAt).toBe(T0 + HOUR);
});

test('reminders wake through committed receipts, complete one-shots, catch up cron once, and disable ended sessions', async () => {
  const { conn, clock, timers, engine } = setup();
  const dir = mkdtempSync(join(tmpdir(), 'relay-due-'));
  const blobs = new BlobStore(dir);
  const dispatcher = new EventDispatcher(conn, blobs, new Map(listeners(conn, blobs)).set('conversation', conversationListener(conn)));
  const queued: (() => void)[] = [];
  cleanups.push(async () => {
    try {
      await dispatcher.drain();
    } finally {
      vi.useRealTimers();
      rmSync(dir, { recursive: true, force: true });
    }
  });
  const delivered: { sessionId: string; prompt: string }[] = [];
  const queue = new ChatQueue(conn, blobs, clock.now);
  const writes = new ChatWrites(conn, queue, clock.now);
  const inbox = () => inboxSource(conn, clock.now).load().items.filter(item => item.kind === 'chat');
  const wakes = new WakeScheduler(
    conn,
    {
      busy: () => false,
      deliver: (sessionId, prompt, mailIds) => {
        delivered.push({ sessionId, prompt });
        conn.transaction(() => {
          const { turnId } = queue.append(sessionId, queue.store({ text: prompt }, false, 'system'), false, 'system', mailIds);
          conn.prepare("UPDATE turns SET state = 'done' WHERE id = ?").run(turnId);
          conn.prepare(`INSERT INTO items (session_id, turn_id, item_key, ordinal, kind, payload_json, created_at, updated_at)
            SELECT ?1, ?2, 'reply', max(ordinal) + 1, 'assistant_message', '{"text":"Checked"}', ?3, ?3 FROM items WHERE session_id = ?1`)
            .run(sessionId, turnId, clock.now());
          settleWakeClaims(conn, turnId, clock.now());
          const reply = findReply(conn, sessionId, turnId);
          if (reply) recordReply(conn, reply, 'Checked');
        });
        return Promise.resolve('delivered');
      },
    },
    blobs,
    (run) => queued.push(run),
    clock.now,
  );
  cleanups.push(() => wakes.close());

  const oneShot = engine.set(LEAD, { note: 'Check release PR', afterSeconds: 120 });
  const recurring = engine.set(LEAD, { note: 'Hourly status', cron: '0 * * * *' });
  const scoped = '00000000-0000-4000-8000-000000000004';
  addSession(conn, scoped, 'Other');
  const privateNote = engine.set(scoped, { note: 'Private follow-up', afterSeconds: 30 });
  const orphan = engine.set(CHAT, { note: 'Chat went away', afterSeconds: 60 });
  // Simulate the chat ending after scheduling its reminder.
  conn.prepare('UPDATE sessions SET ended_at = ? WHERE id = ?').run(T0 + 10_000, CHAT);

  // Move 5 hours ahead while engine was offline: one-shot fires once, cron catches up once (not 5 times), ended chat is disabled silently.
  clock.add(5 * HOUR);
  vi.useFakeTimers({ now: clock.now() });
  engine.start(conn);
  expect(engine.tick()).toBe(0);
  const slots = conn.prepare(`SELECT e.occurrence, d.listener, d.destination, d.state, m.id, e.event_id AS eventId
    FROM domain_events e JOIN event_deliveries d USING(event_id)
    JOIN agent_mail m ON m.event_key = 'pending:' || e.event_id || ':' || json_extract(e.payload_json, '$.payload.pendingMail')
    WHERE e.kind = 'reminder.due' ORDER BY m.id`).all();
  expect(slots).toMatchObject([privateNote, oneShot, recurring].map(r => ({
    occurrence: `${r.reminderId}:${r.dueAt}`, state: 'pending',
    listener: r.sessionId === LEAD ? 'lead' : 'conversation', destination: r.sessionId === LEAD ? 'primary' : scoped,
  })));
  const pending = inbox();
  expect(pending.map(item => item.subtitle).sort()).toEqual(['Hourly status (recurring: 0 * * * * UTC)', 'Private follow-up']);
  wakes.recover();
  queued.splice(0).forEach(run => run());
  expect(delivered).toEqual([]);
  dispatcher.start();
  await vi.advanceTimersByTimeAsync(2);
  expect(conn.prepare(`SELECT m.id, d.event_id AS eventId, d.state FROM event_deliveries d
    JOIN agent_mail m ON m.event_key = d.listener || ':' || d.event_id ORDER BY m.id`).all())
    .toEqual(slots.map(({ id, eventId }) => ({ id, eventId, state: 'delivered' })));
  expect(inbox()).toEqual(pending);
  queued.splice(0).forEach(run => run());
  await Promise.resolve();
  expect(inbox()).toEqual(pending);
  for (const { entityId, occurrence } of pending) writes.markInbox({ op: 'markRead', kind: 'chat', entityId, occurrence });
  expect(inbox()).toEqual([]);

  expect(delivered).toHaveLength(2);
  expect(delivered).toContainEqual({ sessionId: scoped, prompt: 'You have 1 new message:\n\n[reminder from Relay] Private follow-up' });
  const leadPrompt = delivered.find(d => d.sessionId === LEAD)?.prompt;
  expect(leadPrompt).toContain('[reminder from Relay] Check release PR');
  expect(leadPrompt).toContain('[reminder from Relay] Hourly status (recurring: 0 * * * * UTC)');

  const mailRows = conn.prepare('SELECT recipient_session_id AS toId, kind, read_at AS readAt FROM agent_mail ORDER BY id').all() as { toId: string; kind: string; readAt: number | null }[];
  expect(mailRows).toEqual([
    { toId: scoped, kind: 'reminder', readAt: T0 + 5 * HOUR },
    { toId: LEAD, kind: 'reminder', readAt: T0 + 5 * HOUR },
    { toId: LEAD, kind: 'reminder', readAt: T0 + 5 * HOUR },
  ]);

  const all = engine.list(null, { includeFired: true });
  expect(all.find((r) => r.reminderId === oneShot.reminderId)).toMatchObject({ enabled: false, dueAt: null, fireCount: 1, lastFiredAt: T0 + 5 * HOUR });
  expect(all.find((r) => r.reminderId === orphan.reminderId)).toMatchObject({ enabled: false, dueAt: null, fireCount: 0, lastFiredAt: null });
  expect(all.find((r) => r.reminderId === recurring.reminderId)).toMatchObject({ enabled: true, dueAt: T0 + 6 * HOUR, fireCount: 1, lastFiredAt: T0 + 5 * HOUR });
  // Next timer is capped at 60 s even though the next cron slot is an hour away.
  expect(timers.active()).toHaveLength(1);
  expect(timers.active()[0]?.delay).toBe(MINUTE);

  conn.prepare('UPDATE sessions SET stopped_by_owner = 1 WHERE id = ?').run(LEAD);
  clock.add(HOUR);
  vi.setSystemTime(clock.now());
  expect(engine.tick()).toBe(1);
  const stopped = inbox();
  expect(stopped).toMatchObject([{ sessionId: LEAD, badge: 'Reminder' }]);
  await vi.advanceTimersByTimeAsync(1);
  queued.splice(0).forEach(run => run());
  expect(delivered).toHaveLength(2);
  expect(inbox()).toEqual(stopped);
  writes.markInbox({ op: 'markRead', kind: 'chat', entityId: LEAD, occurrence: stopped[0]!.occurrence });
  expect(inbox()).toEqual([]);
  expect(conn.prepare(`SELECT occurrence FROM domain_events JOIN agent_mail ON event_key = 'lead:' || event_id
    WHERE read_at IS NULL AND wake_turn_id IS NULL`).all()).toEqual([{ occurrence: `${recurring.reminderId}:${clock.now()}` }]);
});

test('a failed blob write rolls back only its slot and event, and invalid cron is disabled', () => {
  const { conn, clock, timers, engine } = setup({ put: () => { throw new Error('disk full'); } });
  engine.set(LEAD, { note: 'Before', afterSeconds: 1 });
  const failed = engine.set(LEAD, { note: 'x'.repeat(4000), afterSeconds: 2 });
  engine.set(CHAT, { note: 'After', afterSeconds: 3 });
  engine.set(CHAT, { note: 'Later', afterSeconds: 5 });
  const invalid = engine.set(CHAT, { note: 'Bad schedule', cron: '* * * * *' });
  conn.prepare("UPDATE chat_reminders SET cron_expr = 'invalid', due_at = ? WHERE id = ?").run(T0 + 500, invalid.reminderId);
  const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  cleanups.push(() => { errors.mockRestore(); });

  clock.add(3000);
  engine.start(conn);
  expect(engine.list(CHAT, { includeFired: true })).toContainEqual(expect.objectContaining({
    reminderId: invalid.reminderId, enabled: false, fireCount: 0,
  }));
  expect(conn.prepare('SELECT count(*) AS n FROM domain_events').get()).toEqual({ n: 2 });
  expect(conn.prepare('SELECT body FROM agent_mail ORDER BY id').all()).toEqual([{ body: 'Before' }, { body: 'After' }]);
  expect(engine.list(LEAD)).toEqual([failed]);
  expect(timers.active()[0]?.delay).toBe(2000);

  clock.add(2000);
  timers.active()[0]!.run();
  expect(conn.prepare('SELECT count(*) AS n FROM event_deliveries').get()).toEqual({ n: 3 });
  expect(errors.mock.calls).toEqual([[expect.stringContaining(`disabled reminder ${invalid.reminderId} with invalid cron`)], [`relay-engine: reminder ${failed.reminderId} did not fire: disk full`]]);
  expect(timers.active()[0]?.delay).toBe(MINUTE);
});

const DAY = 24 * HOUR;

test('finishing or disabling a reminder prunes finished rows past 30 days or beyond the newest 25, and never pending ones', () => {
  const { conn, clock, engine } = setup();
  const finished = (id: string, at: number): void => {
    conn.prepare("INSERT INTO chat_reminders (id, session_id, note, enabled, created_at, updated_at) VALUES (?, ?, 'Done', 0, 1, ?)").run(id, LEAD, at);
  };
  const ids = (): string[] => engine.list(null, { includeFired: true }).filter((r) => !r.enabled).map((r) => r.reminderId);
  const pending = engine.set(LEAD, { note: 'Far off', afterSeconds: 90 * 86_400 });
  finished('stale', T0 - 31 * DAY);
  finished('recent', T0 - 29 * DAY);

  const first = engine.set(LEAD, { note: 'First', afterSeconds: 1 });
  clock.add(1000);
  engine.tick();
  expect(ids().sort()).toEqual([first.reminderId, 'recent'].sort());

  for (let index = 0; index < 24; index += 1) finished(`row-${index}`, T0 - DAY + index);
  const orphan = engine.set(CHAT, { note: 'Ended', afterSeconds: 1 });
  conn.prepare('UPDATE sessions SET ended_at = ? WHERE id = ?').run(T0, CHAT);
  clock.add(1000);
  engine.tick();
  expect(ids()).toHaveLength(25);
  expect(ids()).toContain(orphan.reminderId);
  expect(ids()).not.toContain('recent');
  expect(engine.list(LEAD)).toEqual([pending]);
});

test('clearSent deletes only finished rows, of one chat or of all', () => {
  const { conn, clock, engine } = setup();
  engine.set(LEAD, { note: 'Lead sent', afterSeconds: 1 });
  engine.set(CHAT, { note: 'Chat sent', afterSeconds: 1 });
  const pending = engine.set(LEAD, { note: 'Pending', afterSeconds: 3600 });
  clock.add(1000);
  engine.tick();
  const changed: unknown[] = [];
  cleanups.push(conn.onChange((change) => changed.push(change.table)));

  expect(engine.clearSent(CHAT)).toEqual({ removed: 1 });
  expect(engine.clearSent(null)).toEqual({ removed: 1 });
  expect(changed).toEqual(['chat_reminders', 'chat_reminders']);
  expect(engine.clearSent(null)).toEqual({ removed: 0 });
  expect(changed).toHaveLength(2);
  expect(engine.list(null, { includeFired: true })).toEqual([pending]);
});

test('conn.onChange re-arms the precise timer capped at 60s when reminders are added or cancelled', () => {
  const { conn, clock, timers, engine } = setup();
  engine.start(conn);
  expect(timers.active()).toEqual([]);

  const soon = engine.set(LEAD, { note: 'Soon', afterSeconds: 15 });
  expect(timers.active()).toHaveLength(1);
  expect(timers.active()[0]?.delay).toBe(15_000);

  const cancelled = engine.set(LEAD, { note: 'Cancel me', afterSeconds: 5 });
  expect(timers.active()).toHaveLength(1);
  expect(timers.active()[0]?.delay).toBe(5_000);
  engine.cancel(cancelled.reminderId, LEAD);
  expect(timers.active()).toHaveLength(1);
  expect(timers.active()[0]?.delay).toBe(15_000);

  clock.add(15_000);
  timers.active()[0]!.run();
  expect(timers.active()).toEqual([]);
  expect(engine.list(LEAD)).toEqual([]);
  expect(engine.list(LEAD, { includeFired: true })).toMatchObject([{ reminderId: soon.reminderId, enabled: false, fireCount: 1 }]);
});

test('reminder MCP tool enforces session scoping for non-Lead chats and allows Lead to manage all reminders', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'relay-reminder-tool-'));
  const conn = openProjectDatabase(join(dir, 'project.db'), () => 1);
  const blobs = new BlobStore(join(dir, 'blobs'));
  seedPrimaryLead(conn, LEAD, { state: 'open' });
  addSession(conn, CHAT, 'Chat');
  const clock = testClock(T0);
  const reminders = new ReminderEngine({ conn, blobs, now: clock.now });
  const bridge = new HostBridge(() => undefined);
  const assembled = assembleLeadTools({
    conn, blobs, repoDir: dir, recordsDir: join(dir, 'records'), post: () => false,
    snapshots: () => ({ workflows: null, quota: null, config: null }), bridge, projectId: 'p1',
    procedures: { answer: () => Promise.reject(new Error('unused')) }, worktrees: { remove: () => Promise.resolve(), toolsEnv: () => Promise.resolve({}) },
    now: clock.now, reminders,
  });
  const server = new ToolServer(assembled.handlers);
  const leadToken = server.grant({ role: 'lead', sessionId: LEAD, dispatchId: null });
  const chatToken = server.grant({ role: 'chat', sessionId: CHAT, dispatchId: null });
  const workerToken = server.grant({ role: 'worker', sessionId: 'w1', dispatchId: null });
  cleanups.push(() => {
    reminders.close();
    bridge.close(new Error('done'));
    conn.db.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const leadSet = await server.call(leadToken, 'reminder', { action: 'set', note: 'Lead note', afterSeconds: 300 });
  const chatSet = await server.call(chatToken, 'reminder', { action: 'set', note: 'Chat note', afterSeconds: 600 });
  expect(leadSet.ok).toBe(true);
  expect(chatSet.ok).toBe(true);
  const leadId = (leadSet as { ok: true; value: { reminderId: string } }).value.reminderId;
  const chatId = (chatSet as { ok: true; value: { reminderId: string } }).value.reminderId;

  expect(await server.call(workerToken, 'reminder', { action: 'list' })).toMatchObject({ ok: false, unknownTool: true });

  const chatList = await server.call(chatToken, 'reminder', { action: 'list' });
  expect(chatList).toMatchObject({ ok: true, value: { reminders: [{ reminderId: chatId, sessionId: CHAT }] } });

  const leadList = await server.call(leadToken, 'reminder', { action: 'list' });
  expect(leadList).toMatchObject({ ok: true, value: { reminders: [{ reminderId: leadId }, { reminderId: chatId }] } });

  expect(await server.call(chatToken, 'reminder', { action: 'cancel', reminderId: leadId })).toMatchObject({ ok: false, error: expect.stringContaining('belongs to another chat') });
  expect(await server.call(chatToken, 'reminder', { action: 'cancel', reminderId: chatId })).toMatchObject({ ok: true, value: { reminderId: chatId, cancelled: true } });
  expect(await server.call(leadToken, 'reminder', { action: 'cancel', reminderId: leadId })).toMatchObject({ ok: true, value: { reminderId: leadId, cancelled: true } });
});

test('EngineSession merges reminders.nextScheduleAt into sync.triggers on startup, chat_reminders changes, and drain', async () => {
  vi.useFakeTimers({ now: T0 });
  cleanups.push(() => { vi.useRealTimers(); });
  const dir = mkdtempSync(join(tmpdir(), 'relay-reminder-session-'));
  const conn = openProjectDatabase(join(dir, 'project.db'), () => 1);
  seedPrimaryLead(conn, LEAD, { state: 'open' });
  const sent: EngineToServer[] = [];
  const clock = testClock(T0);
  const triggers = new TriggerEngine({ readBlob: () => '',
    conn,
    playbooks: { runTriggered: () => ({ runId: randomUUID() as RunId }) },
    workflows: () => [workflow('research')],
    now: clock.now,
    every: () => () => undefined,
  });
  const reminders = new ReminderEngine({ conn, now: clock.now, setTimer: fakeTimers().setTimer });
  const session = new EngineSession({
    conn, blobs: new BlobStore(join(dir, 'blobs')),
    send: (message) => sent.push(message), triggers, reminders,
    version: '3.0.0', onClosed: () => undefined, now: clock.now, summaryDebounceMs: 0,
  });
  cleanups.push(async () => {
    await session.drain();
    rmSync(dir, { recursive: true, force: true });
  });

  const syncs = () => sent.filter((message) => message.type === 'sync.triggers');
  expect(syncs()).toEqual([{ type: 'sync.triggers', nextScheduleAt: null, hasPreviewTrigger: false }]);

  // Trigger fires at T0 + 1h; earlier reminder at T0 + 10m wins.
  triggers.save({ workflowSlug: 'research', objective: 'Hourly', cronExpr: '0 * * * *' });
  await vi.advanceTimersByTimeAsync(0);
  expect(syncs().at(-1)).toEqual({ type: 'sync.triggers', nextScheduleAt: T0 + HOUR, hasPreviewTrigger: false });

  const rem = reminders.set(LEAD, { note: 'Check in 10m', afterSeconds: 600 });
  await vi.advanceTimersByTimeAsync(0);
  expect(syncs().at(-1)).toEqual({ type: 'sync.triggers', nextScheduleAt: T0 + 10 * MINUTE, hasPreviewTrigger: false });

  // Cancelling the reminder falls back to the trigger's next slot.
  reminders.cancel(rem.reminderId, LEAD);
  await vi.advanceTimersByTimeAsync(0);
  expect(syncs().at(-1)).toEqual({ type: 'sync.triggers', nextScheduleAt: T0 + HOUR, hasPreviewTrigger: false });

  // Re-add an earlier reminder and verify drain sends the merged summary.
  reminders.set(LEAD, { note: 'Before drain', afterSeconds: 120 });
  await session.drain();
  expect(sent.slice(-2)).toEqual([
    { type: 'sync.triggers', nextScheduleAt: T0 + 2 * MINUTE, hasPreviewTrigger: false },
    { type: 'lifecycle.drained' },
  ]);
});
});

describe('dispatcher', () => {
const fact = { kind: 'release.shipped', subject: 'r', occurrence: 'ship', occurredAt: 0, schemaVersion: 1, payload: {} } as const;
const reached = { ...fact, kind: 'milestone.target_reached' } as const;
const trigger = { listener: 'trigger:release_shipped', destination: 't', configRevision: 1 } as const;
const audit = { ...trigger, listener: 'audit:milestone_completed', destination: 'a' } as const;
const revision = () => 1;
const deliver = () => 'delivered' as const;

function setup({ onTestFinished }: TestContext) {
  vi.useFakeTimers({ now: 0 });
  const dir = mkdtempSync(join(tmpdir(), 'dispatch-'));
  const path = join(dir, 'project.db');
  const blobs = new BlobStore(join(dir, 'blobs'));
  const conn = openProjectDatabase(path);
  const store = new DomainEventsStore(conn, blobs);
  let live = conn;
  onTestFinished(() => {
    vi.useRealTimers();
    live.db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return {
    conn, store,
    restart() {
      live.db.close();
      live = openProjectDatabase(path);
      return new DomainEventsStore(live, blobs);
    },
    start(listeners: [typeof trigger.listener | typeof audit.listener, Subscription][]) {
      const dispatcher = new EventDispatcher(live, blobs, new Map(listeners));
      dispatcher.start();
      return dispatcher;
    },
    count: () => live.prepare('SELECT COUNT(*) AS n FROM domain_events').get()?.n,
    receipt: (target = 't') => live.prepare('SELECT state, attempts, due_at AS due FROM event_deliveries WHERE destination = ?').get(target),
  };
}

test('a blocked listener leaves the writer and sibling free, then loses acceptance to the next attempt', async ctx => {
  const { conn, store, start, receipt, count } = setup(ctx);
  const signals: AbortSignal[] = [];
  const releases: (() => void)[] = [];
  const dispatcher = start([
    [trigger.listener, { revision, prepare: ({ signal }) => {
      signals.push(signal);
      return new Promise(resolve => releases.push(() => resolve(() => {
        store.record({ ...fact, occurrence: 'accepted' }, []);
        return 'delivered';
      })));
    } }],
    [audit.listener, { revision, prepare: async () => deliver }],
  ]);
  await vi.advanceTimersByTimeAsync(0);
  conn.transaction(() => {
    store.record(fact, [trigger]);
    store.record(reached, [audit]);
  });
  expect(signals).toHaveLength(0);
  await vi.advanceTimersByTimeAsync(0);
  expect(receipt('a')?.state).toBe('delivered');
  await vi.advanceTimersByTimeAsync(30_000);
  expect(signals[0]?.aborted).toBe(true);
  expect(receipt()).toEqual({ state: 'pending', attempts: 1, due: 35_000 });
  await vi.advanceTimersByTimeAsync(5000);
  releases[0]!();
  await Promise.resolve();
  expect(receipt()).toMatchObject({ state: 'claimed', attempts: 2 });
  expect(count()).toBe(2);
  const drained = dispatcher.drain();
  releases[1]!();
  await drained;
  expect(receipt()?.state).toBe('delivered');
  expect(count()).toBe(3);
  expect(vi.getTimerCount()).toBe(0);
});

test('restart recovers a lost claim, backs off failed local writes and stops at eight or permanent invalid input', async ctx => {
  const { conn, store, start, restart, receipt, count } = setup(ctx);
  conn.transaction(() => {
    store.record(fact, [trigger]);
    store.record({ ...reached, occurrence: 'unknown', schemaVersion: 2 }, [audit]);
    store.claim(store.due(trigger.listener, 0)[0]!, 0, 1);
  });
  const recovered = restart();
  const dispatcher = start([
    [trigger.listener, { revision, prepare: async () => () => {
      recovered.record({ ...fact, occurrence: 'partial' }, []);
      throw new Error('unavailable');
    } }],
    [audit.listener, { revision, prepare: async () => deliver }],
  ]);
  await vi.advanceTimersByTimeAsync(30_000);
  expect(receipt('a')).toEqual({ state: 'dead', attempts: 1, due: null });
  for (const delay of [5000, 10_000, 20_000, 40_000, 80_000, 160_000, 320_000]) {
    expect(receipt()?.due).toBe(Date.now() + delay);
    await vi.advanceTimersByTimeAsync(delay);
  }
  expect(receipt()).toEqual({ state: 'dead', attempts: 8, due: null });
  expect(count()).toBe(2);
  await dispatcher.drain();
});

test('drain cancels uncooperative work within its budget and leaves queued receipts for restart', async ctx => {
  const { conn, store, start, restart, receipt } = setup(ctx);
  const signals: AbortSignal[] = [];
  const dispatcher = start([[trigger.listener, { revision, prepare: ({ signal }) => {
    signals.push(signal);
    return new Promise(() => {});
  } }]]);
  conn.transaction(() => store.record(fact, [trigger, { ...trigger, destination: 'u' }]));
  await vi.advanceTimersByTimeAsync(0);
  const drained = dispatcher.drain();
  await vi.advanceTimersByTimeAsync(2000);
  await drained;
  expect(signals[0]?.aborted).toBe(true);
  expect(receipt()).toEqual({ state: 'pending', attempts: 1, due: 7000 });
  expect(receipt('u')?.attempts).toBe(0);
  expect(vi.getTimerCount()).toBe(0);
  restart();
  const resumed = start([[trigger.listener, { revision, prepare: async () => deliver }]]);
  await vi.advanceTimersByTimeAsync(5000);
  expect(receipt('u')?.state).toBe('delivered');
  expect(receipt()?.state).toBe('delivered');
  await resumed.drain();
});
});

describe('lead', () => {
const target = { listener: 'lead', destination: 'primary', configRevision: 1 } as const;
const fact = { kind: 'batch.completed', subject: 'batch', occurrence: 'done', occurredAt: 1, schemaVersion: 1, payload: { summary: 'Batch finished' } } as const;

test('only committed mail wakes the current primary, with a claim fenced through handover', async ({ onTestFinished }) => {
  const engine = testEngine();
  const { conn, blobs } = engine;
  const { sessionId: from } = await rpc(engine, 'chat.open', { kind: 'lead' });
  const to = '00000000-0000-4000-8000-00000000000b';
  vi.useFakeTimers({ now: 100 });
  const store = new DomainEventsStore(conn, blobs);
  const dispatcher = new EventDispatcher(conn, blobs, listeners(conn, blobs));
  const queue = new ChatQueue(conn, blobs, Date.now);
  const claim = (session: string, ids: readonly number[]) => conn.transaction(() =>
    queue.append(session, queue.store({ text: 'Batch finished' }, false, 'system'), false, 'system', ids).turnId);
  const work: (() => void)[] = [];
  const scheduler = new WakeScheduler(conn, {
    busy: () => false,
    deliver: async () => { throw new Error('Unexpected delivery during handover'); },
  }, blobs, run => work.push(run));
  onTestFinished(async () => {
    scheduler.close();
    await dispatcher.drain();
    vi.useRealTimers();
    await engine.remove();
  });
  const eventId = conn.transaction(() => store.record(fact, [target]));
  const state = () => conn.prepare('SELECT state FROM event_deliveries WHERE event_id = ?').get(eventId)?.state;
  conn.db.exec(`CREATE TEMP TRIGGER fail_settle BEFORE UPDATE ON event_deliveries WHEN NEW.state = 'delivered'
    BEGIN SELECT RAISE(ABORT, 'lost settlement'); END`);
  dispatcher.start();
  await vi.advanceTimersByTimeAsync(0);
  expect(state()).toBe('pending');
  expect(conn.prepare('SELECT id FROM agent_mail').get()).toBeUndefined();
  expect(work).toHaveLength(0);
  conn.db.exec('DROP TRIGGER fail_settle');
  await vi.advanceTimersByTimeAsync(5000);
  expect(state()).toBe('delivered');
  const id = Number(conn.prepare('SELECT id FROM agent_mail WHERE recipient_session_id = ? AND body = ?').get(from, fact.payload.summary)?.id);
  expect(work).toHaveLength(1);

  // A Lead reminder captured before cutover and due after it must resolve the successor.
  conn.transaction(() => store.record({ ...fact, kind: 'reminder.due', scope: 'lead', occurredAt: Date.now() + 1,
    payload: { summary: 'Check the release', sessionId: from } }, [target]));
  const guards = { sessionId: from, requestId: 'transfer', draftRevision: 0, busy: () => false, readBlob: (hash: string) => blobs.read(hash), now: Date.now() };
  reserveHandover(conn, { ...guards, previousRequestId: null });
  work.shift()!();
  await Promise.resolve();
  expect(conn.prepare('SELECT wake_failures FROM sessions WHERE id = ?').get(from)?.wake_failures).toBe(0);
  expect(() => claim(from, [id])).toThrow(/recipient changed/);
  expect(conn.prepare('SELECT id FROM turns').get()).toBeUndefined();
  const snapshot = await handoverSnapshot(conn, engine.dir, from, guards.now);
  const conversation = { focus: 'Continue', decisions: 'Done', deferredRejected: 'None', preferences: 'Terse', openQuestions: 'None' };
  const text = handoverEnvelope({ from, to, capturedAt: guards.now, sourceOrdinal: 0, snapshot, conversation });
  const brief = stageHandover(blobs, { from, capturedAt: guards.now, sourceMode: 'fork' }, text);
  try {
    expect(commitHandover(conn, { ...guards, successorId: to, mark: conversationMark(conn, from),
      revision: snapshotRevision(conn, from, guards.now), brief, sourceMode: 'fork' })).toBe('committed');
  } finally {
    brief.release();
  }
  expect(() => claim(to, [id, id + 1])).toThrow(/recipient changed/);
  conn.prepare('UPDATE sessions SET wake_failures = 3 WHERE id = ?').run(to);
  expect(() => claim(to, [id])).toThrow(/recipient changed/);
  conn.prepare('UPDATE sessions SET wake_failures = 0 WHERE id = ?').run(to);
  const turn = claim(to, [id]);
  expect(() => claim(to, [id])).toThrow(/recipient changed/);
  expect(conn.prepare('SELECT recipient_session_id, wake_turn_id FROM agent_mail').all()).toEqual([{ recipient_session_id: to, wake_turn_id: turn }]);
  conn.prepare('UPDATE sessions SET stopped_by_owner = 1 WHERE id = ?').run(to);
  await vi.advanceTimersByTimeAsync(1);
  expect(conn.prepare("SELECT recipient_session_id, read_at FROM agent_mail WHERE kind = 'reminder'").all())
    .toEqual([{ recipient_session_id: to, read_at: null }]);
});
});

describe('milestones', () => {
test('the last completion and its train roll back together, and manual completion leaves the slice available', () => {
  const conn = testProject();
  addSlice(conn, 's1', 'active');
  const complete = () => {
    writeMove(conn, { sliceId: 's1', event: 'completed', to: 'completed', at: 2 });
    return syncTargetReady(conn, 's1', 2);
  };
  expect(() => conn.transaction(() => {
    conn.prepare("UPDATE project_settings SET release_policy = 'auto_on_milestone'").run();
    expect(complete()).toBeTruthy();
    throw new Error('rollback');
  })).toThrow('rollback');
  expect(conn.prepare('SELECT state, release_id FROM slices').get()).toEqual({ state: 'active', release_id: null });
  expect(conn.transaction(complete)).toBeNull();
  expect(conn.prepare('SELECT id FROM releases').all()).toEqual([]);
});

test('settling the final PR pins the saved deployment and every ready slice in one pending train', () => {
  const conn = testProject();
  addSlice(conn, 's1', 'completed');
  addSlice(conn, 's2', 'completed');
  conn.db.exec(`UPDATE project_settings SET release_policy = 'auto_on_milestone', target_branch = 'main';
    UPDATE slices SET pr_state = 'open' WHERE id = 's2'`);
  const target = { integrationKey: 'relay', mode: 'tag' } as const;
  const id = conn.transaction(() => {
    new ProjectIntegrationsStore(conn).saveDeployment(target, 2);
    expect(syncTargetReady(conn, 's1', 2)).toBeNull();
    conn.prepare("UPDATE slices SET pr_state = 'merged', landed_branch = 'main' WHERE id = 's2'").run();
    return syncTargetReady(conn, { milestoneId: 'm1' }, 3);
  });
  expect(conn.prepare('SELECT id, state, target FROM releases').all()).toEqual([{ id, state: 'pending', target: JSON.stringify(target) }]);
  expect(conn.prepare('SELECT DISTINCT release_id FROM slices').all()).toEqual([{ release_id: id }]);
});
});
