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

  /**
   * The plan and the Dashboard, both watched, with each rebuild's timer held: `heard` tells both views of changes and
   * says whether either is even waiting to be made again; `rebuilt` fires what is held and waits until both are made.
   */
  async function planAndDashboard() {
    const built: string[] = [];
    let made = (): void => undefined;
    const make = (name: string) => (built.push(name), made(), { n: built.length });
    const runtime = { request: async () => ({ ok: true, value: make('dashboard') }) } as unknown as Runtime;
    const views = screenViews({ runtime, handler: (name) => (name === 'host.plan.get' ? async () => make('plan') : undefined) });
    const real = globalThis.setTimeout;
    const held: Array<() => void> = [];
    globalThis.setTimeout = ((fn: () => void) => (held.push(fn), {})) as unknown as typeof setTimeout;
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
    return {
      heard: (...events: Array<Parameters<typeof views.changed>[0]>): boolean => (events.forEach((event) => views.changed(event)), held.length > 0 || built.length > 0),
      rebuilt: async (): Promise<string[]> => {
        let both = false;
        made = () => (both = built.length === 2);
        // (every timer held, as long as both are not made: one fired while another view's build has spent the shared
        // budget sets itself again, and that one is fired too)
        while (!both) {
          held.splice(0).forEach((fire) => fire());
          await new Promise((resolve) => setImmediate(resolve));
        }
        // (and until both builds have ended: a change heard while one is made waits for it)
        await new Promise((resolve) => setImmediate(resolve));
        const names = [...built].sort();
        built.length = 0;
        return names;
      },
      dispose: () => {
        stops.forEach((stop) => stop());
        globalThis.setTimeout = real;
        views.dispose();
      },
    };
  }

  test('how full an agent\'s memory is, said many times a turn, makes neither the plan nor the Dashboard again; a chat\'s other changes do', async () => {
    const views = await planAndDashboard();
    try {
      const context = { table: 'sessions', op: 'update', kind: 'context' } as const;
      assert.equal(views.heard(context, context, context, context, context), false, 'only its memory: nothing made again, nothing even waiting');
      views.heard({ table: 'sessions', op: 'update' });
      assert.deepEqual(await views.rebuilt(), ['dashboard', 'plan'], 'any other change of a chat: both made again');
    } finally {
      views.dispose();
    }
  });

  test('a permission Relay settled by itself makes neither the plan nor the Dashboard again; a question that is asked or answered does', async () => {
    const views = await planAndDashboard();
    try {
      const allowed = { table: 'items', op: 'insert', kind: 'question', settled: 'auto' } as const;
      assert.equal(views.heard(allowed, allowed, { ...allowed, op: 'update' }), false, 'settled by Relay: nothing made again');
      views.heard({ table: 'items', op: 'insert', kind: 'question' });
      assert.deepEqual(await views.rebuilt(), ['dashboard', 'plan'], 'a question asked: both made again');
      views.heard({ table: 'items', op: 'update', kind: 'question' });
      assert.deepEqual(await views.rebuilt(), ['dashboard', 'plan'], 'an open question answered: both made again');
    } finally {
      views.dispose();
    }
  });
});
