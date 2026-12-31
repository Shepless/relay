import type { EngineToServer, RpcName, RunId, TriggerId } from '@relay-v3/contract';
import { BlobStore, DomainEventsStore, openProjectDatabase } from '@relay-v3/storage';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, test, vi } from 'vitest';
import { EventDispatcher } from '../events/dispatcher';
import { listeners } from '../events/listeners';
import { addSlice, testClock, testProject, workflow } from '../pipeline/fixture';
import { Releases } from '../pipeline/releases';
import type { TriggerItem } from '../pipeline/triggers';
import { TriggerEngine } from '../pipeline/triggers';
import { EngineSession } from './session';
import { ReminderEngine } from '../pipeline/reminders';
import { SCANNER_VERSION, type ArchitectureScanSnapshot } from '../architecture/scanner';
import { ArchitectureService } from '../architecture/service';
import { latestSnapshotRow, saveSnapshotRow, setArchitectureEnabled, setAutoRefresh, updateSnapshotReview } from '../architecture/store';
import { triggersSource } from './triggers-view';

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

/** 2026-12-10T00:30:00Z. */
const T0 = Date.UTC(2026, 11, 10, 0, 30);
const ADD_RUN = "INSERT INTO runs (id, trigger_id, objective, pipeline_json, state, created_at, updated_at) VALUES (?, ?, ?, '{}', 'running', ?, ?)";
/** Lets the session's post-commit work, view flush and `sync.*` debounce (0 ms here) run. */
const settle = () => vi.advanceTimersByTimeAsync(1);

const CHAT = "INSERT INTO sessions (id, agent_name, runner_kind, title, state, created_at, updated_at) VALUES (?, 'Reviewer', 'claude', 'Ship notes', 'idle', 1, 1)";
const EMPTY_SCAN: ArchitectureScanSnapshot = {
  scannerVersion: SCANNER_VERSION, commitSha: 'c0ffee1', historyUnavailable: false, hasBuildHistory: false, truncated: false,
  windowDays: 30, scannedAt: T0, fileCount: 0, healthPct: 100, watchPct: 0, troublePct: 0, troubleCount: 0, watchCount: 0,
  cycleCount: 0, cycles: [], outdatedDocCount: 0, outdatedDocs: [], parts: [], links: [], files: [], coChangeGroups: [],
  candidates: [], skippedFolders: [], findings: [], changedFiles: 0,
};

/** The playbook runner a trigger starts runs on: each run a plain `runs` row, left open. */
const openRuns = (conn: ReturnType<typeof openProjectDatabase>) => ({
  runTriggered: ({ objective, triggerId, onInserted }: { objective: string; triggerId: TriggerId; onInserted: (runId: RunId, at: number) => void }) => {
    const runId = randomUUID() as RunId;
    const insert = () => {
      conn.prepare(ADD_RUN).run(runId, triggerId, objective, T0, T0);
      onInserted(runId, T0);
      conn.changed('runs', runId);
    };
    if (conn.db.isTransaction) insert();
    else conn.transaction(insert);
    return { runId };
  },
});

/**
 * An engine session serving its project's triggers over a real `TriggerEngine`, whose playbook runs are plain `runs`
 * rows (open until ended by hand) and whose minute timer is held here: `ticking()` says whether it still runs.
 */
function engine({ beforeStart, open = openProjectDatabase }: { open?: typeof openProjectDatabase; beforeStart?: (conn: ReturnType<typeof openProjectDatabase>) => void } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'relay-triggers-view-'));
  const conn = open(join(dir, 'project.db'), () => 1);
  vi.useFakeTimers({ now: T0 });
  cleanups.push(() => { vi.useRealTimers(); });
  const clock = testClock(T0);
  const blobs = new BlobStore(join(dir, 'blobs'));
  beforeStart?.(conn);
  const architecture = new ArchitectureService({ conn, repoDir: dir, now: () => T0 });
  const sent: EngineToServer[] = [];
  let ticking = false;
  const playbooks = openRuns(conn);
  const triggers = new TriggerEngine({
    conn, playbooks, workflows: () => [workflow('research')], now: clock.now,
    every: () => ((ticking = true), () => void (ticking = false)),
  });
  const reminders = new ReminderEngine({ conn, onMail: () => undefined, now: () => T0, setTimer: () => () => undefined });
  const session = new EngineSession({
    conn, blobs,
    send: (message) => sent.push(message), triggers, reminders, architecture, version: '3.0.0', onClosed: () => undefined, now: () => T0, summaryDebounceMs: 0,
  });
  cleanups.push(async () => {
    await session.drain();
    rmSync(dir, { recursive: true, force: true });
  });
  let callId = 0;
  const rpc = async (name: RpcName, input: unknown): Promise<unknown> => {
    callId += 1;
    await session.receive({ type: 'rpc.call', callId, call: { name, input } });
    const answer = sent.findLast((m) => (m.type === 'rpc.answer' || m.type === 'rpc.error') && m.callId === callId);
    if (answer?.type !== 'rpc.answer') throw new Error(JSON.stringify(answer));
    return answer.answer.output;
  };
  const view = (): unknown => sent.findLast((m) => m.type === 'view.patch')?.view;
  const syncs = (): unknown[] => sent.filter((m) => m.type === 'sync.triggers');
  const objectives = (): string[] => (conn.prepare('SELECT objective FROM runs ORDER BY rowid').all() as { objective: string }[]).map((row) => row.objective);
  return { conn, clock, blobs, session, triggers, reminders, architecture, sent, rpc, view, syncs, objectives, ticking: () => ticking };
}

test('the triggers view reads again for a trigger write or a run a trigger started, and runs no query for any other run', () => {
  const OURS = randomUUID() as RunId;
  const item = { triggerId: randomUUID() as TriggerId, lastRunId: OURS } as TriggerItem;
  const list = vi.fn(() => [item]);
  const source = triggersSource({ list }, { architecture: () => null, reminders: () => [] });
  const current = source.load();
  list.mockClear();

  expect(source.update(current, new Map([['runs', new Set([randomUUID()])]]))).toBe(current);
  expect(list).not.toHaveBeenCalled();

  expect(source.update(current, new Map([['runs', new Set([OURS])]]))).not.toBe(current);
  expect(source.update(current, new Map([['workflow_triggers', new Set([item.triggerId])]]))).not.toBe(current);
  expect(list).toHaveBeenCalledTimes(2);
});

test('saving, toggling, testing and removing a trigger each patch the live triggers view and resend its sync.triggers summary', async () => {
  const e = engine();
  expect(e.syncs()).toEqual([{ type: 'sync.triggers', nextScheduleAt: null, hasPreviewTrigger: false }]);
  await e.session.receive({ type: 'view.sub', subId: 't', view: { name: 'triggers', projectId: 'p1' } });
  expect(e.view()).toEqual({ name: 'triggers', value: { triggers: [], unreadCount: 0, architectureSchedule: null, reminders: [] } });

  const { triggerId } = await e.rpc('triggers.save', { on: 'cron', cron: '0 * * * *', workflowSlug: 'research', objective: 'Sweep' }) as { triggerId: TriggerId };
  await settle();
  expect(e.view()).toMatchObject({ value: { triggers: [{ triggerId, cron: '0 * * * *', eventKind: null, enabled: true, lastRunId: null }] } });
  expect(e.syncs().at(-1)).toEqual({ type: 'sync.triggers', nextScheduleAt: Date.UTC(2026, 11, 10, 1), hasPreviewTrigger: false });

  expect(await e.rpc('triggers.toggle', { triggerId, enabled: false })).toEqual({ ok: true });
  await settle();
  expect(e.view()).toMatchObject({ value: { triggers: [{ triggerId, enabled: false }] } });
  expect(e.syncs().at(-1)).toMatchObject({ nextScheduleAt: null });

  const { runId } = await e.rpc('triggers.test', { triggerId }) as { runId: RunId };
  await settle();
  expect(e.view()).toMatchObject({ value: { triggers: [{ triggerId, lastRunId: runId, lastFiredAt: T0 }] } });

  expect(await e.rpc('triggers.remove', { triggerId })).toEqual({ ok: true });
  await settle();
  expect(e.view()).toEqual({ name: 'triggers', value: { triggers: [], unreadCount: 0, architectureSchedule: null, reminders: [] } });
});

test('a trigger run ending, and the trigger being read, each patch the live view\'s unread count; its runs and name round-trip over the procedures', async () => {
  const e = engine();
  await e.session.receive({ type: 'view.sub', subId: 't', view: { name: 'triggers', projectId: 'p1' } });
  const { triggerId } = await e.rpc('triggers.save', { on: 'event', eventKind: 'baseline_failed', name: 'Triage', workflowSlug: 'research', objective: 'Sweep' }) as { triggerId: TriggerId };
  const { runId } = await e.rpc('triggers.test', { triggerId }) as { runId: RunId };
  await settle();
  expect(e.view()).toMatchObject({ value: { triggers: [{ triggerId, name: 'Triage', lastRunStatus: 'running', unread: false }], unreadCount: 0 } });

  e.conn.transaction(() => {
    e.conn.prepare("UPDATE runs SET state = 'completed', ended_at = ?, updated_at = ? WHERE id = ?").run(T0 + 1_000, T0 + 1_000, runId);
    e.conn.changed('runs', runId);
  });
  await settle();
  expect(e.view()).toMatchObject({ value: { triggers: [{ triggerId, lastRunStatus: 'completed', unread: true, lastReadAt: null }], unreadCount: 1 } });
  expect(await e.rpc('triggers.runs', { triggerId, limit: 5 })).toMatchObject({ runs: [{ runId, state: 'completed', unread: true, durationMs: 1_000 }] });

  expect(await e.rpc('triggers.markRead', { triggerId })).toEqual({ ok: true });
  await settle();
  expect(e.view()).toMatchObject({ value: { triggers: [{ triggerId, unread: false }], unreadCount: 0 } });
  expect(await e.rpc('triggers.runs', { triggerId })).toMatchObject({ runs: [{ runId, unread: false }] });
});

test('triggers-direct-path-deleted: baseline and preview runs wait for delivery, and drain stops the schedule', async () => {
  const e = engine();
  const save = (eventKind: string) =>
    e.rpc('triggers.save', { on: 'event', eventKind, workflowSlug: 'research', objective: `On ${eventKind}` });
  await save('baseline_failed');
  const watched = await save('preview_unhealthy') as { triggerId: TriggerId };
  const renewed = await save('preview_unhealthy') as { triggerId: TriggerId };
  // Even a numeric row notification from an older writer must not launch a run.
  e.conn.transaction(() => {
    const { id } = e.conn.prepare("INSERT INTO baselines (commit_id, outcome, created_at) VALUES ('badc0de', 'failed', ?) RETURNING id").get(T0)!;
    e.conn.changed('baselines', Number(id));
  });
  await settle();
  expect(e.objectives()).toEqual([]);

  e.clock.add(2);
  await e.rpc('triggers.toggle', { triggerId: renewed.triggerId, enabled: false });
  await e.rpc('triggers.toggle', { triggerId: renewed.triggerId, enabled: true });
  await save('preview_unhealthy');
  const page = { type: 'handoff.previews', failures: [
    { sequence: 2, occurredAt: T0 - 1, detail: 'before subscription' },
    { sequence: 5, occurredAt: T0 + 1, detail: 'web exited with code 1' },
  ] };
  const acks = () => e.sent.filter(m => m.type === 'handoff.previewsAck');
  e.conn.db.exec(`CREATE TEMP TRIGGER reject_receipt BEFORE INSERT ON event_deliveries
    BEGIN SELECT RAISE(ABORT, 'receipt failed'); END`);
  await expect(e.session.receive(page)).rejects.toThrow('receipt failed');
  expect(acks()).toEqual([]);
  expect(e.conn.prepare('SELECT occurrence FROM domain_events').all()).toEqual([]);
  e.conn.db.exec('DROP TRIGGER reject_receipt');
  await e.session.receive(page);
  await e.session.receive(page);
  expect(acks()).toEqual(Array(2).fill({ type: 'handoff.previewsAck', through: 5 }));
  expect(e.conn.prepare('SELECT occurrence FROM domain_events ORDER BY sequence').all()).toEqual([{ occurrence: '2' }, { occurrence: '5' }]);
  expect(e.conn.prepare('SELECT destination FROM event_deliveries').all()).toEqual([{ destination: watched.triggerId }]);
  const events = new DomainEventsStore(e.conn, e.blobs);
  e.conn.transaction(() => events.record({
    kind: 'baseline.failed', subject: 'badc0de', occurrence: 'check-1', occurredAt: T0, schemaVersion: 1,
    payload: { commit: 'badc0de', command: 'game: npm test', exitCode: 1 },
  }, e.triggers.targets('baseline_failed')));
  await settle();
  expect(e.objectives()).toEqual([]);
  const dispatcher = new EventDispatcher(e.conn, e.blobs, listeners(e.conn, e.blobs));
  dispatcher.start();
  await settle();
  expect(e.objectives().sort()).toEqual([
    'On baseline_failed\n\n## Trigger Context\n\n- event: baseline_failed\n- commit: badc0de\n- command: game: npm test\n- exitCode: 1',
    'On preview_unhealthy\n\n## Trigger Context\n\n- event: preview_unhealthy\n- detail: web exited with code 1\n- at: 2026-12-10T00:30:00.001Z',
  ]);
  expect(e.conn.prepare('SELECT state FROM event_deliveries').all()).toEqual([{ state: 'delivered' }, { state: 'delivered' }]);
  // A retry after retention can overlap a new crash. Only its suffix creates receipts.
  e.conn.db.exec('DELETE FROM domain_events');
  await e.session.receive({ ...page, failures: [...page.failures, { sequence: 8, occurredAt: T0 + 3, detail: 'x'.repeat(2048) }] });
  expect(e.conn.prepare('SELECT occurrence FROM domain_events').all()).toEqual([{ occurrence: '8' }]);
  expect(e.conn.prepare('SELECT count(*) AS n FROM event_deliveries').get()).toEqual({ n: 3 });

  await vi.advanceTimersByTimeAsync(3); // one turn per receipt
  await dispatcher.drain();
  expect(e.objectives()).toHaveLength(4);
  e.triggers.start();
  expect(e.ticking()).toBe(true);
  await e.session.drain();
  expect(e.ticking()).toBe(false);
  expect(e.sent.slice(-2)).toEqual([{ type: 'sync.triggers', nextScheduleAt: null, hasPreviewTrigger: true }, { type: 'lifecycle.drained' }]);
});

test('a milestone release completing fires an enabled release_shipped trigger with its release, milestone and version', async () => {
  const { conn, blobs, triggers } = engine({ open: testProject });
  const events = new DomainEventsStore(conn, blobs);
  conn.prepare("UPDATE project_settings SET release_policy = 'auto_on_milestone' WHERE id = 1").run();
  addSlice(conn, 's1', 'completed');
  const releases = new Releases({
    conn, now: () => T0, workflows: () => [workflow('release')],
    onReleased: (release, milestoneIds) => conn.transaction(() => events.record({
      kind: 'release.shipped', subject: release.id, occurrence: 'ship', occurredAt: T0, schemaVersion: 1,
      payload: { milestoneIds, version: release.version },
    }, triggers.targets('release_shipped'))),
    adapters: {
      notes: () => Promise.resolve({ notes: 'Engine release', version: 'v1.0.0' }),
      check: () => Promise.resolve(),
      publish: { publish: ({ version }) => Promise.resolve({ version, commitId: null }) },
    },
  });
  triggers.save({ eventKind: 'release_shipped', workflowSlug: 'research', objective: 'After release' });
  triggers.save({ eventKind: 'release_shipped', workflowSlug: 'research', objective: 'Disabled', enabled: false });

  const releaseId = releases.sliceDone('s1');
  if (releaseId === null) throw new Error('the milestone should be ready to release');
  // opened by the policy, then turned back so the gate waits for the owner's go
  conn.prepare("UPDATE project_settings SET release_policy = 'manual' WHERE id = 1").run();
  expect(releases.prepare(releaseId)).toBe(true);
  await releases.advance(releaseId, () => true);
  expect(conn.prepare('SELECT state FROM event_deliveries').all()).toEqual([]);
  releases.decide('m1', 'go');
  await releases.advance(releaseId, () => true);
  const objectives = () => conn.prepare('SELECT objective FROM runs WHERE release_id IS NULL').all();
  expect(objectives()).toEqual([]);
  const dispatcher = new EventDispatcher(conn, blobs, listeners(conn, blobs));
  dispatcher.start();
  await settle();
  await dispatcher.drain();
  expect(conn.prepare('SELECT state FROM event_deliveries').all()).toEqual([{ state: 'delivered' }]);
  expect(objectives()).toEqual([{ objective: `After release\n\n## Trigger Context\n\n- event: release_shipped\n- releaseId: ${releaseId}\n- milestoneIds: m1\n- version: v1.0.0` }]);
});

test('a timed Deep audit schedule wakes the hibernated engine: sync.triggers carries its next run from start through the drain', async () => {
  const daily = { mode: 'daily', hour: 3, minute: 0 } as const;
  /** The next 03:00 UTC after T0. */
  const NEXT = Date.UTC(2026, 11, 10, 3);
  const e = engine({ beforeStart: (conn) => {
    setArchitectureEnabled(conn, true);
    conn.prepare('UPDATE project_settings SET architecture_schedule_json = ?, architecture_schedule_updated_at = ? WHERE id = 1').run(JSON.stringify(daily), T0);
  } });
  expect(e.syncs()).toEqual([{ type: 'sync.triggers', nextScheduleAt: NEXT, hasPreviewTrigger: false }]);

  await e.rpc('architecture.act', { op: 'setSchedule', schedule: { mode: 'weekly', dayOfWeek: 1, hour: 6, minute: 0 } });
  await settle();
  expect(e.syncs().at(-1)).toMatchObject({ nextScheduleAt: Date.UTC(2026, 11, 14, 6) });

  await e.rpc('architecture.act', { op: 'setEnabled', enabled: false });
  await settle();
  expect(e.syncs().at(-1)).toMatchObject({ nextScheduleAt: null });

  await e.rpc('architecture.act', { op: 'setSchedule', schedule: daily });
  setArchitectureEnabled(e.conn, true);
  await settle();
  await e.session.drain();
  expect(e.sent.slice(-2)).toEqual([{ type: 'sync.triggers', nextScheduleAt: NEXT, hasPreviewTrigger: false }, { type: 'lifecycle.drained' }]);
});

test('the view lists the audit schedule only while the map is on, and reminders with their chat, live until cancelled', async () => {
  const e = engine();
  const chat = randomUUID();
  e.conn.prepare(CHAT).run(chat);
  await e.session.receive({ type: 'view.sub', subId: 't', view: { name: 'triggers', projectId: 'p1' } });

  setArchitectureEnabled(e.conn, true);
  setAutoRefresh(e.conn, false);
  const { reminderId } = e.reminders.set(chat, { note: 'Report back', afterSeconds: 60 });
  await settle();
  expect(e.view()).toMatchObject({ value: {
    architectureSchedule: { autoRefresh: false, lastAutoRefreshAt: null, schedule: { mode: 'manual' }, nextRunAt: null, lastReviewedAt: null, lastDepth: null, active: false },
    reminders: [{ reminderId, sessionId: chat, sessionTitle: 'Ship notes', note: 'Report back', cron: null, dueAt: T0 + 60_000, enabled: true }],
  } });

  expect(await e.rpc('triggers.cancelReminder', { reminderId })).toEqual({ ok: true });
  setArchitectureEnabled(e.conn, false);
  await settle();
  expect(e.view()).toMatchObject({ value: { architectureSchedule: null, reminders: [] } });
});

test('clearing sent reminders removes them from the live view and keeps pending ones', async () => {
  const e = engine();
  const chat = randomUUID();
  e.conn.prepare(CHAT).run(chat);
  const { reminderId } = e.reminders.set(chat, { note: 'Pending', afterSeconds: 60 });
  e.conn.prepare("INSERT INTO chat_reminders (id, session_id, note, enabled, created_at, updated_at) VALUES ('sent', ?, 'Sent', 0, 1, 1)").run(chat);
  await e.session.receive({ type: 'view.sub', subId: 't', view: { name: 'triggers', projectId: 'p1' } });
  expect(e.view()).toMatchObject({ value: { reminders: [{ reminderId }, { reminderId: 'sent' }] } });

  expect(await e.rpc('triggers.clearSentReminders', {})).toEqual({ ok: true });
  await settle();
  expect(e.view()).toMatchObject({ value: { reminders: [{ reminderId }] } });
});

test('a chat renamed then deleted takes its reminder along in the live view, and its other activity sends nothing', async () => {
  const e = engine();
  const chat = randomUUID();
  e.conn.prepare(CHAT).run(chat);
  const { reminderId } = e.reminders.set(chat, { note: 'Report back', afterSeconds: 60 });
  await e.session.receive({ type: 'view.sub', subId: 't', view: { name: 'triggers', projectId: 'p1' } });

  await e.rpc('chat.update', { set: 'title', sessionId: chat, title: 'Launch' });
  await settle();
  expect(e.view()).toMatchObject({ value: { reminders: [{ reminderId, sessionTitle: 'Launch' }] } });

  const patches = (): number => e.sent.filter((m) => m.type === 'view.patch').length;
  const before = patches();
  e.conn.transaction(() => e.conn.changed('sessions', chat));
  await settle();
  expect(patches()).toBe(before);

  await e.rpc('chat.end', { how: 'delete', sessionIds: [chat] });
  await settle();
  expect(e.view()).toMatchObject({ value: { reminders: [] } });
});

test('a review saved on the map patches the live audit schedule with when and how deep it ran', async () => {
  const e = engine();
  setArchitectureEnabled(e.conn, true);
  setAutoRefresh(e.conn, true);
  saveSnapshotRow(e.conn, EMPTY_SCAN);
  await e.session.receive({ type: 'view.sub', subId: 't', view: { name: 'triggers', projectId: 'p1' } });
  expect(e.view()).toMatchObject({ value: { architectureSchedule: { autoRefresh: true, lastReviewedAt: null, lastDepth: null, active: false } } });

  updateSnapshotReview(e.conn, latestSnapshotRow(e.conn, 30)!.id, 30, {
    reviewCommitId: 'c0ffee1', reviewedAt: T0, model: null, systemSummary: '', parts: {}, findings: {}, depth: 'deep',
  }, 0);
  await settle();
  expect(e.view()).toMatchObject({ value: { architectureSchedule: { lastReviewedAt: T0, lastDepth: 'deep', active: true } } });
});
