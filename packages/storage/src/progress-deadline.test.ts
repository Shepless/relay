import { afterEach, expect, test, vi } from 'vitest';
import { progressDeadline } from './progress-deadline';

afterEach(() => void vi.useRealTimers());

test('progress holds off the silence limit, a pause suspends it, and the ceiling always applies', () => {
  vi.useFakeTimers();
  const busy = progressDeadline(1_000, 60_000);
  for (let i = 0; i < 10; i++) {
    vi.advanceTimersByTime(900);
    busy.heard();
  }
  busy.pause();
  vi.advanceTimersByTime(5_000);
  expect(busy.signal.aborted).toBe(false);
  busy.heard();
  vi.advanceTimersByTime(1_000);
  expect(busy.signal.reason).toEqual(new Error('no progress for 1 seconds'));

  const endless = progressDeadline(1_000, 60_000);
  for (let i = 0; i < 100; i++) {
    vi.advanceTimersByTime(900);
    endless.heard();
  }
  expect(endless.signal.reason).toEqual(new Error('still running after 1 minutes'));
  endless.end();
});
