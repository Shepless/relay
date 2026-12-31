import { openRuns } from '../pipeline/assembled.fixture';
import type { EngineToServer, RpcName, RunId, TriggerId } from '@relay-v3/contract';
import { BlobStore, openProjectDatabase } from '@relay-v3/storage';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, test, vi } from 'vitest';
import { workflow } from '../pipeline/fixture';
import type { TriggerItem } from '../pipeline/triggers';
import { TriggerEngine } from '../pipeline/triggers';
import { EngineSession } from './session';
import { ReminderEngine } from '../pipeline/reminders';
import { ArchitectureService } from '../architecture/service';
import { triggersSource } from './triggers-view';

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

const T0 = Date.UTC(2026, 11, 10, 0, 30);
const settle = () => vi.advanceTimersByTimeAsync(1);
const CHAT = "INSERT INTO sessions (id, agent_name, runner_kind, title, state, created_at, updated_at) VALUES (?, 'Reviewer', 'claude', 'Ship notes', 'idle', 1, 1)";

function engine({ beforeStart, open = openProjectDatabase }: { open?: typeof openProjectDatabase; beforeStart?: (conn: ReturnType<typeof openProjectDatabase>) => void } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'relay-triggers-view-'));
  const conn = open(join(dir, 'project.db'), () => 1);
  vi.useFakeTimers({ now: T0 });
  cleanups.push(() => { vi.useRealTimers(); });
  const blobs = new BlobStore(join(dir, 'blobs'));
  beforeStart?.(conn);
  const architecture = new ArchitectureService({
    conn, blobs, projectDir: dir, repoDir: dir, recordsDir: join(dir, 'records'), readHost: async () => ({ rev: 0, rows: [] }),
    snapshots: () => ({ config: null, workflows: null, quota: null }),
    strictLease: async (work) => work({ leaseId: 'l1', budget: undefined, waitMs: 0 }),
    now: () => T0,
  });
  const sent: EngineToServer[] = [];
  const playbooks = openRuns(conn, T0);
  const triggers = new TriggerEngine({
    conn, playbooks, workflows: () => [workflow('research')], now: () => T0,
    every: () => () => undefined,
  });
  const reminders = new ReminderEngine({ conn, now: () => T0, setTimer: () => () => undefined });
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
  return { conn, blobs, session, triggers, reminders, architecture, sent, rpc, view };
}

test('the triggers view reads again for a trigger write or a run a trigger started, and runs no query for any other run', () => {
  const OURS = randomUUID() as RunId;
  const item = { triggerId: randomUUID() as TriggerId, lastRunId: OURS } as TriggerItem;
  const list = vi.fn(() => [item]);
  const source = triggersSource({ list }, { architecture: () => null, reminders: () => [] });
  const first = source.load();
  expect(source.update(first, new Map([['runs', new Set([randomUUID()])]]))).toBe(first);
  source.update(first, new Map([['runs', new Set([OURS])]]));
  expect(list).toHaveBeenCalledTimes(2);
});

test('the view lists the milestone architecture schedule only while System Architecture is on, and reminders live until cancelled', async () => {
  const e = engine();
  const chat = randomUUID();
  e.conn.prepare(CHAT).run(chat);
  await e.session.receive({ type: 'view.sub', subId: 't', view: { name: 'triggers', projectId: 'p1' } });
  expect(e.view()).toEqual({ name: 'triggers', value: { triggers: [], unreadCount: 0, architectureSchedule: null, reminders: [] } });

  await e.rpc('architecture.act', { op: 'configure', expectedRev: 0, enabled: true, afterMilestone: false });
  const { reminderId } = e.reminders.set(chat, { note: 'Report back', afterSeconds: 60 });
  await settle();
  expect(e.view()).toMatchObject({ value: {
    architectureSchedule: { afterMilestone: false, active: false, lastCompleteRunId: null, upgradeNotice: null },
    reminders: [{ reminderId, sessionId: chat, sessionTitle: 'Ship notes', note: 'Report back', cron: null, dueAt: T0 + 60_000, enabled: true }],
  } });

  await e.rpc('architecture.act', { op: 'configure', expectedRev: T0, enabled: true, afterMilestone: true });
  await settle();
  expect(e.view()).toMatchObject({ value: {
    architectureSchedule: { afterMilestone: true, active: true, lastCompleteRunId: null, upgradeNotice: null },
  } });

  expect(await e.rpc('triggers.cancelReminder', { reminderId })).toEqual({ ok: true });
  await e.rpc('architecture.act', { op: 'configure', expectedRev: T0 + 1, enabled: false, afterMilestone: false });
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
