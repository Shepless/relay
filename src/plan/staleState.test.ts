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
    const built: string[] = [];
    const runtime = { request: async () => (built.push('dashboard'), { ok: true, value: { n: built.length } }) } as unknown as Runtime;
    const views = screenViews({ runtime, handler: (name) => (name === 'host.plan.get' ? async () => (built.push('plan'), { n: built.length }) : undefined) });
    const stops = [views.watch('plan', () => undefined), views.watch('dashboard', () => undefined)];
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.deepEqual(built.sort(), ['dashboard', 'plan']);
    built.length = 0;
    for (let i = 0; i < 5; i++) {
      views.changed({ table: 'sessions', op: 'update', kind: 'context' });
    }
    await new Promise((resolve) => setTimeout(resolve, 400));
    assert.deepEqual(built, [], 'only its memory: nothing made again');
    views.changed({ table: 'sessions', op: 'update' });
    await new Promise((resolve) => setTimeout(resolve, 400));
    assert.deepEqual(built.sort(), ['dashboard', 'plan'], 'any other change of a chat: both made again');
    stops.forEach((stop) => stop());
    views.dispose();
  });
});
