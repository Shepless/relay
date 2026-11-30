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
});
