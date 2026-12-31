import type { EngineToServer, InboxHead } from '@relay-v3/contract';
import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { controlStore, testGovernor } from '../control/fixture';
import { globalInbox } from '../control/inbox-head';
import { EngineSupervisor, LeaseArbiter, type EngineChild } from '../index';

beforeEach(() => void vi.useFakeTimers({ now: 5_000 }));
afterEach(() => void vi.useRealTimers());

/** A forked engine stand-in: `exit` is its process ending, `close` its channel closing, which can come before or after. */
function fakeChild() {
  const emitter = new EventEmitter();
  const exit = (): void => void emitter.emit('exit', 1, null);
  const close = (): void => {
    Object.assign(child, { connected: false, channel: null });
    emitter.emit('disconnect');
  };
  const child = Object.assign(emitter, { connected: true, channel: {}, send: () => true, kill: () => (exit(), true), disconnect: () => close() });
  return { child: child as unknown as EngineChild, exit, close, say: (message: EngineToServer) => void emitter.emit('message', message) };
}

function host() {
  const store = controlStore({ now: 1_000 });
  const spawned: ReturnType<typeof fakeChild>[] = [];
  const leases = new LeaseArbiter(store, { governor: testGovernor().governor, ttlMs: 60_000, send: () => true, now: () => 1_000 });
  const supervisor = new EngineSupervisor({
    store, leases, route: () => undefined, catalog: () => [], subscriptions: () => [],
    spawn: () => {
      const engine = fakeChild();
      spawned.push(engine);
      return engine.child;
    },
  });
  const start = async () => {
    const held = supervisor.hold('p-a');
    const engine = spawned.at(-1)!;
    engine.say({ type: 'lifecycle.ready', version: '3.0.0' });
    await held;
    return engine;
  };
  return { store, supervisor, spawned, start };
}

const head: InboxHead = {
  items: [{
    kind: 'question', entityId: '7', occurrence: '40', title: 'Which colour?', subtitle: 'Worktree', occurredAt: 40, ordinal: 32, paired: true,
    readAt: null, snoozedUntil: null, sessionId: '00000000-0000-4000-8000-000000000001' as never, priority: 'high', badge: 'Question', canDismiss: false, canSnooze: true,
    alertKey: 'highQuestion', actions: [{ verb: 'answer', label: 'Answer' }],
  }],
  counts: { high: 1 },
};

test('a reported head preserves the message position and worktree origin until the next report replaces it', async () => {
  const { store, start } = host();
  const engine = await start();

  engine.say({ type: 'sync.inbox', head });
  const item = Object.fromEntries(Object.entries(head.items[0]!).filter(([field]) => field !== 'snoozedUntil'));
  expect(globalInbox(store.inboxHead, 5_000).projects).toEqual([{ projectId: 'p-a', syncedAt: 5_000, stale: false, counts: head.counts, items: [item] }]);

  engine.say({ type: 'sync.inbox', head: { items: [], counts: { high: 0 } } });
  expect(globalInbox(store.inboxHead, 5_000).projects[0]?.items).toEqual([]);
});

test('a crash marks the head stale without restarting an engine that only waits on the owner, until the next report', async () => {
  const { store, supervisor, spawned, start } = host();
  const stale = () => store.inboxHead.listAll(Date.now())[0]?.stale;
  const engine = await start();
  engine.say({ type: 'sync.summary', summary: { title: '', active: 0, queued: 0, releaseReady: 0, updatedAt: 5_000 } });
  engine.say({ type: 'sync.inbox', head });

  engine.exit();
  engine.say({ type: 'sync.inbox', head }); // still queued when the process died
  expect(stale()).toBe(true);
  await vi.advanceTimersByTimeAsync(120_000);
  expect(spawned).toHaveLength(1);

  const next = await start();
  next.say({ type: 'sync.inbox', head });
  expect(stale()).toBe(false);
  engine.say({ type: 'sync.inbox', head: { items: [], counts: { high: 0 } } });
  expect(store.inboxHead.listAll(Date.now())[0]).toMatchObject({ stale: false, counts: head.counts, items: [{ entityId: '7' }] });

  // a stop the server asked for is not a crash
  const stopped = supervisor.stop('p-a');
  next.close();
  next.exit();
  await stopped;
  expect(stale()).toBe(false);
});

test('a drained engine\'s final head, still queued when its exit is seen, is stored before the stop resolves', async () => {
  const { store, supervisor, start } = host();
  const engine = await start();
  engine.say({ type: 'sync.inbox', head: { items: [], counts: { high: 0 } } });

  const atStop = supervisor.stop('p-a').then(() => store.inboxHead.listAll(Date.now())[0]);
  engine.exit();
  await vi.advanceTimersByTimeAsync(0);
  expect(supervisor.state('p-a')).toBe('draining');
  engine.say({ type: 'sync.inbox', head });
  engine.close();

  expect(await atStop).toMatchObject({ stale: false, counts: head.counts, items: [{ entityId: '7' }] });
  expect(supervisor.state('p-a')).toBe('cold');
});

test('a drained engine whose channel never closes still stops, its head marked stale', async () => {
  const { store, supervisor, start } = host();
  const engine = await start();
  engine.say({ type: 'sync.inbox', head });

  const stopped = supervisor.stop('p-a');
  engine.exit();
  await vi.advanceTimersByTimeAsync(5_000);
  await stopped;
  expect(supervisor.state('p-a')).toBe('cold');
  expect(store.inboxHead.listAll(Date.now())[0]?.stale).toBe(true);
});
