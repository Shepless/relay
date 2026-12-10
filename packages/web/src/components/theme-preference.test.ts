import { expect, test } from 'vitest';
import { RpcFailure } from '../transport/rpc';
import { ThemePreference, type ThemeTarget } from './theme-preference';

/** A theme on a fake root, storage and server: each RPC waits until the test answers it with `answer(index, ...)`. */
function preference() {
  const root = { dataset: {} } as unknown as HTMLElement;
  const kept = new Map<string, string>();
  const calls: [string, unknown][] = [];
  const replies: { resolve(value: unknown): void; reject(error: Error): void }[] = [];
  const call = (name: string, input: unknown) => (calls.push([name, input]), new Promise((resolve, reject) => replies.push({ resolve, reject })));
  const storage = { getItem: (key: string) => kept.get(key) ?? null, setItem: (key: string, value: string) => void kept.set(key, value) };
  const theme = new ThemePreference({ root, storage, rpc: { call } as unknown as ThemeTarget['rpc'] });
  const shown = () => ({ store: theme.theme.get(), html: { ...root.dataset }, kept: JSON.parse(kept.get('relay.theme') ?? '{}') as unknown });
  return { theme, calls, replies, shown };
}

const everywhere = (theme: object) => ({ store: theme, html: theme, kept: theme });

test('a chosen tint or highlight shows at once and both are saved together; a failed save rolls back to the last confirmed theme', async () => {
  const { theme, calls, replies, shown } = preference();
  expect(shown().html).toEqual({ tint: 'original', highlight: 'tint' });

  const carbon = theme.choose({ tint: 'carbon', highlight: 'tint' });
  replies[0]?.resolve({ ok: true });
  await carbon;
  expect(calls).toEqual([['global.settings.set', { changes: { theme: 'carbon', highlight: 'tint' } }]]);

  // Two choices in flight, a tint and then a highlight: an earlier failure leaves the later choice showing,
  // and the latest failure puts back the theme the server last confirmed.
  const midnight = theme.choose({ tint: 'midnight', highlight: 'tint' });
  const rose = theme.choose({ tint: 'midnight', highlight: 'rose' });
  expect(shown()).toEqual(everywhere({ tint: 'midnight', highlight: 'rose' }));
  expect(calls[2]).toEqual(['global.settings.set', { changes: { theme: 'midnight', highlight: 'rose' } }]);
  replies[1]?.reject(new RpcFailure('failed', 'disk full'));
  await expect(midnight).rejects.toThrow('disk full');
  expect(shown().store).toEqual({ tint: 'midnight', highlight: 'rose' });
  replies[2]?.reject(new RpcFailure('failed', 'disk full'));
  await expect(rose).rejects.toThrow('disk full');
  expect(shown()).toEqual(everywhere({ tint: 'carbon', highlight: 'tint' }));
});

test("the server's saved tint and highlight replace this device's after mount, a late reply never overrides a choice, but is what that choice's failed save rolls back to", async () => {
  const fresh = preference();
  const loading = fresh.theme.loadFromServer();
  fresh.replies[0]?.resolve({ settings: { theme: 'carbon', highlight: 'amber' } });
  await loading;
  expect(fresh.shown()).toEqual(everywhere({ tint: 'carbon', highlight: 'amber' }));

  const racing = preference();
  const slow = racing.theme.loadFromServer();
  const midnight = racing.theme.choose({ tint: 'midnight', highlight: 'tint' });
  racing.replies[0]?.resolve({ settings: { theme: 'carbon', highlight: 'amber' } });
  await slow;
  expect(racing.shown().store).toEqual({ tint: 'midnight', highlight: 'tint' });

  // That choice then fails to save: what the server answered comes back, not what this device remembered.
  racing.replies[1]?.reject(new RpcFailure('failed', 'disk full'));
  await expect(midnight).rejects.toThrow('disk full');
  expect(racing.shown()).toEqual(everywhere({ tint: 'carbon', highlight: 'amber' }));
});
