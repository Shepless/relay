import { afterEach, expect, test, vi } from 'vitest';
import type { ServerToEngine } from '@relay-v3/contract';
import { controlStore } from './fixture';
import { previewHost } from '../previews/fixture';
import type { EngineState } from '../supervisor/lifecycle';
import { TriggerWake } from './trigger-wake';

const NOW = 1_000_000;

/** Engines whose states are set by hand; a wake makes the project active, or fails when `wakeFails`. */
function engines(states: Record<string, EngineState>, wakeFails = false) {
  const sent: [string, ServerToEngine][] = [];
  const wake = vi.fn(async (projectId: string) => {
    if (wakeFails) throw new Error('cannot start');
    states[projectId] = 'active';
  });
  return { sent, wake, state: (projectId: string) => states[projectId] ?? 'cold', send: (projectId: string, message: ServerToEngine) => void sent.push([projectId, message]) };
}

const wakeOf = (fake: ReturnType<typeof engines>, known = ['p-a', 'p-b']) =>
  new TriggerWake({ engines: fake, exists: (projectId) => known.includes(projectId), now: () => NOW });

test('a cold project whose schedule is due is woken once per hint, and one not yet due or already running is not', async () => {
  const fake = engines({ 'p-run': 'active' });
  const wakeUp = wakeOf(fake, ['p-a', 'p-b', 'p-run']);
  wakeUp.hint('p-a', { nextScheduleAt: NOW, hasPreviewTrigger: false });
  wakeUp.hint('p-b', { nextScheduleAt: NOW + 1, hasPreviewTrigger: false });
  wakeUp.hint('p-run', { nextScheduleAt: NOW - 5, hasPreviewTrigger: false });

  expect(await wakeUp.sweep()).toEqual(['p-a']);
  expect(await wakeUp.sweep()).toEqual([]);
  expect(fake.wake.mock.calls).toEqual([['p-a']]);
});

test('a project that cannot start is not woken again until its engine reports afresh, and a removed project is forgotten', async () => {
  const fake = engines({}, true);
  const wakeUp = wakeOf(fake, ['p-a']);
  const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  wakeUp.hint('p-a', { nextScheduleAt: NOW - 1, hasPreviewTrigger: false });
  wakeUp.hint('p-gone', { nextScheduleAt: NOW - 1, hasPreviewTrigger: true });

  expect(await wakeUp.sweep()).toEqual(['p-a']);
  expect(await wakeUp.sweep()).toEqual([]);
  wakeUp.hint('p-a', { nextScheduleAt: NOW - 1, hasPreviewTrigger: false });
  expect(await wakeUp.sweep()).toEqual(['p-a']);
  expect(fake.wake.mock.calls).toEqual([['p-a'], ['p-a']]);
  expect(error).toHaveBeenCalledTimes(2);
  error.mockRestore();

  // `p-gone` was dropped by the sweep: a failed preview of it wakes nothing
  wakeUp.unhealthy('p-gone', 'web failed');
  expect(fake.wake).toHaveBeenCalledTimes(2);
});

test('a failed preview goes straight to a running engine, wakes a cold one only when it watches for it, and leaves any other asleep', async () => {
  const fake = engines({ 'p-a': 'active' });
  const wakeUp = wakeOf(fake);
  wakeUp.unhealthy('p-a', 'web failed');
  expect(fake.sent).toEqual([['p-a', { type: 'event.internal', event: 'preview_unhealthy', detail: 'web failed', at: NOW }]]);

  wakeUp.hint('p-b', { nextScheduleAt: null, hasPreviewTrigger: false });
  wakeUp.unhealthy('p-b', 'web failed');
  expect(fake.wake).not.toHaveBeenCalled();

  wakeUp.hint('p-b', { nextScheduleAt: null, hasPreviewTrigger: true });
  wakeUp.unhealthy('p-b', 'web failed');
  await vi.waitFor(() => expect(fake.sent).toHaveLength(2));
  expect(fake.wake.mock.calls).toEqual([['p-b']]);
  expect(fake.sent[1]).toEqual(['p-b', { type: 'event.internal', event: 'preview_unhealthy', detail: 'web failed', at: NOW }]);
});

test('hints held in global.db survive a server restart: a new TriggerWake wakes the due cold project and clears its hint', async () => {
  const store = controlStore({ now: 1 });
  store.projects.add({ id: 'p-c', name: 'C', path: '/projects/c', position: 2 });
  const known = ['p-a', 'p-b', 'p-c'];
  const create = (fake: ReturnType<typeof engines>) =>
    new TriggerWake({ engines: fake, exists: (projectId) => known.includes(projectId), now: () => NOW, persistence: store.triggerHints });

  const before = create(engines({}));
  before.hint('p-a', { nextScheduleAt: NOW - 1, hasPreviewTrigger: false });
  before.hint('p-b', { nextScheduleAt: NOW + 10, hasPreviewTrigger: true });
  before.hint('p-c', { nextScheduleAt: null, hasPreviewTrigger: false });

  const fake = engines({});
  const after = create(fake);
  expect(await after.sweep()).toEqual(['p-a']);
  expect(store.triggerHints.list()).toEqual(new Map([['p-b', { nextScheduleAt: NOW + 10, hasPreviewTrigger: true }]]));

  // a restart after the sweep does not wake it again, and the failed-preview trigger of the other still wakes it
  const again = engines({});
  const third = create(again);
  expect(await third.sweep()).toEqual([]);
  third.unhealthy('p-b', 'web failed');
  await vi.waitFor(() => expect(again.sent).toHaveLength(1));
  expect(again.wake.mock.calls).toEqual([['p-b']]);
});

let host: Awaited<ReturnType<typeof previewHost>> | undefined;
afterEach(async () => {
  await host?.close();
  host = undefined;
});

test('a preview turning failed is reported once, by the active check or a start that fails, and not again while it stays failed', async () => {
  const unhealthy: [string, string][] = [];
  host = await previewHost((projectId, detail) => unhealthy.push([projectId, detail]));
  const { manager, store, sidecar } = host;
  await manager.control('p-a', { action: 'start' });
  await manager.checkActive();
  expect(unhealthy).toEqual([]);

  sidecar.failing.add('p-a');
  await Promise.all([manager.checkActive(), manager.checkActive()]);
  expect(store.previews.get('p-a')).toMatchObject({ state: 'failed' });
  expect(unhealthy).toEqual([['p-a', 'web failed']]);

  await manager.checkActive();
  await manager.status('p-a');
  expect(unhealthy).toHaveLength(1);
});
