import { afterEach, expect, test, vi } from 'vitest';
import type { ServerToEngine } from '@relay-v3/contract';
import { controlStore } from './fixture';
import { previewHost } from '../previews/fixture';
import type { EngineState } from '../supervisor/lifecycle';
import { Handoffs } from '../supervisor/handoffs';
import { TriggerWake } from './trigger-wake';

const NOW = 1_000_000;

/** Engines whose states are set by hand; a wake makes the project active, or fails when `wakeFails`. */
function engines(states: Record<string, EngineState>, wakeFails = false) {
  const sent: [string, ServerToEngine][] = [];
  const wake = vi.fn(async (projectId: string) => {
    if (wakeFails) throw new Error('cannot start');
    states[projectId] = 'active';
  });
  const state = (id: string) => states[id] ?? 'cold';
  return {
    sent, wake, state,
    wakeDue: async ({ projectId }: { projectId: string }) => {
      if (state(projectId) !== 'cold') return false;
      await wake(projectId);
      return true;
    },
    send: (projectId: string, message: ServerToEngine) => sent.push([projectId, message]) > 0,
  };
}

const wakeOf = (fake: ReturnType<typeof engines>, store = controlStore({ now: NOW })) =>
  new TriggerWake({ engines: fake, exists: (id) => store.projects.get(id) !== undefined, now: () => NOW, persistence: store.triggerHints });

test('a cold project whose schedule is due is woken once per hint, and one not yet due or already running is not', async () => {
  const fake = engines({ 'p-run': 'active' });
  const store = controlStore({ now: NOW });
  store.projects.add({ id: 'p-run', name: 'Running', path: '/projects/run', position: 2 });
  const wakeUp = wakeOf(fake, store);
  wakeUp.hint('p-a', { nextScheduleAt: NOW, hasPreviewTrigger: false });
  wakeUp.hint('p-b', { nextScheduleAt: NOW + 1, hasPreviewTrigger: false });
  wakeUp.hint('p-run', { nextScheduleAt: NOW - 5, hasPreviewTrigger: false });

  expect(await wakeUp.sweep()).toEqual(['p-a']);
  expect(await wakeUp.sweep()).toEqual([]);
  expect(fake.wake.mock.calls).toEqual([['p-a']]);
});

test('a project that cannot start keeps its schedule for retry; a removed project is forgotten', async () => {
  const store = controlStore({ now: 1 });
  const states: Record<string, EngineState> = {};
  const fake = engines(states, true);
  const wakeUp = wakeOf(fake, store);
  const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  wakeUp.hint('p-a', { nextScheduleAt: NOW - 1, hasPreviewTrigger: false });
  wakeUp.hint('p-gone', { nextScheduleAt: NOW - 1, hasPreviewTrigger: true });

  expect(await wakeUp.sweep()).toEqual([]);
  expect(await wakeUp.sweep()).toEqual([]);
  expect(fake.wake.mock.calls).toEqual([['p-a'], ['p-a']]);
  expect(error).toHaveBeenCalledTimes(2);
  error.mockRestore();
  expect(store.triggerHints.list().get('p-a')).toEqual({ nextScheduleAt: NOW - 1, hasPreviewTrigger: false });

  // `p-gone` was never registered: a failed preview of it wakes nothing
  wakeUp.unhealthy('p-gone', 'web failed');
  expect(fake.wake).toHaveBeenCalledTimes(2);
});

test('a hint the engine sends while its wake is under way is kept, not cleared by the wake that finished', async () => {
  const store = controlStore({ now: 1 });
  const states: Record<string, EngineState> = {};
  const fake = engines(states);
  const wakeUp = wakeOf(fake, store);
  fake.wake.mockImplementationOnce(async (projectId: string) => {
    states[projectId] = 'active';
    wakeUp.hint(projectId, { nextScheduleAt: NOW + 60_000, hasPreviewTrigger: true });
  });
  wakeUp.hint('p-a', { nextScheduleAt: NOW - 1, hasPreviewTrigger: false });

  expect(await wakeUp.sweep()).toEqual(['p-a']);
  expect(store.triggerHints.list()).toEqual(new Map([['p-a', { nextScheduleAt: NOW + 60_000, hasPreviewTrigger: true }]]));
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
  await fake.wake.mock.results[0]!.value;
  expect(fake.sent).toHaveLength(2);
  expect(fake.wake.mock.calls).toEqual([['p-b']]);
  expect(fake.sent[1]).toEqual(['p-b', { type: 'event.internal', event: 'preview_unhealthy', detail: 'web failed', at: NOW }]);
});

test('restart pages tied schedules and old crashes past running engines without clearing either on wake', async () => {
  const store = controlStore({ now: NOW });
  const before = wakeOf(engines({}), store);
  before.hint('p-b', { nextScheduleAt: NOW + 10, hasPreviewTrigger: true });
  const ids = Array.from({ length: 70 }, (_, i) => `due-${i}`);
  for (const [i, id] of ids.entries()) {
    store.projects.add({ id, name: id, path: `/projects/${id}`, position: i + 2 });
    if (i % 2) store.triggerHints.starting(id, NOW - 1);
    else before.hint(id, { nextScheduleAt: NOW - 1, hasPreviewTrigger: false });
  }
  const fake = engines({});
  const after = wakeOf(fake, store);
  const first = after.sweep();
  expect(after.sweep()).toBe(first);
  expect(await first).toEqual(ids.slice(0, 32));
  expect(await after.sweep()).toEqual(ids.slice(32, 64));
  expect(await after.sweep()).toEqual(ids.slice(64));
  expect(await after.sweep()).toEqual([]);
  expect(store.triggerHints.get('due-0')?.nextScheduleAt).toBe(NOW - 1);
  expect(store.triggerHints.get('due-1')?.generation).toEqual(expect.any(Number));

  after.unhealthy('p-b', 'web failed');
  await fake.wake.mock.results.at(-1)!.value;
  expect(fake.sent).toEqual([['p-b', { type: 'event.internal', event: 'preview_unhealthy', detail: 'web failed', at: NOW }]]);
});

let host: Awaited<ReturnType<typeof previewHost>> | undefined;
afterEach(async () => {
  await host?.close();
  host = undefined;
});

test('a preview turning failed is reported once, by the active check or a start that fails, and not again while it stays failed', async () => {
  const fake = engines({ 'p-a': 'active' });
  host = await previewHost((projectId, detail) => wake.unhealthy(projectId, detail));
  const { manager, store, sidecar, clock } = host;
  const wake = wakeOf(fake, store);
  await manager.control('p-a', { action: 'start' });
  await manager.checkActive();
  expect(fake.sent).toEqual([]);

  sidecar.failing.add('p-a');
  await Promise.all([manager.checkActive(), manager.checkActive()]);
  expect(store.previews.get('p-a')).toMatchObject({ state: 'failed' });
  expect(fake.sent).toEqual([['p-a', { type: 'event.internal', event: 'preview_unhealthy', detail: 'web failed', at: NOW }]]);

  await manager.checkActive();
  await manager.status('p-a');
  expect(fake.sent).toHaveLength(1);

  // The live notification cannot acknowledge the durable page. Lose its first ACK and replay the same occurrence.
  const sequence = store.previews.failed()[0]!.failureOccurrence;
  const handoffs = new Handoffs({ pending: store.pendingHandoffs, engines: fake, diagnose: vi.fn() });
  const page = ['p-a', { type: 'handoff.previews', failures: [{ sequence, occurredAt: clock.now, detail: 'web failed' }] }];
  await handoffs.sweep();
  expect(fake.sent[1]).toEqual(page);
  clock.now += 30_000;
  await handoffs.sweep();
  expect(fake.sent[2]).toEqual(page);
  handoffs.receiveHandoff('p-a', { type: 'handoff.previewsAck', through: sequence });
  clock.now += 60_000;
  await handoffs.sweep();
  expect(fake.sent).toHaveLength(3);
});
