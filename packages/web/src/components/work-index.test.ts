import { sliceStatusOf } from '@relay-v3/contract';
import { expect, test } from 'vitest';
import { statusText } from './work-index';

const building = sliceStatusOf({ state: 'active', hold: null, nextRetryAt: null });
const step = { text: 'merge', tone: 'step' } as const;

test('a merging row says its live merge phase, otherwise the status with its step', () => {
  expect(statusText(building, step)).toBe('Running · merge');
  expect(statusText(building, step, { phase: 'batch_checking', count: 3 })).toBe('Batch-checking 3 slices');
  expect(statusText(building, step, { phase: 'queued', count: 2 })).toBe('Queued behind 2 slices');
});
