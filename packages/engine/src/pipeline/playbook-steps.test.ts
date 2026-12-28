import { expect, test } from 'vitest';
import { keepsRecords, lanesOf, parkedStepName, roundOf, shownAttemptOf, stepStatusOf } from './playbook-steps';

const attempt = (stepName: string, outcome: string | null, lane: number | null = null, round: string | null = lane === null ? null : 'r1') =>
  ({ stepName, outcome, endedAt: outcome === null ? null : 5, round, lane, sessionId: `s-${lane ?? 0}`, summary: `lane ${lane}` });
const open = { state: 'awaiting_gate', endedAt: null };
const ended = { state: 'completed', endedAt: 9 };

test('a round with a failed last lane and a succeeded peer reads succeeded, and its gate is the next step', () => {
  const attempts = [attempt('design', 'succeeded', 0), attempt('design', 'failed', 1), attempt('design', 'failed', 2)];
  expect(roundOf(attempts, 'design')).toHaveLength(3);
  expect(stepStatusOf(roundOf(attempts, 'design'), ended, false)).toBe('succeeded');
  expect(parkedStepName(open, ['design', 'approve'], attempts)).toBe('approve');
  expect(shownAttemptOf(roundOf(attempts, 'design'))?.sessionId).toBe('s-0');
});

test('a sent-back round with a failed peer, or a drained one, is unfinished and shows no attempt or records', () => {
  const sentBack = roundOf([attempt('design', 'revised', 0), attempt('design', 'failed', 1)], 'design');
  expect(stepStatusOf(sentBack, { state: 'running', endedAt: null }, false)).toBe('pending');
  expect(stepStatusOf(sentBack, { state: 'stopped', endedAt: 9 }, true)).toBe('waiting');
  expect(parkedStepName(open, ['design', 'approve'], sentBack)).toBe('design');
  expect(shownAttemptOf(sentBack)).toBeUndefined();
  expect(sentBack.map(keepsRecords)).toEqual([false, true]);
  const drained = roundOf([attempt('design', 'interrupted', 0), attempt('design', 'failed', 1)], 'design');
  expect(stepStatusOf(drained, { state: 'running', endedAt: null }, false)).toBe('pending');
  expect(stepStatusOf(drained, ended, false)).toBe('failed');
});

test('a round reads running while any lane is open, failed when every lane failed, and a reopened lane replaces its earlier attempt', () => {
  const running = [attempt('design', 'succeeded', 0), attempt('design', null, 1)];
  expect(stepStatusOf(roundOf(running, 'design'), { state: 'running', endedAt: null }, false)).toBe('running');
  const failed = [attempt('design', 'failed', 0), attempt('design', 'failed', 1)];
  expect(stepStatusOf(roundOf(failed, 'design'), ended, false)).toBe('failed');
  expect(parkedStepName(open, ['design'], failed)).toBe('design');
  const reopened = [attempt('design', 'interrupted', 0), attempt('design', 'succeeded', 1), attempt('design', 'succeeded', 0)];
  expect(roundOf(reopened, 'design').map((each) => each.outcome)).toEqual(['succeeded', 'succeeded']);
});

test('a single-model step has no lanes and reads from its latest attempt; an older round does not count', () => {
  const single = [attempt('design', 'failed'), attempt('design', 'succeeded')];
  expect(lanesOf(roundOf(single, 'design'))).toBeUndefined();
  expect(stepStatusOf(roundOf(single, 'design'), ended, false)).toBe('succeeded');
  const redo = [attempt('design', 'succeeded', 0), { ...attempt('design', 'failed', 0), round: 'r2' }];
  expect(stepStatusOf(roundOf(redo, 'design'), ended, false)).toBe('failed');
});

test('every lane is listed with its own state and session', () => {
  const lanes = lanesOf(roundOf([attempt('design', 'succeeded', 0), attempt('design', 'timeout', 1)], 'design'));
  expect(lanes?.map(({ lane, state, sessionId }) => [lane, state, sessionId])).toEqual([[0, 'succeeded', 's-0'], [1, 'failed', 's-1']]);
});
