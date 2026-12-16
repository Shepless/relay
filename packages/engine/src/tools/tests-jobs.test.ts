import { expect, test } from 'vitest';
import { clipOutput, TestsJobs } from './tests-jobs';

test('clipOutput keeps output within its room, reports exact cut characters, and stays within room when room is tiny', () => {
  expect(clipOutput('short', 100, 1)).toBe('short');
  const raw = `FIRST ERROR${'.'.repeat(5_000)}Tests 1 failed`;
  const clipped = clipOutput(raw, 300, 42);
  expect(clipped.length).toBe(300);
  expect(clipped.startsWith('FIRST ERROR')).toBe(true);
  expect(clipped.endsWith('Tests 1 failed')).toBe(true);
  const note = /\n…\[(\d+) characters cut: check run 42 keeps the whole output\]…\n/.exec(clipped);
  expect(note).not.toBeNull();
  expect(Number(note?.[1])).toBe(raw.length - (clipped.length - (note?.[0].length ?? 0)));

  // Tiny room (smaller than or equal to the note) still never exceeds room.
  expect(clipOutput('x'.repeat(200), 20, 7)).toBe('x'.repeat(20));
  expect(clipOutput('x'.repeat(200), 0, 7)).toBe('');
});

test('TestsJobs.drain aborts running jobs, waits for them to settle, and refuses new jobs', async () => {
  const jobs = new TestsJobs();
  let settled = false;
  let sawAbort = false;
  const started = jobs.start((signal) => new Promise((_resolve, reject) => {
    signal.addEventListener('abort', () => {
      sawAbort = true;
      queueMicrotask(() => {
        settled = true;
        reject(new Error('aborted'));
      });
    }, { once: true });
  }));
  expect(jobs.read(started.jobId)).toEqual({ jobId: started.jobId, state: 'running' });

  await jobs.drain();
  expect([sawAbort, settled]).toEqual([true, true]);
  expect(jobs.read(started.jobId)).toEqual({ jobId: started.jobId, state: 'failed', error: 'aborted' });
  expect(() => jobs.start(() => Promise.resolve({ command: 'true', checks: [], passed: true, results: [] }))).toThrow('draining');
});

test('TestsJobs.track answers like the run, but drain aborts and awaits it and refuses new ones', async () => {
  const jobs = new TestsJobs();
  const report = { command: 'true', checks: [], passed: true, results: [] };
  await expect(jobs.track(() => Promise.resolve(report))).resolves.toBe(report);

  let settled = false;
  const tracked = jobs.track((signal) => new Promise((_resolve, reject) => {
    signal.addEventListener('abort', () => queueMicrotask(() => { settled = true; reject(new Error('aborted')); }), { once: true });
  }));
  const rejected = expect(tracked).rejects.toThrow('aborted');
  await jobs.drain();
  expect(settled).toBe(true);
  await rejected;
  await expect(jobs.track(() => Promise.resolve(report))).rejects.toThrow('draining');
});
