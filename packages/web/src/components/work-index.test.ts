import { sliceStatusOf } from '@relay-v3/contract';
import { expect, test } from 'vitest';
import { statusText } from './work-index';

const building = sliceStatusOf({ state: 'active', hold: null, nextRetryAt: null });
const held = (code: 'owner_requested' | 'merge_failed', reason: string) => sliceStatusOf({ state: 'active', hold: { code, reason, since: 1 }, nextRetryAt: null });
const step = { text: 'merge', tone: 'step' } as const;

test('a merging row says a slot wait first, then its live merge phase, the sign-off pause or failing checks, otherwise the status with its step', () => {
  expect(statusText(building, step)).toBe('Running · merge');
  expect(statusText(building, step, { mergeActivity: { phase: 'batch_checking', count: 3 } })).toBe('Batch-checking 3 slices');
  expect(statusText(building, step, { mergeActivity: { phase: 'queued', count: 2 } })).toBe('Queued behind 2 slices');
  expect(statusText(building, step, { mergeActivity: { phase: 'checking' }, waitingFor: 'test_slot' })).toBe('Waiting for test slot');
  expect(statusText(held('owner_requested', 'Confirm these checks before merging: Empty state copy'), null)).toBe('Needs your sign-off');
  expect(statusText(held('merge_failed', 'The build still fails its tests after 2 repairs.'), null)).toBe('Checks still failing');
});
