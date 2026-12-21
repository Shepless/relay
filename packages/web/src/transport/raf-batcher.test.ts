import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { animationFrames, FrameBatcher, type FrameScheduler } from './raf-batcher';

interface StubRaf {
  callbacks: Map<number, () => void>;
  cancelled: number[];
  fireAll(): void;
}

function stubRaf(): StubRaf {
  let next = 1;
  const callbacks = new Map<number, () => void>();
  const cancelled: number[] = [];
  vi.stubGlobal('requestAnimationFrame', (cb: () => void) => {
    const id = next++;
    callbacks.set(id, cb);
    return id;
  });
  vi.stubGlobal('cancelAnimationFrame', (id: number) => {
    cancelled.push(id);
    callbacks.delete(id);
  });
  return {
    callbacks,
    cancelled,
    fireAll() {
      const pending = [...callbacks.values()];
      callbacks.clear();
      for (const cb of pending) cb();
    },
  };
}

function onlyPendingRaf(raf: StubRaf): [number, () => void] {
  const entries = [...raf.callbacks.entries()];
  expect(entries).toHaveLength(1);
  return entries[0] as [number, () => void];
}

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

test('animationFrames fires via rAF and cancels the 100ms fallback timer', () => {
  const raf = stubRaf();
  const fired = vi.fn();

  animationFrames.request(fired);
  expect(raf.callbacks.size).toBe(1);

  raf.fireAll();
  expect(fired).toHaveBeenCalledTimes(1);
  expect(vi.getTimerCount()).toBe(0);

  vi.advanceTimersByTime(150);
  expect(fired).toHaveBeenCalledTimes(1);
});

test('animationFrames falls back to the 100ms timer when rAF is throttled and cancels the pending rAF', () => {
  const raf = stubRaf();
  const fired = vi.fn();

  animationFrames.request(fired);
  const [rafId, staleRaf] = onlyPendingRaf(raf);

  vi.advanceTimersByTime(99);
  expect(fired).not.toHaveBeenCalled();

  vi.advanceTimersByTime(1);
  expect(fired).toHaveBeenCalledTimes(1);
  expect(raf.cancelled).toEqual([rafId]);

  staleRaf();
  expect(fired).toHaveBeenCalledTimes(1);
});

test('animationFrames.cancel cancels both the pending rAF and fallback timer', () => {
  const raf = stubRaf();
  const fired = vi.fn();

  const handle = animationFrames.request(fired);
  const [rafId, staleRaf] = onlyPendingRaf(raf);

  animationFrames.cancel(handle);
  expect(raf.cancelled).toEqual([rafId]);
  expect(vi.getTimerCount()).toBe(0);

  staleRaf();
  vi.advanceTimersByTime(200);
  expect(fired).not.toHaveBeenCalled();
});

test('FrameBatcher coalesces pushes, drains on flushNow, and drops on cancel', () => {
  let booked: (() => void) | undefined;
  let cancelled = 0;
  const scheduler: FrameScheduler = {
    request: (cb) => ((booked = cb), 1),
    cancel: () => {
      cancelled += 1;
      booked = undefined;
    },
  };
  const flushed: (readonly string[])[] = [];
  const batcher = new FrameBatcher<string>((items) => void flushed.push(items), scheduler);

  batcher.push('a');
  batcher.push('b');
  booked?.();
  expect(flushed).toEqual([['a', 'b']]);

  batcher.push('c');
  batcher.flushNow();
  expect(flushed).toEqual([['a', 'b'], ['c']]);
  expect(cancelled).toBe(1);

  batcher.push('d');
  batcher.cancel();
  expect(cancelled).toBe(2);
  expect(booked).toBeUndefined();
  expect(flushed).toEqual([['a', 'b'], ['c']]);
});
