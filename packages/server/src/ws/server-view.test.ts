import type { RpcOutput } from '@relay-v3/contract';
import { expect, test } from 'vitest';
import { ServerViewService, type ServerView } from './server-view';

type Status = RpcOutput<'global.server.status'>;

/** A status told apart by its uptime alone: the service never looks inside it. */
const status = (uptimeMs: number): Status => ({ version: '3.0.0', uptimeMs }) as Status;

/** A `read` whose answers the test settles one by one, and a timer the test ticks by hand. */
function harness() {
  const reads: { resolve(value: Status): void; reject(error: unknown): void }[] = [];
  const timers: { ms: number; run: () => void; stopped: boolean }[] = [];
  const reported: unknown[] = [];
  const service = new ServerViewService({
    read: () => new Promise<Status>((resolve, reject) => reads.push({ resolve, reject })),
    intervalMs: 5_000,
    repeat: (ms, run) => {
      const timer = { ms, run, stopped: false };
      timers.push(timer);
      return () => (timer.stopped = true);
    },
    report: (error) => reported.push(error),
  });
  return { service, reads, timers, reported };
}

function follower() {
  const sent: { rev: number; value: ServerView }[] = [];
  const failed: unknown[] = [];
  return { sent, failed, send: (rev: number, value: ServerView) => sent.push({ rev, value }), fail: (error: unknown) => failed.push(error) };
}

const settle = () => new Promise<void>((resolve) => setImmediate(resolve));

test('with no followers nothing is timed or read', () => {
  const { service, reads, timers } = harness();
  service.changed();
  expect(reads).toHaveLength(0);
  expect(timers).toHaveLength(0);
});

test('followers share one read and are sent a value only when it changed', async () => {
  const { service, reads, timers } = harness();
  const [a, b] = [follower(), follower()];
  service.follow(a);
  service.follow(b);
  expect(timers).toEqual([expect.objectContaining({ ms: 5_000, stopped: false })]);
  expect(reads).toHaveLength(1);
  reads[0]!.resolve(status(1));
  await settle();
  expect(a.sent).toEqual([{ rev: 0, value: { name: 'server', value: status(1) } }]);
  expect(b.sent).toEqual(a.sent);

  // a late follower is sent the value known, without a read
  const c = follower();
  service.follow(c);
  expect(c.sent).toEqual(a.sent);
  expect(reads).toHaveLength(1);

  timers[0]!.run();
  reads[1]!.resolve(status(1));
  await settle();
  expect(a.sent).toHaveLength(1);

  timers[0]!.run();
  reads[2]!.resolve(status(2));
  await settle();
  for (const f of [a, b, c]) expect(f.sent.at(-1)).toEqual({ rev: 1, value: { name: 'server', value: status(2) } });
});

test('changes while a read runs collapse into one more read', async () => {
  const { service, reads } = harness();
  const a = follower();
  service.follow(a);
  service.changed();
  service.changed();
  service.changed();
  expect(reads).toHaveLength(1);
  reads[0]!.resolve(status(1));
  await settle();
  expect(reads).toHaveLength(2);
  reads[1]!.resolve(status(2));
  await settle();
  expect(reads).toHaveLength(2);
  expect(a.sent.map(({ rev }) => rev)).toEqual([0, 1]);
});

test('a failed read keeps followers on the value shown, but ends them when nothing was shown yet', async () => {
  const { service, reads, timers, reported } = harness();
  const a = follower();
  service.follow(a);
  reads[0]!.resolve(status(1));
  await settle();
  timers[0]!.run();
  reads[1]!.reject(new Error('sidecar hiccup'));
  await settle();
  expect(a.failed).toEqual([]);
  expect(reported).toEqual([new Error('sidecar hiccup')]);
  timers[0]!.run();
  reads[2]!.resolve(status(2));
  await settle();
  expect(a.sent.at(-1)?.rev).toBe(1);

  const fresh = harness();
  const b = follower();
  fresh.service.follow(b);
  fresh.reads[0]!.reject(new Error('down'));
  await settle();
  expect(b.failed).toEqual([new Error('down')]);
  expect(fresh.timers[0]!.stopped).toBe(true);
});

test('the last unfollow stops the timer and drops the value; a read in flight then lands nowhere', async () => {
  const { service, reads, timers } = harness();
  const [a, b] = [follower(), follower()];
  const stopA = service.follow(a);
  const stopB = service.follow(b);
  reads[0]!.resolve(status(1));
  await settle();
  timers[0]!.run();
  stopA();
  expect(timers[0]!.stopped).toBe(false);
  stopB();
  expect(timers[0]!.stopped).toBe(true);
  reads[1]!.resolve(status(2));
  await settle();
  expect(b.sent).toHaveLength(1);
  service.changed();
  expect(reads).toHaveLength(2);

  // following again starts afresh: a new timer, a new read, revisions from 0
  const c = follower();
  service.follow(c);
  expect(c.sent).toEqual([]);
  expect(timers).toHaveLength(2);
  reads[2]!.resolve(status(3));
  await settle();
  expect(c.sent).toEqual([{ rev: 0, value: { name: 'server', value: status(3) } }]);
});
