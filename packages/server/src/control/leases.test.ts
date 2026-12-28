import type { RunId, ServerToEngine, WorkerRunnableAiTool } from '@relay-v3/contract';
import { expect, test, vi } from 'vitest';
import { LeaseArbiter } from '../index';
import { MAX_WAITERS_PER_PROJECT } from './leases';
import { addWorker, controlStore, testGovernor } from './fixture';

const RUN = 'run-1' as RunId;

function arbiter(options: { cores?: number; vars?: Record<string, string>; maxWaitMs?: number; machine?: { os: string; arch: string } } = {}) {
  const telemetries = new Map<string, { cpuPercent: number; memUsedMb: number; memTotalMb: number; load1m: number }>();
  const clock = { now: 1_000 };
  const { governor, pressure } = testGovernor(options.cores ?? 1, options.vars ?? { RELAY_AGENT_CAP: '1', RELAY_CHAT_CAP: '1' });
  const sent: [string, ServerToEngine][] = [];
  const waiting: boolean[] = [];
  const placementsEnded: string[] = [];
  const store = controlStore(clock);
  for (const id of ['p-c', 'p-d']) store.projects.add({ id, name: id, path: `/projects/${id}`, position: 9 });
  const leases = new LeaseArbiter(store, {
    governor,
    ttlMs: 60_000,
    maxWaitMs: options.maxWaitMs ?? 600_000,
    send: (projectId, answer) => sent.push([projectId, answer]),
    waiting: (anyone) => waiting.push(anyone),
    placementEnded: (leaseId) => placementsEnded.push(leaseId),
    telemetries: () => telemetries,
    now: () => clock.now,
    ...(options.machine ? { machine: options.machine } : {}),
  });
  /** The answers sent since the last call. */
  const answers = () => sent.splice(0);
  const ask = (projectId: string, requestId: string, kind: 'agent' | 'chat' | 'test' = 'agent') =>
    leases.receive(projectId, { type: 'lease.request', requestId, kind, runId: RUN });
  const release = (projectId: string, leaseId: string) => leases.receive(projectId, { type: 'lease.release', leaseId });
  const askNeed = (projectId: string, requestId: string, need: { os: string[]; arch?: string[]; labels?: string[] }, remote = true) =>
    leases.receive(projectId, { type: 'lease.request', requestId, kind: 'agent', runId: RUN, need, ...(remote ? { remoteTool: 'claude' as const } : {}) });
  const askRemote = (projectId: string, requestId: string, kind: 'agent' | 'chat' | 'test' = 'agent', remoteTool: WorkerRunnableAiTool = 'claude') =>
    leases.receive(projectId, { type: 'lease.request', requestId, kind, runId: RUN, ...(kind === 'test' ? { remote: true } : { remoteTool }) });
  return { clock, pressure, governor, leases, answers, ask, askNeed, askRemote, release, waiting, store, placementsEnded, telemetries };
}

type Grant = Extract<ServerToEngine, { type: 'lease.grant' }>;
const leaseOf = (answer: [string, ServerToEngine] | undefined): string => (answer?.[1] as Grant).leaseId;
const budgetOf = (answer: [string, ServerToEngine] | undefined) => (answer?.[1] as Grant).resourceBudget;
const granted = (projectId: string, requestId: string) => [projectId, expect.objectContaining({ type: 'lease.grant', requestId })];

test('two engines share the host cap: the second waits and is granted the moment the first releases', () => {
  const { answers, ask, release } = arbiter();
  ask('p-a', 'a1');
  const [grantA] = answers();
  expect(grantA).toEqual(['p-a', { type: 'lease.grant', requestId: 'a1', leaseId: expect.stringMatching(/^agent:/), resourceBudget: expect.any(Object) }]);

  ask('p-b', 'b1');
  ask('p-a', 'a2');
  expect(answers()).toEqual([]);

  release('p-a', leaseOf(grantA));
  expect(answers()).toEqual([granted('p-b', 'b1')]);

  // each other kind has its own cap: a chat or a test run is granted at once while slice builds fill `agent`
  ask('p-a', 'c1', 'chat');
  ask('p-a', 't1', 'test');
  expect(answers()).toEqual([granted('p-a', 'c1'), granted('p-a', 't1')]);
});

test('a freed slot goes to the waiting project holding the fewest leases, first come first served between equals', () => {
  const { answers, ask, release } = arbiter({ vars: { RELAY_AGENT_CAP: '2' } });
  for (const requestId of ['a1', 'a2', 'a3']) ask('p-a', requestId);
  ask('p-b', 'b1');
  ask('p-c', 'c1');
  const [grantA1, grantA2] = answers();

  // p-a still holds one, so p-b (holding none, and before p-c) goes ahead of p-a's earlier a3
  release('p-a', leaseOf(grantA1));
  expect(answers()).toEqual([granted('p-b', 'b1')]);

  // p-a and p-c now hold none each, and neither held for any time: the earlier request wins
  release('p-a', leaseOf(grantA2));
  expect(answers()).toEqual([granted('p-a', 'a3')]);
});

test('between projects holding none, the one that held least over the last minutes goes first', () => {
  const { clock, leases, answers, ask, release } = arbiter();
  ask('p-a', 'a1');
  const grantA1 = answers()[0];
  clock.now += 50_000;
  leases.receive('p-a', { type: 'lease.renew', requestId: 'r1', leaseId: leaseOf(grantA1), kind: 'agent' });
  clock.now += 50_000;
  release('p-a', leaseOf(grantA1));
  answers();

  ask('p-b', 'b1');
  const grantB1 = answers()[0];
  ask('p-a', 'a2');
  ask('p-c', 'c1');
  clock.now += 1_000;
  release('p-b', leaseOf(grantB1));
  // p-a asked before p-c, but held the slot for 100 s a moment ago: p-c goes first
  expect(answers()).toEqual([granted('p-c', 'c1')]);
});

test('a lease that lapsed counts for nothing in the fair order: its project is not held back behind one still holding', () => {
  const { clock, leases, answers, ask } = arbiter({ vars: { RELAY_AGENT_CAP: '2' } });
  ask('p-a', 'a1');
  ask('p-b', 'b1');
  const [, grantB1] = answers();
  ask('p-b', 'b2');
  ask('p-a', 'a2');

  // p-b renews b1; p-a's a1 lapses without a release
  clock.now += 50_000;
  leases.receive('p-b', { type: 'lease.renew', requestId: 'r1', leaseId: leaseOf(grantB1), kind: 'agent' });
  answers();
  clock.now += 10_000;
  leases.tick();

  expect(answers()).toEqual([granted('p-a', 'a2')]);
});

test('bad actor: project A queueing 10 test runs never starves project B, which gets the next freed test slot', () => {
  // 20 cores: 2 headroom, 2 disjoint 6-core test slots, a 6-core agent pool
  const { clock, answers, ask, release } = arbiter({ cores: 20, vars: {} });
  for (let at = 1; at <= 10; at += 1) ask('p-a', `a${at}`, 'test');
  const grantsA = answers();
  expect(grantsA.map(([, answer]) => (answer as Grant).requestId)).toEqual(['a1', 'a2']);
  expect(grantsA.map(budgetOf).map((budget) => budget?.cpuSet)).toEqual(['14-19', '8-13']);

  clock.now += 1_000;
  ask('p-b', 'b1', 'test');
  expect(answers()).toEqual([]);

  // the first test slot to free goes to p-b, ahead of p-a's eight earlier requests, on the same CPUs
  clock.now += 1_000;
  release('p-a', leaseOf(grantsA[1]));
  const [grantB] = answers();
  expect(grantB).toEqual(granted('p-b', 'b1'));
  expect(budgetOf(grantB)?.cpuSet).toBe('8-13');

  // p-a's queue then drains in order as slots free
  release('p-a', leaseOf(grantsA[0]));
  expect(answers()).toEqual([granted('p-a', 'a3')]);
});

test('an engine that stopped is dropped from the queue, so the slot goes to the next waiter', () => {
  const { leases, answers, ask, release } = arbiter();
  ask('p-a', 'a1');
  const grantA = answers()[0];
  ask('p-b', 'b1');
  ask('p-a', 'a2');

  leases.drop('p-b');
  release('p-a', leaseOf(grantA));

  expect(answers()).toEqual([granted('p-a', 'a2')]);
});

test('a live lease renews with a fresh budget, a lapsed one is refused as expired and its slot goes to the next waiter', () => {
  const { clock, leases, answers, ask } = arbiter();
  ask('p-a', 'a1');
  const leaseId = leaseOf(answers()[0]);

  clock.now += 50_000;
  leases.receive('p-a', { type: 'lease.renew', requestId: 'r1', leaseId, kind: 'agent' });
  expect(answers()).toEqual([['p-a', { type: 'lease.grant', requestId: 'r1', leaseId, resourceBudget: expect.objectContaining({ pressure: 'normal' }) }]]);

  ask('p-b', 'b1');
  expect(answers()).toEqual([]);

  clock.now += 60_001;
  leases.receive('p-a', { type: 'lease.renew', requestId: 'r2', leaseId, kind: 'agent' });
  expect(answers()).toEqual([['p-a', { type: 'lease.deny', requestId: 'r2', reason: 'expired' }], granted('p-b', 'b1')]);
});

test('an engine cannot release or renew another project\'s lease, nor change a lease\'s kind by naming another', () => {
  const { leases, answers, ask, release, store } = arbiter();
  ask('p-a', 'a1');
  const leaseId = leaseOf(answers()[0]);
  ask('p-b', 'b1');

  release('p-b', leaseId);
  expect(answers()).toEqual([]);
  leases.receive('p-b', { type: 'lease.renew', requestId: 'r1', leaseId, kind: 'agent' });
  expect(answers()).toEqual([['p-b', { type: 'lease.deny', requestId: 'r1', reason: 'expired' }]]);
  expect(store.leases.liveByProject('agent')).toEqual(new Map([['p-a', 1]]));

  // a lease id this server never granted is ignored, not thrown on
  release('p-a', 'agent:forged');
  release('p-a', 'nonsense');
  expect(answers()).toEqual([]);

  // its owner's renewal names a kind, but the lease keeps the kind it was granted as
  leases.receive('p-a', { type: 'lease.renew', requestId: 'r2', leaseId, kind: 'test' });
  expect(answers()).toEqual([['p-a', expect.objectContaining({ type: 'lease.grant', requestId: 'r2', leaseId })]]);
  expect(store.leases.liveByProject('test')).toEqual(new Map());
});

test('transient CPU pressure holds agent and test waiters instead of refusing them; a chat is exempt', () => {
  const { pressure, leases, answers, ask } = arbiter({ cores: 64, vars: { RELAY_AGENT_CAP: '8' } });
  pressure.reading = { ...pressure.reading, level: 'saturated', cpuPercent: 97 };
  // saturated: agent cap 8 / 4 = 2; test keeps one slot (liveness)
  for (const requestId of ['a1', 'a2', 'a3']) ask('p-a', requestId);
  ask('p-a', 't1', 'test');
  ask('p-b', 't2', 'test');
  ask('p-b', 'c1', 'chat');
  const first = answers();
  expect(first.map(([, answer]) => (answer as Grant).requestId)).toEqual(['a1', 'a2', 't1', 'c1']);
  expect(first.every(([, answer]) => answer.type === 'lease.grant')).toBe(true);
  expect(budgetOf(first[0])).toMatchObject({ pressure: 'saturated', nice: 15, ioniceClass: 'idle', hostCpuPercent: 97 });

  // the throttled limit is reported beside the base one, with the pressure that lowers it
  expect(leases.localLimit()).toEqual({ slots: 2, baseSlots: 8, throttleReason: 'cpu' });
  pressure.reading = { ...pressure.reading, memAvailableBytes: 1, memTotalBytes: 100 };
  expect(leases.localLimit().throttleReason).toBe('memory');
  pressure.reading = { ...pressure.reading, memAvailableBytes: 90, memTotalBytes: 100 };

  // still pressed: a tick refuses nobody and grants nothing
  leases.tick();
  expect(answers()).toEqual([]);

  // pressure eases: the next tick grants the held waiters
  pressure.reading = { ...pressure.reading, level: 'normal', cpuPercent: 20 };
  leases.tick();
  expect(answers()).toEqual([granted('p-a', 'a3'), granted('p-b', 't2')]);
  expect(leases.localLimit()).toEqual({ slots: 8, baseSlots: 8 });
});

test('liveness: with no test lease held and the host above its floors, one test run is granted even while critical', () => {
  const { pressure, answers, ask } = arbiter({ cores: 64, vars: {} });
  pressure.reading = { ...pressure.reading, level: 'critical' };
  ask('p-a', 'a1');
  ask('p-a', 't1', 'test');
  ask('p-a', 't2', 'test');
  expect(answers()).toEqual([granted('p-a', 't1')]);
});

test('a memory floor holds every waiter, chats included; a disk floor refuses at once and empties the queue', () => {
  const { pressure, leases, answers, ask, waiting } = arbiter();
  pressure.hardFloor = 'memory';
  ask('p-a', 'c1', 'chat');
  ask('p-a', 't1', 'test');
  expect(answers()).toEqual([]);
  expect(waiting).toEqual([true]);

  pressure.hardFloor = null;
  leases.tick();
  expect(answers()).toEqual([granted('p-a', 'c1'), granted('p-a', 't1')]);
  expect(waiting).toEqual([true, false]);

  pressure.hardFloor = 'memory';
  ask('p-b', 'b1');
  pressure.hardFloor = 'disk';
  ask('p-b', 'b2');
  expect(answers()).toEqual([['p-b', { type: 'lease.deny', requestId: 'b2', reason: 'disk' }]]);
  leases.tick();
  expect(answers()).toEqual([['p-b', { type: 'lease.deny', requestId: 'b1', reason: 'disk' }]]);
});

test('a request that waits past the limit is refused with wait_timeout, counted in its project\'s hour', () => {
  const { clock, leases, answers, ask } = arbiter({ maxWaitMs: 10_000 });
  ask('p-a', 'a1');
  answers();
  ask('p-b', 'b1');
  clock.now += 9_999;
  leases.tick();
  expect(answers()).toEqual([]);
  clock.now += 1;
  leases.tick();
  expect(answers()).toEqual([['p-b', { type: 'lease.deny', requestId: 'b1', reason: 'wait_timeout' }]]);
  expect(leases.status().projects.find((project) => project.projectId === 'p-b')).toEqual({
    projectId: 'p-b', activeLeases: 0, waitingLeases: 0, heldMs1h: 0, waitMs1h: 10_000, waitTimeouts1h: 1,
  });
});

test('status shows pressure, the partition, each kind\'s load and a bounded last hour per project', () => {
  const { clock, leases, answers, ask, release } = arbiter({ cores: 4, vars: {} });
  ask('p-a', 't1', 'test');
  ask('p-a', 't2', 'test');
  ask('p-b', 't3', 'test');
  const [grant, second] = answers();
  clock.now += 30_000;
  expect(leases.status()).toEqual({
    pressure: 'normal',
    usableCores: 4,
    reservedCores: 1,
    testSlots: 2,
    coresPerTestSlot: 1,
    agentPoolCores: 1,
    agentCap: 4,
    autoMaxParallelSlices: 2,
    maxParallelSlices: 2,
    leases: [
      { kind: 'agent', active: 0, waiting: 0, cap: 4 },
      { kind: 'chat', active: 0, waiting: 0, cap: 4 },
      { kind: 'test', active: 2, waiting: 1, cap: 2 },
    ],
    projects: [
      { projectId: 'p-a', activeLeases: 2, waitingLeases: 0, heldMs1h: 60_000, waitMs1h: 0, waitTimeouts1h: 0 },
      { projectId: 'p-b', activeLeases: 0, waitingLeases: 1, heldMs1h: 0, waitMs1h: 0, waitTimeouts1h: 0 },
    ],
  });
  release('p-a', leaseOf(grant));
  release('p-a', leaseOf(second));
  answers();
  leases.drop('p-b');
  // an hour on, the window has forgotten both projects
  clock.now += 61 * 60_000 + 120_000;
  leases.tick();
  expect(leases.status().projects).toEqual([]);
});

test('reconfiguring re-partitions live: a grown test cap grants its waiter at once, a shrunk one never revokes held leases', () => {
  const { leases, answers, ask } = arbiter({ cores: 20, vars: {} });
  for (const requestId of ['t1', 't2', 't3']) ask('p-a', requestId, 'test');
  expect(answers().map((answer) => budgetOf(answer)?.cpuSet)).toEqual(['14-19', '8-13']);

  leases.reconfigure({ testSlots: 3 });
  expect(answers().map((answer) => [(answer[1] as Grant).requestId, budgetOf(answer)?.cpuSet])).toEqual([['t3', '2-7']]);

  leases.reconfigure({ reservedCores: 4, testSlots: 1, coresPerTest: 4 });
  ask('p-b', 't4', 'test');
  expect(answers()).toEqual([]);
  expect(leases.status()).toMatchObject({ reservedCores: 4, testSlots: 1, coresPerTestSlot: 4, agentPoolCores: 12 });
  expect(leases.status().leases.find((lease) => lease.kind === 'test')).toEqual({ kind: 'test', active: 3, waiting: 1, cap: 1 });
});

test('a flooding project is capped at MAX_WAITERS_PER_PROJECT per kind and refused a duplicate request id, while another still queues fairly', () => {
  const { clock, answers, ask, release } = arbiter();
  ask('p-a', 'held');
  const [held] = answers();
  for (let n = 0; n < MAX_WAITERS_PER_PROJECT + 10; n += 1) ask('p-a', `flood-${n}`);
  const refused = answers();
  expect(refused).toHaveLength(10);
  expect(refused[0]).toEqual(['p-a', { type: 'lease.deny', requestId: `flood-${MAX_WAITERS_PER_PROJECT}`, reason: 'cap' }]);

  // a second request under a waiting id is refused at once, even of another kind
  ask('p-a', 'flood-0', 'test');
  expect(answers()).toEqual([['p-a', { type: 'lease.deny', requestId: 'flood-0', reason: 'cap' }]]);

  // the cap is per project: p-b still queues, and is granted ahead of p-a's flood
  ask('p-b', 'b1');
  expect(answers()).toEqual([]);
  clock.now += 60_000;
  release('p-a', leaseOf(held));
  expect(answers()).toEqual([granted('p-b', 'b1')]);
});

test('with no capacity at the present pressure, a queue is not weighed nor any lease transaction opened', () => {
  const { pressure, leases, answers, ask, store } = arbiter({ cores: 64, vars: {} });
  pressure.reading = { ...pressure.reading, level: 'critical' };
  const acquire = vi.spyOn(store.leases, 'acquire');
  for (let n = 0; n < 20; n += 1) ask('p-a', `a${n}`);
  leases.tick();
  expect(answers()).toEqual([]);
  expect(acquire).not.toHaveBeenCalled();

  pressure.reading = { ...pressure.reading, level: 'normal' };
  leases.tick();
  expect(answers().length).toBeGreaterThan(0);
  expect(acquire).toHaveBeenCalled();
});

test('holdIdleWork holds only while no agent or chat lease is held or waiting, and parks their requests until released', () => {
  const { clock, leases, answers, ask } = arbiter({ vars: { RELAY_AGENT_CAP: '1', RELAY_CHAT_CAP: '1' } });
  ask('p-a', 'a1', 'agent');
  answers();
  expect(leases.holdIdleWork()).toBeNull();
  clock.now += 60_001; // the agent lease lapses

  const resume = leases.holdIdleWork()!;
  expect(resume).not.toBeNull();
  ask('p-a', 't1', 'test');
  expect(answers()).toMatchObject([['p-a', { type: 'lease.grant', requestId: 't1' }]]);
  ask('p-a', 'a2', 'agent');
  ask('p-b', 'c1', 'chat');
  expect(answers()).toEqual([]);
  expect(leases.holdIdleWork()).toBeNull(); // parked requests are work

  resume();
  resume(); // a second release changes nothing
  expect(answers()).toMatchObject([['p-a', { type: 'lease.grant', requestId: 'a2' }], ['p-b', { type: 'lease.grant', requestId: 'c1' }]]);
});

test('the host\'s own test run waits for a slot, holds it past the lease time, and gives it back even when it fails', async () => {
  const { clock, answers, ask, release, leases } = arbiter();
  ask('p-a', 't1', 'test');
  const [grant] = answers();
  let fail = (): void => undefined;
  const work = vi.fn(() => new Promise<never>((_, reject) => { fail = () => reject(new Error('broke')); }));
  const run = leases.withHostTestSlot(work);
  await Promise.resolve();
  expect(work).not.toHaveBeenCalled();
  release('p-a', leaseOf(grant));
  await vi.waitFor(() => expect(work).toHaveBeenCalledWith(expect.objectContaining({ cpuCores: 1, cpuSet: '0' })));

  ask('p-b', 't2', 'test');
  clock.now += 120_000;
  leases.tick();
  expect(answers()).toEqual([]);
  expect(leases.status().leases).toContainEqual({ kind: 'test', active: 1, waiting: 1, cap: 1 });
  expect(leases.status().projects.map(({ projectId }) => projectId)).toEqual(['p-b']);
  fail();
  await expect(run).rejects.toThrow('broke');
  expect(answers()).toEqual([granted('p-b', 't2')]);
});

test('the host\'s own test run is refused, never run, when no slot frees in time or the disk is full', async () => {
  const { clock, pressure, ask, leases } = arbiter();
  ask('p-a', 't1', 'test');
  const work = vi.fn(async () => undefined);
  const late = leases.withHostTestSlot(work, 1_000);
  clock.now += 1_000;
  leases.tick();
  await expect(late).rejects.toThrow('busy with other test runs');
  pressure.hardFloor = 'disk';
  await expect(leases.withHostTestSlot(work)).rejects.toThrow('out of disk space');
  expect(work).not.toHaveBeenCalled();
});

const workerOf = (answer: [string, ServerToEngine] | undefined) => (answer?.[1] as Grant).workerId;

test('unified-worker-pool: a main computer under pressure or out of disk never holds back a free worker slot', () => {
  const { pressure, answers, ask, askRemote, store, leases } = arbiter({ cores: 64, vars: {} });
  addWorker(store, 'one', { cores: 2, gb: 2 });
  addWorker(store, 'two', { cores: 2, gb: 2 });
  pressure.reading = { ...pressure.reading, level: 'critical' };

  // p-a's local-only build waits for this computer; the remote-capable ones behind it do not
  ask('p-a', 'local');
  askRemote('p-b', 'b1');
  askRemote('p-c', 'c1');
  askRemote('p-d', 'd1');
  const first = answers();
  expect(first).toEqual([granted('p-b', 'b1'), granted('p-c', 'c1')]);
  expect(first.map(workerOf)).toEqual(['one', 'two']);
  expect(first.map(budgetOf)).toEqual([undefined, undefined]);

  pressure.hardFloor = 'disk';
  askRemote('p-a', 'a1');
  askRemote('p-a', 'chat', 'chat');
  // this computer's own waiter and the chat are refused; the remote-capable ones keep waiting for a slot
  expect(answers()).toEqual([
    ['p-a', { type: 'lease.deny', requestId: 'local', reason: 'disk' }],
    ['p-a', { type: 'lease.deny', requestId: 'chat', reason: 'disk' }],
  ]);
  leases.receive('p-b', { type: 'lease.release', leaseId: leaseOf(first[0]) });
  expect(answers()).toEqual([granted('p-d', 'd1')]);
});

test('headroom-balanced-placement: a worker with room is preferred even when busier than this computer, and a saturated worker is skipped', () => {
  const { answers, askRemote, release, store, leases, pressure, telemetries } = arbiter({ cores: 64, vars: { RELAY_AGENT_CAP: '4' } });
  addWorker(store, 'one');
  const place = (requestId: string) => {
    askRemote('p-a', requestId);
    return answers();
  };
  const busy = (cpuPercent: number) => ({ cpuPercent, memUsedMb: 100, memTotalMb: 1000, load1m: 0 });

  pressure.reading = { ...pressure.reading, cpuPercent: 70 };
  telemetries.set('one', busy(20));
  const [onWorker] = place('r1');
  expect(workerOf(onWorker)).toBe('one');
  release('p-a', leaseOf(onWorker));

  pressure.reading = { ...pressure.reading, cpuPercent: 20 };
  telemetries.set('one', busy(70));
  const [busier] = place('r2');
  expect(workerOf(busier)).toBe('one'); // remote first, though the worker is busier
  release('p-a', leaseOf(busier));

  telemetries.set('one', busy(95));
  pressure.reading = { ...pressure.reading, cpuPercent: 80 };
  const [skipped] = place('r3');
  expect(workerOf(skipped)).toBeUndefined(); // saturated worker is skipped though this computer is busier
  expect(leases.status().leases[0]).toMatchObject({ kind: 'agent', active: 1 });
});

/** Runs three checks of p-a at once (one per machine: 'one', 'two', this computer), ending each after its own time. */
function trainSpeeds(setup: ReturnType<typeof arbiter>, ms: { one: number; two: number; local: number }) {
  const { answers, askRemote, release, clock, leases } = setup;
  for (const id of ['a', 'b', 'c']) askRemote('p-a', id, 'test');
  const placed = answers();
  const machines = placed.map((each) => workerOf(each) ?? 'local');
  const by = { one: ms.one, two: ms.two, local: ms.local } as Record<string, number>;
  const start = clock.now;
  for (const [at, each] of placed.entries()) {
    clock.now = start + by[machines[at]!]!;
    leases.receive('p-a', { type: 'lease.renew', requestId: `r${at}`, leaseId: leaseOf(each), kind: 'test' });
    release('p-a', leaseOf(each));
  }
  answers();
  return machines;
}

test('fastest-check-placement: a heavy check goes to the machine that finished this project fastest, and spills to the next when it is busy', () => {
  const setup = arbiter({ cores: 8, vars: {} });
  const { answers, askRemote, store } = setup;
  const one = addWorker(store, 'one', { cores: 4, gb: 4 });
  const two = addWorker(store, 'two', { cores: 4, gb: 4 });
  const trained = trainSpeeds(setup, { one: 50_000, two: 20_000, local: 8_000 });
  expect(new Set(trained)).toEqual(new Set([one, two, 'local']));

  const where = () => {
    askRemote('p-a', `n${Math.random()}`, 'test');
    return answers().map((each) => workerOf(each) ?? 'local');
  };
  // fastest first; this computer has two check slots; once full, the next check spills to the next fastest with room
  expect([where(), where(), where(), where()].flat()).toEqual(['local', 'local', two, one]);
});

test('clean-duration-recording: a check lease that lapsed or was lost with its worker does not teach the speeds', () => {
  const setup = arbiter({ cores: 64, vars: {} });
  const { answers, askRemote, store, clock, leases, release } = setup;
  const one = addWorker(store, 'one', { cores: 4, gb: 4 });
  addWorker(store, 'two', { cores: 4, gb: 4 });
  trainSpeeds(setup, { one: 20_000, two: 25_000, local: 30_000 });
  const place = (requestId: string) => {
    askRemote('p-a', requestId, 'test');
    const [grant] = answers();
    return { leaseId: leaseOf(grant), on: workerOf(grant) };
  };

  // a check on the fastest worker lapses (never renewed) and is released 10 minutes later: counted, it would make
  // `one` the slowest (20 s → 32 s) and send the next check elsewhere
  const lapsed = place('lapsed');
  expect(lapsed.on).toBe(one);
  clock.now += 10 * 60_000;
  leases.tick();
  release('p-a', lapsed.leaseId);
  answers();
  const afterLapse = place('after-lapse');
  expect(afterLapse.on).toBe(one);
  clock.now += 10_000;
  release('p-a', afterLapse.leaseId);

  // a check held 50 s when its worker disconnects is cancelled, and its late release is ignored: counted, it would
  // make `one` slower (→ 26 s) than `two`
  const lost = place('lost');
  expect(lost.on).toBe(one);
  clock.now += 50_000;
  store.workers.setStatus(one, 'offline');
  leases.workersChanged();
  release('p-a', lost.leaseId);
  store.workers.setStatus(one, 'online');
  leases.workersChanged();
  answers();
  expect(place('after-disconnect').on).toBe(one);
});

test('agent-offloading-preserved: an AI turn still goes to a worker with room before this computer, however fast this computer is', () => {
  const setup = arbiter({ cores: 64, vars: {} });
  const { answers, askRemote, store } = setup;
  const one = addWorker(store, 'one', { cores: 4, gb: 4 });
  addWorker(store, 'two', { cores: 4, gb: 4 });
  trainSpeeds(setup, { one: 50_000, two: 50_000, local: 5_000 });
  askRemote('p-a', 'turn');
  expect(answers().map(workerOf)).toEqual([one]);
});

test('lease-arbiter-remote-integration: a job that can run remotely falls back to this computer until a worker appears', () => {
  const { answers, ask, askRemote, store, leases } = arbiter();
  askRemote('p-a', 'a1'); // no worker yet
  expect(answers()).toEqual([granted('p-a', 'a1')]); // here, as before

  addWorker(store, 'one', { cores: 2, gb: 2 });
  leases.workersChanged();
  askRemote('p-c', 'c1');
  const [grantC] = answers();
  expect(grantC).toEqual(granted('p-c', 'c1'));
  expect(workerOf(grantC)).toBe('one');

  // the worker is full and so is this computer: both kinds of request wait, in one fair queue
  askRemote('p-b', 'b1');
  ask('p-b', 'b2');
  expect(answers()).toEqual([]);
  expect(leases.status().leases[0]).toEqual({ kind: 'agent', active: 1, waiting: 2, cap: 1 });

  // a worker with only codex takes the codex turn, not the claude one ahead of it in the queue
  askRemote('p-d', 'd1', 'agent', 'codex');
  expect(answers()).toEqual([]);
  addWorker(store, 'two', { tools: [{ name: 'codex', ready: true, signedIn: true }] });
  leases.workersChanged();
  const placed = answers();
  expect(placed).toEqual([granted('p-d', 'd1')]);
  expect(workerOf(placed[0])).toBe('two');
});

test('lease-arbiter-remote-integration: a disconnected worker cancels its leases without moving them here or raising the local cap', () => {
  const { answers, ask, askRemote, store, leases, placementsEnded } = arbiter();
  const one = addWorker(store, 'one');
  ask('p-b', 'local');
  askRemote('p-a', 'a1');
  const [, grantA] = answers();
  const leaseId = leaseOf(grantA);
  expect([leases.placementOf('p-a', leaseId), leases.placementOf('p-b', leaseId)]).toEqual([one, undefined]);

  // another project can neither renew nor release it, and its owner renews it on the worker's scope
  leases.receive('p-b', { type: 'lease.release', leaseId });
  leases.receive('p-b', { type: 'lease.renew', requestId: 'r0', leaseId, kind: 'agent' });
  leases.receive('p-a', { type: 'lease.renew', requestId: 'r1', leaseId, kind: 'agent' });
  expect(answers()).toEqual([
    ['p-b', { type: 'lease.deny', requestId: 'r0', reason: 'expired' }],
    ['p-a', { type: 'lease.grant', requestId: 'r1', leaseId }],
  ]);

  store.workers.setStatus(one, 'offline');
  leases.workersChanged();
  expect(answers()).toEqual([['p-a', { type: 'lease.cancel', leaseId }]]);
  expect(placementsEnded).toEqual([leaseId]);
  expect(leases.status().leases[0]).toEqual({ kind: 'agent', active: 1, waiting: 0, cap: 1 });
  leases.receive('p-a', { type: 'lease.renew', requestId: 'r2', leaseId, kind: 'agent' });
  expect(answers()).toEqual([['p-a', { type: 'lease.deny', requestId: 'r2', reason: 'expired' }]]);
});

/** A worker on `os`, running release `version`. */
function addMachine(store: ReturnType<typeof arbiter>['store'], name: string, os: string, version = 'v3.40.0') {
  const id = addWorker(store, name, { cores: 2, gb: 2 });
  store.workers.setCapabilities(id, { ...store.workers.list().find((worker) => worker.id === id)!.capabilities!, os, version });
  return id;
}

test('governor-matches-machine-needs: a need picks only matching machines, waits when they are busy and names the cause when none match', () => {
  const { answers, askNeed, ask, release, store, leases, pressure } = arbiter({ machine: { os: 'linux', arch: 'x64' } });
  const deny = (requestId: string, detail: object) => ['p-a', { type: 'lease.deny', requestId, reason: 'no_match', detail }];

  // nothing connected: this computer is the wrong OS
  askNeed('p-a', 'n0', { os: ['darwin'] });
  expect(answers()).toEqual([deny('n0', { cause: 'none_connected' })]);
  // a request with no need is unaffected
  ask('p-a', 'plain');
  release('p-a', leaseOf(answers()[0]));

  // wrong-OS and outdated workers are excluded; a registered one that is offline is named
  addMachine(store, 'linux-box', 'linux');
  askNeed('p-a', 'n1', { os: ['darwin'] });
  expect(answers()).toEqual([deny('n1', { cause: 'unsupported_os' })]);
  const old = addMachine(store, 'old-mac', 'darwin', 'v3.1.0');
  askNeed('p-a', 'n2', { os: ['darwin'] });
  expect(answers()).toEqual([deny('n2', { cause: 'worker_outdated' })]);
  store.workers.setStatus(old, 'offline');
  askNeed('p-a', 'n3', { os: ['darwin'] });
  expect(answers()).toEqual([deny('n3', { cause: 'worker_outdated' })]);
  askNeed('p-a', 'n4', { os: ['linux'], labels: ['gpu'] });
  expect(answers()).toEqual([deny('n4', { cause: 'missing_label', missing: ['gpu'] })]);
  // this computer's own stored labels count too
  store.workers.setLocalLabels(['gpu']);
  askNeed('p-a', 'n5', { os: ['linux'], labels: ['gpu'] });
  const local = answers().at(-1);
  expect(local?.[1]).toEqual(expect.objectContaining({ type: 'lease.grant' }));
  release('p-a', leaseOf(local));
  store.workers.setLocalLabels([]);

  // a matching worker that is busy keeps the request waiting, and it is placed once the slot frees
  const mac = addMachine(store, 'mac', 'darwin');
  askNeed('p-a', 'g1', { os: ['darwin'] });
  const [first] = answers();
  expect(first?.[1]).toEqual(expect.objectContaining({ type: 'lease.grant', workerId: mac }));
  askNeed('p-a', 'g2', { os: ['darwin'] });
  expect(answers()).toEqual([]);
  release('p-a', leaseOf(first));
  expect(answers()).toEqual([granted('p-a', 'g2')]);

  // the last match disconnecting refuses the waiter on the next pass
  askNeed('p-a', 'w1', { os: ['darwin'] });
  store.workers.setStatus(mac, 'offline');
  leases.workersChanged();
  expect(answers().slice(-1)).toEqual([deny('w1', { cause: 'offline' })]);

  // under disk pressure a need is still matched: a worker that fits is used, none that fits is refused at once
  store.workers.setStatus(mac, 'online');
  pressure.hardFloor = 'disk';
  askNeed('p-a', 'd1', { os: ['darwin'] });
  expect(answers()).toEqual([granted('p-a', 'd1')]);
  askNeed('p-a', 'd2', { os: ['windows'] });
  expect(answers()).toEqual([deny('d2', { cause: 'unsupported_os' })]);
});
