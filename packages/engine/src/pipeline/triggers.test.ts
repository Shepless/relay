import type { RunId, TriggerId, Workflow } from '@relay-v3/contract';
import { BlobStore, DomainEventsStore, type SqlConnection } from '@relay-v3/storage';
import { withinBudget } from '@relay-v3/storage/testing';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, test, vi } from 'vitest';
import { mockRunner } from '../acp/fixture';
import { EventDispatcher } from '../events/dispatcher';
import { listeners } from '../events/listeners';
import { subscription } from '../routing/fixture';
import { composeTools } from '../tools/actions';
import { ToolServer } from '../tools/server';
import { plainConnection, testClock, testProject, workflow } from './fixture';
import { waitUntil } from './assembled.fixture';
import { PlaybookRunner } from './playbook-runner';
import { reconcileAfterRestart } from './runtime';
import { TriggerEngine } from './triggers';
import { workRailSource } from '../views/work-rail';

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
