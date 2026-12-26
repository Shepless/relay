import type { SliceId } from '@relay-v3/contract';
import { expect, test } from 'vitest';
import { attemptFor, PROMOTE_WARNING, promotionOf, type QuickTask } from './quick-task-state';

test('quick-composer-start: a retry keeps its request key, and an edit takes a new one', () => {
  let n = 0;
  const mint = () => `key-${(n += 1)}`;
  expect(attemptFor(null, '  ', 'a.ts', mint)).toBeNull();
  const first = attemptFor(null, ' Fix the typo ', 'src/a.ts, docs/My File.md\n', mint);
  expect(first).toEqual({ target: 'quick', intent: 'Fix the typo', fileHints: ['src/a.ts', 'docs/My File.md'], requestKey: 'key-1' });
  expect(attemptFor(first, 'Fix the typo', 'src/a.ts,docs/My File.md', mint)?.requestKey).toBe('key-1');
  expect(attemptFor(first, 'Fix the typos', 'src/a.ts, docs/My File.md', mint)?.requestKey).toBe('key-2');
  expect(attemptFor(first, 'Fix the typo', '', mint)).toEqual({ target: 'quick', intent: 'Fix the typo', requestKey: 'key-3' });
});

const task = (over: Partial<QuickTask>): QuickTask => ({
  sliceId: 's1' as SliceId, title: 'Fix', intent: 'Fix', state: 'planned', hold: null, nextRetryAt: null, currentStep: null, workflowSlug: 'quick',
  queuedSeq: null, updatedAt: 1, revision: 4, deliveryBranch: null, prNumber: null, prUrl: null, prState: null, landedBranch: null, releaseId: null, ...over,
});

test('promote-ui-warning: only a queued, building or held task is stopped, and a finished one is not offered', () => {
  const stopped = { input: { sliceId: 's1', revision: 4, stopIfActive: true }, warning: PROMOTE_WARNING };
  expect(promotionOf(task({ state: 'active' }))).toEqual(stopped);
  expect(promotionOf(task({ state: 'queued' }))).toEqual(stopped);
  expect(promotionOf(task({ hold: { code: 'stopped', reason: 'Stopped', since: 1 } }))).toEqual(stopped);
  expect(promotionOf(task({}))).toEqual({ input: { sliceId: 's1', revision: 4 }, warning: null });
  expect(promotionOf(task({ state: 'completed' }))).toBeNull();
});
