// @vitest-environment jsdom
import { afterEach, expect, test } from 'vitest';
import type { Draft } from './diff-state';
import { enqueueLeadDiffHandoff, HANDOFF_TTL_MS, pendingDiffComments, setPendingDiffComments } from './lead-handoff';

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

test('comments left unsent for more than 15 minutes are dropped, and setting none empties the wait', () => {
  setPendingDiffComments('p1', [draft('a')]);
  expect(pendingDiffComments('p1', Date.now() + HANDOFF_TTL_MS - 1_000)).toHaveLength(1);
  expect(pendingDiffComments('p1', Date.now() + HANDOFF_TTL_MS + 1_000)).toEqual([]);
  expect(sessionStorage.getItem('relay:lead-diff-handoff:p1')).toBeNull();
  setPendingDiffComments('p1', [draft('a')]);
  setPendingDiffComments('p1', []);
  expect(pendingDiffComments('p1')).toEqual([]);
});
