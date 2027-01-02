// @vitest-environment jsdom
import { afterEach, expect, test, vi } from 'vitest';
import type { Draft } from './diff-state';
import { enqueueLeadDiffHandoff, pendingDiffComments, setPendingDiffComments } from './lead-handoff';

const draft = (id: string): Draft => ({ id, path: 'src/a.ts', side: 'new', from: 84, to: 85, text: 'why?' });

afterEach(() => {
  setPendingDiffComments('p1', []);
  setPendingDiffComments('p2', []);
  window.location.hash = '';
});

test('enqueueing keeps the comments for that project only and opens its Lead Chat without sending anything', () => {
  enqueueLeadDiffHandoff('p1', [draft('a'), draft('b')]);
  expect(window.location.hash).toBe('#/p/p1/lead');
  expect(pendingDiffComments('p1').map((each) => each.id)).toEqual(['a', 'b']);
  expect(pendingDiffComments('p2')).toEqual([]);
  expect(sessionStorage.getItem('relay:lead-diff-handoff:p1')).toContain('"why?"');
});

test('a second handoff adds to the chips still waiting, skipping a comment already there', () => {
  enqueueLeadDiffHandoff('p1', [draft('a')]);
  enqueueLeadDiffHandoff('p1', [draft('a'), draft('b')]);
  expect(pendingDiffComments('p1').map((each) => each.id)).toEqual(['a', 'b']);
});

test('comments left unsent are kept however long they wait, and setting none empties the wait', () => {
  vi.useFakeTimers();
  setPendingDiffComments('p1', [draft('a')]);
  vi.advanceTimersByTime(24 * 60 * 60_000);
  expect(pendingDiffComments('p1')).toHaveLength(1);
  vi.useRealTimers();
  setPendingDiffComments('p1', []);
  expect(pendingDiffComments('p1')).toEqual([]);
  expect(sessionStorage.getItem('relay:lead-diff-handoff:p1')).toBeNull();
});
