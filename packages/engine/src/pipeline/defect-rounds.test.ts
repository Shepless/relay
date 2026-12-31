import { expect, test } from 'vitest';
import { settleDefectRound } from './defect-rounds';

const blocked = (dispatchId: string, ...keys: string[]) => ({
  dispatchId, blockingKeys: new Set(keys), outcome: 'blocked' as const, stepName: 'review', lastError: 'Changes needed',
});

test('three primary reviews pause on a shared blocker even when other findings change', () => {
  const first = blocked('1', 'A', 'B');
  const second = blocked('2', 'B', 'C');
  expect(settleDefectRound('review', [], first)).toEqual({ settledIds: ['1'], hold: null });
  expect(settleDefectRound('review', [first], second)).toEqual({ settledIds: ['1', '2'], hold: null });
  expect(settleDefectRound('review', [first, second], second)).toEqual({ settledIds: ['1', '2'], hold: null });
  expect(settleDefectRound('review', [first, second], blocked('3', 'C', 'A', 'B'))).toEqual({
    settledIds: ['2', '3'],
    hold: {
      code: 'escalation_exhausted', reason: expect.stringMatching(/three reviews in a row.*root cause/u),
      detail: {
        code: 'escalation_exhausted', stepName: 'review', attempts: 3, lastError: 'Changes needed',
        repeatedClass: { lane: 'review', key: 'B' },
      },
    },
  });
});

test('A,B,A and pairwise overlaps continue, and a pass clears the lane', () => {
  const first = blocked('1', 'A');
  const second = blocked('2', 'B');
  expect(settleDefectRound('review', [first, second], blocked('3', 'A'))).toEqual({ settledIds: ['2', '3'], hold: null });
  expect(settleDefectRound('review', [blocked('1', 'A', 'B'), blocked('2', 'B', 'C')], blocked('3', 'C', 'A')).hold).toBeNull();
  expect(settleDefectRound('review', [first, blocked('2', 'A')], { outcome: 'passed' })).toEqual({ settledIds: [], hold: null });
});

test('a repeated command identifies the check without claiming identical defects', () => {
  const result = settleDefectRound('check', [blocked('1', 'X'), blocked('2', 'X')], {
    ...blocked('3', 'X'), stepName: 'merge', lastError: 'Command failed',
  });
  expect(result.hold).toMatchObject({
    reason: expect.stringMatching(/same check failed three times.*root cause/u),
    detail: { repeatedClass: { lane: 'check', key: 'X' } },
  });
});
