import { expect, test } from 'vitest';
import { SerialQueue } from './serial-queue';

/** A job that records when it starts and ends in `log`, and ends when `finish` is called. */
function job(log: string[], name: string) {
  let finish!: () => void;
  const done = new Promise<void>((resolve) => (finish = resolve));
  return { finish, run: async () => { log.push(`start ${name}`); await done; log.push(`end ${name}`); } };
}

test('jobs on one queue run one at a time, in order', async () => {
  const log: string[] = [];
  const queue = new SerialQueue();
  const [a, b] = [job(log, 'a'), job(log, 'b')];
  const runs = [queue.run(a.run), queue.run(b.run)];
  await Promise.resolve();
  expect(log).toEqual(['start a']);
  a.finish();
  await runs[0];
  b.finish();
  await runs[1];
  expect(log).toEqual(['start a', 'end a', 'start b', 'end b']);
});

test('different queues run in parallel', async () => {
  const log: string[] = [];
  const [a, b] = [job(log, 'a'), job(log, 'b')];
  const runs = [new SerialQueue().run(a.run), new SerialQueue().run(b.run)];
  await Promise.resolve();
  expect(log).toEqual(['start a', 'start b']);
  a.finish();
  b.finish();
  await Promise.all(runs);
});

test('a failed job releases the queue for the next one', async () => {
  const queue = new SerialQueue();
  await expect(queue.run(() => Promise.reject(new Error('boom')))).rejects.toThrow('boom');
  await expect(queue.run(() => Promise.resolve('next'))).resolves.toBe('next');
});
