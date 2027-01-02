// @vitest-environment jsdom
import { act } from 'react';
import { afterEach, expect, test, vi } from 'vitest';
import { pageRoot, unmountPages } from '../transport/fake-wire';
import { ChatSearchBar } from './ChatSearchBar';

afterEach(() => { unmountPages(); vi.useRealTimers(); });

const match = (ordinal: number) => ({ itemId: ordinal, ordinal, turnId: 1, kind: 'user_message' as const, at: 1, snippet: `match ${ordinal}` });

test('chat search loads the older matches past the first page, and keeps the whole total', async () => {
  vi.useFakeTimers();
  const search = vi.fn((_query: string, before?: number) => Promise.resolve({ total: 3, matches: before === undefined ? [match(9), match(8)] : [match(2)] }));
  const root = pageRoot();
  act(() => root.render(<ChatSearchBar search={search} focus={0} onJump={() => undefined} onClose={() => undefined} />));
  const input = document.querySelector<HTMLInputElement>('input')!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, 'match');
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await act(() => vi.advanceTimersByTimeAsync(200));
  const more = () => Array.from(document.querySelectorAll('button')).find((each) => each.textContent?.startsWith('Load more'));
  expect(more()?.textContent).toBe('Load more (2 of 3)');
  await act(async () => more()!.click());
  expect(search).toHaveBeenLastCalledWith('match', 8);
  expect(document.querySelectorAll('[aria-label="Matches"] li')).toHaveLength(3);
  expect(more()).toBeUndefined();
});
