import type { EngineToServer, GlobalInbox, InboxHead, ServerToEngine } from '@relay-v3/contract';
import { openGlobalStore, snoozeTimer } from '@relay-v3/storage';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, onTestFinished, expect, test, vi } from 'vitest';
import { testGovernor } from '../control/fixture';
import { HostInbox, type InboxAlert } from '../control/host-inbox';
import { storeInboxHead } from '../control/inbox-head';
import { TriggerWake } from '../control/trigger-wake';
import { EngineSupervisor, LeaseArbiter, type EngineChild } from '../index';
import { Multiplexer } from '../ws/multiplexer';
import { systemViews } from '../ws/system-views';

beforeEach(() => void vi.useFakeTimers({ now: 1_000 }));
afterEach(() => void vi.useRealTimers());

const PROJECTS = Array.from({ length: 20 }, (_, at) => `p-${String(at).padStart(2, '0')}`);
const [WARM, COLD] = [PROJECTS.slice(0, 4), PROJECTS.slice(4)];

/** A forked engine stand-in that exits cleanly when asked to drain; `crash` ends it unasked. */
function fakeChild() {
  const emitter = new EventEmitter();
  const exit = (code: number): void => {
    Object.assign(child, { connected: false, channel: null });
    emitter.emit('exit', code, null);
  };
  const send = (message: ServerToEngine): boolean => {
    if (message.type === 'lifecycle.drain') exit(0);
    return true;
  };
  const child = Object.assign(emitter, { connected: true, channel: {} as object | null, send, kill: () => (exit(1), true), disconnect: () => undefined });
  return { child: child as unknown as EngineChild, crash: () => exit(1), say: (message: EngineToServer) => void emitter.emit('message', message) };
}

/** A head of `count` open questions, the newest last. */
function questions(count: number, snoozedUntil: number | null = null): InboxHead {
  const items = Array.from({ length: count }, (_, at) => ({
    kind: 'question' as const, entityId: String(at + 1), occurrence: '1', title: `Q${at + 1}`, subtitle: 'Lead',
    occurredAt: at + 1, readAt: null, snoozedUntil, priority: 'high' as const, badge: 'Question', canDismiss: false, canSnooze: true,
    alertKey: 'highQuestion' as const, actions: [{ verb: 'answer' as const, label: 'Answer' }],
  }));
  return { items, counts: { high: snoozedUntil === null ? count : 0 } };
}

/** The server's Inbox path over 20 registered projects, wired as `main.ts` wires it, with one socket following the view. */
function host() {
  const dir = mkdtempSync(join(tmpdir(), 'inbox-scale-'));
  const { store, conn } = openGlobalStore(join(dir, 'global.db'));
  onTestFinished(() => {
    conn.db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  PROJECTS.forEach((id, position) => store.projects.add({ id, name: id, path: `/projects/${id}`, position }));
  const engines = new Map<string, ReturnType<typeof fakeChild>>();
  const spawn = vi.fn(({ id }: { id: string }) => {
    const engine = fakeChild();
    engines.set(id, engine);
    return engine.child;
  });
  const leases = new LeaseArbiter(store, { governor: testGovernor().governor, ttlMs: 60_000, send: () => true, now: Date.now });
  const hostInbox = new HostInbox({ store });
  const alerts: InboxAlert[] = [];
  const supervisor = new EngineSupervisor({
    store, leases, spawn, route: () => undefined, catalog: () => [], subscriptions: () => [],
    receiveHead: (projectId, head) => void alerts.push(...hostInbox.receiveHead(projectId, head)),
  });
  const wake = async (projectId: string) => {
    const held = supervisor.hold(projectId);
    const engine = engines.get(projectId)!;
    engine.say({ type: 'lifecycle.ready', version: '3.0.0' });
    await held;
    return engine;
  };
  const follow = () => {
    const mux = new Multiplexer({
      global: {}, engines: supervisor, project: { rpcs: {}, views: {}, streams: {} },
      readView: systemViews(store, (projectId) => supervisor.state(projectId)),
    });
    const timer = snoozeTimer(hostInbox, () => {
      alerts.push(...hostInbox.sweep());
      mux.changed('globalInbox');
    });
    conn.onChange(({ table }) => {
      if (table !== 'inbox_head' && table !== 'inbox_head_meta') return;
      timer.arm();
      mux.changed('globalInbox');
    });
    timer.arm();
    const got: { view: { value: GlobalInbox } }[] = [];
    mux.connect({ isLocal: true, send: (text) => void got.push(JSON.parse(text) as (typeof got)[number]), close: () => undefined })
      .message(JSON.stringify({ type: 'view.sub', subId: 'i', view: { name: 'globalInbox' } }));
    return { close: timer.close, project: (id: string) => got.at(-1)?.view.value.projects.find((head) => head.projectId === id), all: () => got.at(-1)!.view.value.projects };
  };
  return { store, supervisor, spawn, wake, follow, alerts, engines };
}

test('the global Inbox over 20 projects wakes no sleeping engine and lists each one bounded, newest first', async () => {
  const { store, supervisor, spawn, wake, follow } = host();
  for (const id of COLD) storeInboxHead(store.inboxHead, id, questions(3), Date.now());
  for (const id of WARM) (await wake(id)).say({ type: 'sync.inbox', head: questions(50) });
  // High items have their own, larger cap, so all 60 are kept
  storeInboxHead(store.inboxHead, COLD[0]!, questions(60), Date.now());

  const view = follow();
  await vi.advanceTimersByTimeAsync(0);

  expect(view.all().map((head) => head.projectId).sort()).toEqual(PROJECTS);
  expect(spawn).toHaveBeenCalledTimes(WARM.length);
  expect(COLD.filter((id) => supervisor.state(id) !== 'cold')).toEqual([]);
  expect(view.project(COLD[0]!)).toMatchObject({ counts: { high: 60 } });
  expect(view.project(COLD[0]!)!.items.map((item) => item.title)).toEqual(Array.from({ length: 60 }, (_, at) => `Q${60 - at}`));
  expect(view.project(COLD[1]!)!.items.map((item) => item.title)).toEqual(['Q3', 'Q2', 'Q1']);
  view.close();
});

test('a snoozed question in each of 20 sleeping projects resurfaces and alerts once when due, waking no engine', async () => {
  const { store, supervisor, spawn, wake, follow, alerts } = host();
  for (const id of PROJECTS.slice(1)) storeInboxHead(store.inboxHead, id, questions(1, 3_600_000), Date.now());
  const view = follow();
  (await wake('p-00')).say({ type: 'sync.inbox', head: questions(0) });
  (await wake('p-00')).say({ type: 'sync.inbox', head: questions(1, 3_600_000) });
  await supervisor.stop('p-00');
  await vi.advanceTimersByTimeAsync(0);
  expect(view.project('p-00')).toMatchObject({ stale: false, counts: { high: 0 }, items: [] });
  expect(alerts).toEqual([]);

  await vi.advanceTimersByTimeAsync(3_600_000 - Date.now());

  expect(view.all().map((head) => [head.counts.high, head.items.length])).toEqual(PROJECTS.map(() => [1, 1]));
  expect(alerts.map((alert) => alert.projectId).sort()).toEqual(PROJECTS);
  expect(new HostInbox({ store }).sweep()).toEqual([]);
  expect(PROJECTS.filter((id) => supervisor.state(id) !== 'cold')).toEqual([]);
  expect(spawn).toHaveBeenCalledTimes(1);
  view.close();
});

test('a crashed engine that only waits on the owner keeps its stale head until one scheduled recovery', async () => {
  const { store, supervisor, spawn, wake, follow, engines } = host();
  for (const id of COLD) storeInboxHead(store.inboxHead, id, questions(1), Date.now());
  const view = follow();
  const engine = await wake('p-00');
  engine.say({ type: 'sync.summary', summary: { title: '', active: 0, queued: 0, releaseReady: 0, updatedAt: 1_000 } });
  engine.say({ type: 'sync.inbox', head: questions(2) });

  engine.crash();
  await vi.advanceTimersByTimeAsync(10 * 60_000);

  expect(view.project('p-00')).toMatchObject({ stale: true, counts: { high: 2 }, items: [{ title: 'Q2' }, { title: 'Q1' }] });
  expect(view.all().filter((head) => head.stale)).toHaveLength(1);
  expect(supervisor.state('p-00')).toBe('cold');
  expect(spawn).toHaveBeenCalledTimes(1);

  const scheduler = new TriggerWake({
    engines: supervisor, exists: id => store.projects.get(id) !== undefined, now: Date.now, persistence: store.triggerHints,
  });
  const recovery = scheduler.sweep();
  await vi.advanceTimersByTimeAsync(0);
  const recovered = engines.get('p-00')!;
  recovered.say({ type: 'lifecycle.ready', version: '3.0.0' });
  expect(await recovery).toEqual(['p-00']);
  recovered.say({ type: 'sync.inbox', head: questions(1) });
  await vi.advanceTimersByTimeAsync(0);
  expect(view.project('p-00')).toMatchObject({ stale: false, items: [{ title: 'Q1' }] });
  recovered.crash();
  await vi.advanceTimersByTimeAsync(10 * 60_000);
  expect(await scheduler.sweep()).toEqual([]);
  expect(supervisor.state('p-00')).toBe('cold');
  expect(spawn).toHaveBeenCalledTimes(2);
  view.close();
});
