import type { RunId, ServerToEngine } from '@relay-v3/contract';
import { expect, test } from 'vitest';
import { LeaseArbiter } from '../index';
import { controlStore } from './fixture';

const GB = 1024 ** 3;
const RUN = 'run-1' as RunId;

function arbiter(caps: { agent?: number } = {}) {
  const clock = { now: 1_000 };
  const room = { memory: 8 * GB, disk: 100 * GB };
  const sent: [string, ServerToEngine][] = [];
  const sweeps: { delayMs: number; run: () => void }[] = [];
  const leases = new LeaseArbiter(controlStore(clock), {
    caps: { agent: caps.agent ?? 1, chat: 1, test: 1 },
    ttlMs: 60_000,
    room: { freeMemoryBytes: () => room.memory, freeDiskBytes: () => room.disk },
    minFreeMemoryBytes: 1 * GB,
    minFreeDiskBytes: 5 * GB,
    send: (projectId, answer) => sent.push([projectId, answer]),
    schedule: (delayMs, run) => sweeps.push({ delayMs, run }),
    now: () => clock.now,
  });
  /** The answers sent since the last call. */
  const answers = () => sent.splice(0);
  return { clock, room, leases, answers, sweeps };
}

const leaseOf = (answer: [string, ServerToEngine] | undefined): string => (answer?.[1] as { leaseId: string }).leaseId;

test('two engines share the host cap: the second waits and is granted the moment the first releases', () => {
  const { leases, answers } = arbiter();
  leases.receive('p-a', { type: 'lease.request', requestId: 'a1', kind: 'agent', runId: RUN });
  const [grantA] = answers();
  expect(grantA).toEqual(['p-a', { type: 'lease.grant', requestId: 'a1', leaseId: expect.any(String) }]);

  leases.receive('p-b', { type: 'lease.request', requestId: 'b1', kind: 'agent', runId: RUN });
  leases.receive('p-a', { type: 'lease.request', requestId: 'a2', kind: 'agent', runId: RUN });
  expect(answers()).toEqual([]);

  leases.receive('p-a', { type: 'lease.release', leaseId: leaseOf(grantA) });
  const [grantB, ...rest] = answers();
  expect(grantB).toEqual(['p-b', { type: 'lease.grant', requestId: 'b1', leaseId: expect.any(String) }]);
  expect(rest).toEqual([]);

  // each other kind has its own cap: a chat or a test run is granted at once while slice builds fill `agent`
  leases.receive('p-a', { type: 'lease.request', requestId: 'c1', kind: 'chat', runId: RUN });
  leases.receive('p-a', { type: 'lease.request', requestId: 't1', kind: 'test', runId: RUN });
  expect(answers()).toEqual([
    ['p-a', expect.objectContaining({ type: 'lease.grant', requestId: 'c1', leaseId: expect.stringMatching(/^chat:/) })],
    ['p-a', expect.objectContaining({ type: 'lease.grant', requestId: 't1' })],
  ]);
});

test('a freed slot goes to the waiting project holding the fewest leases, first come first served between equals', () => {
  const { leases, answers } = arbiter({ agent: 2 });
  for (const requestId of ['a1', 'a2', 'a3']) leases.receive('p-a', { type: 'lease.request', requestId, kind: 'agent', runId: RUN });
  leases.receive('p-b', { type: 'lease.request', requestId: 'b1', kind: 'agent', runId: RUN });
  leases.receive('p-c', { type: 'lease.request', requestId: 'c1', kind: 'agent', runId: RUN });
  const [grantA1, grantA2] = answers();

  // p-a still holds one, so p-b (holding none, and before p-c) goes ahead of p-a's earlier a3
  leases.receive('p-a', { type: 'lease.release', leaseId: leaseOf(grantA1) });
  expect(answers()).toEqual([['p-b', expect.objectContaining({ type: 'lease.grant', requestId: 'b1' })]]);

  // p-a and p-c now hold none each: the earlier request wins
  leases.receive('p-a', { type: 'lease.release', leaseId: leaseOf(grantA2) });
  expect(answers()).toEqual([['p-a', expect.objectContaining({ type: 'lease.grant', requestId: 'a3' })]]);
});

test('a lease that lapsed counts for nothing in the fair order: its project is not held back behind one still holding', () => {
  const { clock, leases, answers, sweeps } = arbiter({ agent: 2 });
  leases.receive('p-a', { type: 'lease.request', requestId: 'a1', kind: 'agent', runId: RUN });
  leases.receive('p-b', { type: 'lease.request', requestId: 'b1', kind: 'agent', runId: RUN });
  const [, grantB1] = answers();
  leases.receive('p-b', { type: 'lease.request', requestId: 'b2', kind: 'agent', runId: RUN });
  leases.receive('p-a', { type: 'lease.request', requestId: 'a2', kind: 'agent', runId: RUN });

  // p-b renews b1; p-a's a1 lapses without a release
  clock.now += 50_000;
  leases.receive('p-b', { type: 'lease.renew', requestId: 'r1', leaseId: leaseOf(grantB1), kind: 'agent' });
  answers();
  clock.now += 10_000;
  sweeps.shift()!.run();

  expect(answers()).toEqual([['p-a', expect.objectContaining({ type: 'lease.grant', requestId: 'a2' })]]);
});

test('an engine that stopped is dropped from the queue, so the slot goes to the next waiter', () => {
  const { leases, answers } = arbiter();
  leases.receive('p-a', { type: 'lease.request', requestId: 'a1', kind: 'agent', runId: RUN });
  const grantA = answers()[0];
  leases.receive('p-b', { type: 'lease.request', requestId: 'b1', kind: 'agent', runId: RUN });
  leases.receive('p-a', { type: 'lease.request', requestId: 'a2', kind: 'agent', runId: RUN });

  leases.drop('p-b');
  leases.receive('p-a', { type: 'lease.release', leaseId: leaseOf(grantA) });

  expect(answers()).toEqual([['p-a', expect.objectContaining({ type: 'lease.grant', requestId: 'a2' })]]);
});

test('a live lease renews, a lapsed one is refused as expired and its slot goes to the next waiter', () => {
  const { clock, leases, answers } = arbiter();
  leases.receive('p-a', { type: 'lease.request', requestId: 'a1', kind: 'agent', runId: RUN });
  const leaseId = leaseOf(answers()[0]);

  clock.now += 50_000;
  leases.receive('p-a', { type: 'lease.renew', requestId: 'r1', leaseId, kind: 'agent' });
  expect(answers()).toEqual([['p-a', { type: 'lease.grant', requestId: 'r1', leaseId }]]);

  leases.receive('p-b', { type: 'lease.request', requestId: 'b1', kind: 'agent', runId: RUN });
  expect(answers()).toEqual([]);

  clock.now += 60_001;
  leases.receive('p-a', { type: 'lease.renew', requestId: 'r2', leaseId, kind: 'agent' });
  expect(answers()).toEqual([
    ['p-a', { type: 'lease.deny', requestId: 'r2', reason: 'expired' }],
    ['p-b', expect.objectContaining({ type: 'lease.grant', requestId: 'b1' })],
  ]);
});

test('no lease is granted while the host is below its free memory or disk watermark', () => {
  const { clock, room, leases, answers } = arbiter();
  room.memory = 0.5 * GB;
  leases.receive('p-a', { type: 'lease.request', requestId: 'a1', kind: 'agent', runId: RUN });
  room.memory = 8 * GB;
  room.disk = 1 * GB;
  leases.receive('p-a', { type: 'lease.request', requestId: 'a2', kind: 'agent', runId: RUN });
  room.disk = 100 * GB;
  // the disk reading is trusted for 3 seconds, then read again
  clock.now += 2_999;
  leases.receive('p-a', { type: 'lease.request', requestId: 'a3', kind: 'agent', runId: RUN });
  clock.now += 1;
  leases.receive('p-a', { type: 'lease.request', requestId: 'a4', kind: 'agent', runId: RUN });
  const [denyA1, denyA2, denyA3, grantA4] = answers();
  expect([denyA1, denyA2, denyA3, grantA4]).toEqual([
    ['p-a', { type: 'lease.deny', requestId: 'a1', reason: 'memory' }],
    ['p-a', { type: 'lease.deny', requestId: 'a2', reason: 'disk' }],
    ['p-a', { type: 'lease.deny', requestId: 'a3', reason: 'disk' }],
    ['p-a', expect.objectContaining({ type: 'lease.grant', requestId: 'a4' })],
  ]);

  // a request queued while the host had room is refused, not granted, if the host is full when the slot frees
  leases.receive('p-b', { type: 'lease.request', requestId: 'b1', kind: 'agent', runId: RUN });
  room.memory = 0.5 * GB;
  leases.receive('p-a', { type: 'lease.release', leaseId: leaseOf(grantA4) });
  expect(answers()).toEqual([['p-b', { type: 'lease.deny', requestId: 'b1', reason: 'memory' }]]);
});

test('a holder that never renews nor releases loses its slot to the waiter at the next sweep', () => {
  const { clock, leases, answers, sweeps } = arbiter();
  leases.receive('p-a', { type: 'lease.request', requestId: 'a1', kind: 'agent', runId: RUN });
  leases.receive('p-b', { type: 'lease.request', requestId: 'b1', kind: 'agent', runId: RUN });
  answers();
  expect(sweeps.map((sweep) => sweep.delayMs)).toEqual([60_000]);

  clock.now += 60_000;
  sweeps.shift()!.run();

  expect(answers()).toEqual([['p-b', expect.objectContaining({ type: 'lease.grant', requestId: 'b1' })]]);
  // nobody waits any more, so no further sweep is scheduled
  expect(sweeps).toEqual([]);
});
