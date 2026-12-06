import { expect, test } from 'vitest';
import { isLifecycleState } from './index';

test('only the six lifecycle states are states; v2 names such as "merged" are not', () => {
  expect(['planned', 'queued', 'active', 'awaiting_gate', 'completed', 'released'].every(isLifecycleState)).toBe(true);
  expect(['merged', 'done', 'Planned', ''].some(isLifecycleState)).toBe(false);
});
