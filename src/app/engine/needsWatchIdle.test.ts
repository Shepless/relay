import * as assert from 'node:assert/strict';
import { screenViews } from '../../plan/views';
import { watchNeeds } from './needsWatch';

const ask = { kind: 'answer', text: 'Ship it?', agent: 'Lead', sessionId: 's1', chatId: 'c1', runId: null, questionId: 'q1', gateId: null, options: [] };

/**
 * The engine's count of what needs the owner, with no window open (M19/i1): it is read from the small `needs` view, so
 * the Roadmap and the Dashboard a window shows are not made for it, however much the store changes.
 */
suite('What needs the owner, with no window open', () => {
  test('a burst of store changes builds neither the Plan nor the Dashboard, and the count told is still right', async () => {
    // Given the engine's views with no window shown, and what needs the owner read from its own view
    const made: string[] = [];
    const runtime = { request: async (name: string) => (made.push(name), { ok: true, value: {} }) } as never;
    let dashboard: { needsYou: unknown[] } = { needsYou: [] };
    const views = screenViews({ runtime, handler: (name) => (made.push(name), async () => ({})), productView: () => undefined, needs: () => ({ plan: { milestones: [] }, dashboard }) as never });
    views.setShown(false);
    const counts: number[] = [];
    let told: (n: number) => void = () => undefined;
    const stop = watchNeeds(views, 'argus', { count: (n) => (counts.push(n), told(n)), notify: () => undefined });
    try {
      await new Promise<void>((resolve) => (told = () => resolve()));
      // When a question is asked, in a burst of changes to what the Plan and the Dashboard are read from
      dashboard = { needsYou: [ask] };
      const asked = new Promise<void>((resolve) => (told = (n) => n === 1 && resolve()));
      for (const table of ['slices', 'runs', 'sessions', 'turns', 'gates', 'milestones', 'plan'] as const) {
        views.changed({ table });
      }
      views.changed({ table: 'items', kind: 'question' });
      await asked;
      // Then the count is told as it is, and neither the Plan nor the Dashboard was made
      assert.deepEqual(counts, [0, 1]);
      assert.deepEqual(made, []);
    } finally {
      stop();
      views.dispose();
    }
  });
});
