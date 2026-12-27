import type { EngineToServer, GlobalInbox, ServerToast } from '@relay-v3/contract';
import { PARITY_HEADS, PARITY_HIGH, PARITY_NOW, PARITY_VIEW } from '@relay-v3/contract/testing';
import { expect, test } from 'vitest';
import { EventEmitter } from 'node:events';
import { controlStore, testGovernor } from '../control/fixture';
import { HostInbox, type InboxAlert } from '../control/host-inbox';
import { NotificationService } from '../http/notifications';
import { EngineSupervisor, LeaseArbiter, type EngineChild } from '../index';
import { systemViews } from '../ws/system-views';

/** A forked engine stand-in that only talks. */
function fakeChild() {
  const emitter = new EventEmitter();
  const child = Object.assign(emitter, { connected: true, channel: {}, send: () => true, kill: () => true, disconnect: () => undefined });
  return { child: child as unknown as EngineChild, say: (message: EngineToServer) => void emitter.emit('message', message) };
}

test('two projects\' reports and the host\'s own faults serve one view, and alert exactly its High items, once each', async () => {
  const store = controlStore({ now: PARITY_NOW });
  const hostInbox = new HostInbox({ store, now: () => PARITY_NOW });
  const toasts: ServerToast[] = [];
  const notifications = new NotificationService({
    settings: () => store.settings.get(), isWatched: () => false, push: { dispatch: async () => undefined as never }, onToast: (toast) => void toasts.push(toast),
  });
  const alerts: InboxAlert[] = [];
  const alert = (due: readonly InboxAlert[]) => void alerts.push(...due);
  const engines: ReturnType<typeof fakeChild>[] = [];
  const supervisor = new EngineSupervisor({
    store, leases: new LeaseArbiter(store, { governor: testGovernor().governor, ttlMs: 60_000, send: () => true, now: () => PARITY_NOW }),
    route: () => undefined, catalog: () => [], subscriptions: () => [],
    spawn: () => {
      const engine = fakeChild();
      engines.push(engine);
      return engine.child;
    },
    receiveHead: (projectId, head) => alert(hostInbox.receiveHead(projectId, head)),
  });
  const wake = async (projectId: string) => {
    const held = supervisor.hold(projectId);
    const engine = engines.at(-1)!;
    engine.say({ type: 'lifecycle.ready', version: '3.0.0' });
    await held;
    return engine;
  };
  // a project's first head is only the starting point
  const woken = { 'p-a': await wake('p-a'), 'p-b': await wake('p-b') };
  for (const engine of Object.values(woken)) engine.say({ type: 'sync.inbox', head: { items: [], counts: { high: 0 } } });

  store.subscriptions.save(store.subscriptions.builtIn('claude')!);
  for (const signedIn of [true, false]) store.subscriptions.replaceQuotaWindows('claude', [], PARITY_NOW, signedIn);
  store.previews.save({ projectId: 'p-a', state: 'failed', url: null, pinned: false, config: null, lastActiveAt: 900 });
  alert(hostInbox.sweep());
  for (const [projectId, engine] of Object.entries(woken)) engine.say({ type: 'sync.inbox', head: PARITY_HEADS[projectId as keyof typeof woken] });
  alert(hostInbox.sweep());

  const read = systemViews(store, () => 'cold', undefined, undefined, () => PARITY_NOW, hostInbox);
  expect((read('globalInbox') as { value: GlobalInbox }).value).toEqual(PARITY_VIEW);

  for (const { projectId, item } of alerts) await notifications.alert(projectId, item);
  const listed = [...PARITY_VIEW.host!.items, ...PARITY_VIEW.projects.flatMap(({ projectId, items }) => items.map((item) => ({ projectId, item })))];
  const high = listed.filter(({ item }) => item.priority === 'high').map(({ projectId, item }) => `${projectId ?? 'host'}:${item.kind}:${item.entityId}:${item.occurrence}`);
  expect(high).toHaveLength(Object.values(PARITY_HIGH).reduce((total, count) => total + count, 0));
  expect(toasts.map((toast) => toast.id).sort()).toEqual(high.sort());
});
