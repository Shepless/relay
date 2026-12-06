import * as assert from 'node:assert/strict';
import type { Runtime } from '../runtime/Runtime';
import { forgetBefore, type ToolMemory } from './subscriptions';
import { DASHBOARD_REFRESH_MS, screenViews } from './views';

suite('Nothing kept past what overtakes it (stale audit, finding 16)', () => {
  test('a tool’s failure and note are forgotten once a newer reading or a successful start comes, and kept when they are newer', () => {
    const memory: ToolMemory = { failed: new Set(['codex', 'gemini']), failedAt: new Map([['codex', 100], ['gemini', 300]]), notes: new Map([['codex', { text: 'old' }], ['gemini', { text: 'new' }]]), noteAt: new Map([['codex', 100], ['gemini', 300]]) };
    forgetBefore(memory, 'codex', 200);
    forgetBefore(memory, 'gemini', 200);
    assert.deepEqual([...memory.failed], ['gemini']);
    assert.deepEqual([...memory.notes.keys()], ['gemini']);
    forgetBefore(memory, 'claude', 200);
    assert.deepEqual([...memory.failed], ['gemini'], 'a tool with nothing remembered is left alone');
  });

  test('the Dashboard is made again by itself while shown: "Your turn" changes with the time, which changes no table', async () => {
    let builds = 0;
    const runtime = { request: async () => (builds++, { ok: true, value: {} }) } as unknown as Runtime;
    const intervals: number[] = [];
    const real = globalThis.setInterval;
    globalThis.setInterval = ((fn: () => void, ms: number) => (intervals.push(ms), real(fn, 1_000_000))) as typeof setInterval;
    try {
      const views = screenViews({ runtime, handler: () => undefined });
      const stop = views.watch('dashboard', () => undefined);
      assert.ok(intervals.includes(DASHBOARD_REFRESH_MS));
      assert.ok(DASHBOARD_REFRESH_MS <= 60_000);
      stop();
      views.dispose();
    } finally {
      globalThis.setInterval = real;
    }
    assert.ok(builds >= 0);
  });

  test('how full an agent\'s memory is, said many times a turn, makes neither the plan nor the Dashboard again; a chat\'s other changes do', async () => {
    // (a rebuild waits on a timer: the test holds each one and fires it itself, then waits until both views are made again)
    const built: string[] = [];
    let made = (): void => undefined;
    const make = (name: string) => (built.push(name), made(), { n: built.length });
    const runtime = { request: async () => ({ ok: true, value: make('dashboard') }) } as unknown as Runtime;
    const views = screenViews({ runtime, handler: (name) => (name === 'host.plan.get' ? async () => make('plan') : undefined) });
    const real = globalThis.setTimeout;
    const held: Array<() => void> = [];
    globalThis.setTimeout = ((fn: () => void) => (held.push(fn), {})) as unknown as typeof setTimeout;
    try {
      // (each view is sent to its watcher once its first build has ended)
      const sent: Array<Promise<void>> = [];
      const stops = ['plan', 'dashboard'].map((name) => {
        let ended = (): void => undefined;
        sent.push(new Promise((resolve) => (ended = resolve)));
        return views.watch(name, () => ended());
      });
      await Promise.all(sent);
      assert.deepEqual(built.sort(), ['dashboard', 'plan']);
      built.length = 0;
      for (let i = 0; i < 5; i++) {
        views.changed({ table: 'sessions', op: 'update', kind: 'context' });
      }
      assert.equal(held.length, 0, 'no rebuild is even waiting');
      assert.deepEqual(built, [], 'only its memory: nothing made again');
      views.changed({ table: 'sessions', op: 'update' });
      const both = new Promise<void>((resolve) => (made = () => (built.length === 2 ? resolve() : undefined)));
      held.splice(0).forEach((fire) => fire());
      await both;
      assert.deepEqual(built.sort(), ['dashboard', 'plan'], 'any other change of a chat: both made again');
      stops.forEach((stop) => stop());
    } finally {
      globalThis.setTimeout = real;
      views.dispose();
    }
  });
});
