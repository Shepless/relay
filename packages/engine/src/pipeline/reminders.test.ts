import type { EngineToServer, RunId } from '@relay-v3/contract';
import { BlobStore, openProjectDatabase, type SqlConnection } from '@relay-v3/storage';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, test, vi } from 'vitest';
import { EventDispatcher } from '../events/dispatcher';
import { listeners } from '../events/listeners';
import { ChatQueue } from '../views/chat-queue';
import { ChatWrites, findReply, recordReply } from '../views/chat-writes';
import { inboxSource } from '../views/inbox';
import { settleWakeClaims, WakeScheduler } from '../acp/wakes';
import { seedPrimaryLead } from '../views/fixture';
import { assembleLeadTools } from '../tools/lead-tools';
import { HostBridge } from '../tools/preview';
import { ToolServer } from '../tools/server';
import { EngineSession } from '../views/session';
import { testClock, testProject, workflow } from './fixture';
import { conversationListener } from './mail';
import { ReminderEngine } from './reminders';
import { TriggerEngine } from './triggers';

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
    await dispatcher.drain();
    vi.useRealTimers();
    rmSync(dir, { recursive: true, force: true });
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
    architecture: { checkDeep: () => Promise.resolve(null), startAnalyzeAsync: () => { throw new Error('unused'); } },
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
  const triggers = new TriggerEngine({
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
