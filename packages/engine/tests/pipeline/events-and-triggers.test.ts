import type { RunId, TriggerId, Workflow } from '@relay-v3/contract';
import { BlobStore, DomainEventsStore, openProjectDatabase, type SqlConnection } from '@relay-v3/storage';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, test, type TestContext, vi } from 'vitest';
import { mockRunner } from '../_helpers/acp';
import { addSlice, testClock, testProject, workflow } from '../_helpers/pipeline';
import { subscription } from '../_helpers/routing';
import { rpc, seedPrimaryLead, testEngine } from '../_helpers/views';
import { settleWakeClaims, WakeScheduler } from '../../src/acp/wakes';
import { EventDispatcher } from '../../src/events/dispatcher';
import { listeners } from '../../src/events/listeners';
import { syncTargetReady } from '../../src/events/milestones';
import type { Subscription } from '../../src/events/subscription';
import { ProjectIntegrationsStore } from '../../src/integrations/registry';
import { conversationListener } from '../../src/pipeline/mail';
import { PlaybookRunner } from '../../src/pipeline/playbook-runner';
import { ReminderEngine } from '../../src/pipeline/reminders';
import { reconcileAfterRestart } from '../../src/pipeline/runtime';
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
