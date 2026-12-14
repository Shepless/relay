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

test('a chosen tint shows at once and is saved; a failed save rolls back to the last confirmed theme', async () => {
  const { theme, calls, replies, shown } = preference();
  expect(shown().html).toEqual({ tint: 'original', accent: 'violet' });

  const carbon = theme.choose({ tint: 'carbon', accent: 'violet' });
  replies[0]?.resolve({ ok: true });
  await carbon;
  expect(calls).toEqual([['global.settings.set', { changes: { theme: 'carbon' } }]]);

  // Only the part that changed is sent.
  const amber = theme.choose({ tint: 'carbon', accent: 'amber' });
  expect(calls[1]).toEqual(['global.settings.set', { changes: { accent: 'amber' } }]);
  replies[1]?.resolve({ ok: true });
  await amber;
  const violet = theme.choose({ tint: 'carbon', accent: 'violet' });
  replies[2]?.resolve({ ok: true });
  await violet;

  // Two choices in flight: an earlier failure leaves the later choice showing, and the latest failure puts back the
  // theme the server last confirmed.
  const graphite = theme.choose({ tint: 'graphite', accent: 'violet' });
  const original = theme.choose({ tint: 'original', accent: 'violet' });
  expect(shown()).toEqual(everywhere({ tint: 'original', accent: 'violet' }));
  expect(calls[4]).toEqual(['global.settings.set', { changes: { theme: 'original' } }]);
  replies[3]?.reject(new RpcFailure('failed', 'disk full'));
  await expect(graphite).rejects.toThrow('disk full');
  expect(shown().store).toEqual({ tint: 'original', accent: 'violet' });
  replies[4]?.reject(new RpcFailure('failed', 'disk full'));
  await expect(original).rejects.toThrow('disk full');
  expect(shown()).toEqual(everywhere({ tint: 'carbon', accent: 'violet' }));
});

test('overlapping tint and highlight saves settle each axis on its own', async () => {
  // The tint fails while the highlight is saved: only the tint goes back.
  const first = preference();
  const carbon = first.theme.choose({ tint: 'carbon', accent: 'violet' });
  const rose = first.theme.choose({ tint: 'carbon', accent: 'rose' });
  expect(first.calls[1]).toEqual(['global.settings.set', { changes: { accent: 'rose' } }]);
  first.replies[0]?.reject(new RpcFailure('failed', 'disk full'));
  await expect(carbon).rejects.toThrow('disk full');
  first.replies[1]?.resolve({ ok: true });
  await rose;
  expect(first.shown()).toEqual(everywhere({ tint: 'original', accent: 'rose' }));

  // The highlight fails first, then the tint is saved: the saved tint stays shown.
  const second = preference();
  const midnight = second.theme.choose({ tint: 'midnight', accent: 'violet' });
  const amber = second.theme.choose({ tint: 'midnight', accent: 'amber' });
  second.replies[1]?.reject(new RpcFailure('failed', 'disk full'));
  await expect(amber).rejects.toThrow('disk full');
  second.replies[0]?.resolve({ ok: true });
  await midnight;
  expect(second.shown()).toEqual(everywhere({ tint: 'midnight', accent: 'violet' }));

  // A tint confirmed before the server's settings arrive still lets the server's highlight load.
  const third = preference();
  const loading = third.theme.loadFromServer();
  const forest = third.theme.choose({ tint: 'forest', accent: 'violet' });
  third.replies[1]?.resolve({ ok: true });
  await forest;
  third.replies[0]?.resolve({ settings: { theme: 'carbon', accent: 'sky' } });
  await loading;
  expect(third.shown()).toEqual(everywhere({ tint: 'forest', accent: 'sky' }));
});

test("the server's saved tint replaces this device's after mount, a late reply never overrides a choice, but is what that choice's failed save rolls back to", async () => {
  const fresh = preference();
  const loading = fresh.theme.loadFromServer();
  fresh.replies[0]?.resolve({ settings: { theme: 'carbon', accent: 'rose' } });
  await loading;
  expect(fresh.shown()).toEqual(everywhere({ tint: 'carbon', accent: 'rose' }));

  const racing = preference();
  const slow = racing.theme.loadFromServer();
  const graphite = racing.theme.choose({ tint: 'graphite', accent: 'violet' });
  racing.replies[0]?.resolve({ settings: { theme: 'carbon', accent: 'rose' } });
  await slow;
  // The chosen tint stays; the untouched highlight takes the server's value.
  expect(racing.shown().store).toEqual({ tint: 'graphite', accent: 'rose' });

  // That choice then fails to save: what the server answered comes back, not what this device remembered.
  racing.replies[1]?.reject(new RpcFailure('failed', 'disk full'));
  await expect(graphite).rejects.toThrow('disk full');
  expect(racing.shown()).toEqual(everywhere({ tint: 'carbon', accent: 'rose' }));
});

test('a device entry naming an unknown tint or highlight loads the defaults', () => {
  const root = { dataset: {} } as unknown as HTMLElement;
  const storage = { getItem: () => '{"tint":"neon","accent":"teal"}', setItem: () => undefined };
  const theme = new ThemePreference({ root, storage, rpc: { call: () => new Promise(() => undefined) } as unknown as ThemeTarget['rpc'] });
  expect(theme.theme.get()).toEqual({ tint: 'original', accent: 'violet' });
  expect({ ...root.dataset }).toEqual({ tint: 'original', accent: 'violet' });
});

test('a known tint and accent kept on this device load as saved', () => {
  const root = { dataset: {} } as unknown as HTMLElement;
  const storage = { getItem: () => '{"tint":"espresso","accent":"silver"}', setItem: () => undefined };
  const theme = new ThemePreference({ root, storage, rpc: { call: () => new Promise(() => undefined) } as unknown as ThemeTarget['rpc'] });
  expect(theme.theme.get()).toEqual({ tint: 'espresso', accent: 'silver' });
  expect({ ...root.dataset }).toEqual({ tint: 'espresso', accent: 'silver' });
});
