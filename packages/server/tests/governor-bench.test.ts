// M43 governor stress bench (M43/08): many projects contend for the host through one `LeaseArbiter` while the
// server's event loop is watched with `monitorEventLoopDelay()`. It proves that
//   - a CPU hog granted a `test` lease runs pinned by `taskset` to its slot's cores, however many threads it starts;
//   - a bad-actor project flooding requests has its excess refused with `cap` past `MAX_WAITERS_PER_PROJECT`, and never
//     starves the modest projects, every one of whose requests is granted promptly;
//   - every request gets exactly one answer, and the event loop's p99 lag stays under 25 ms throughout.
// The lag is only the server's own when nothing else loads the host, so this file runs alone (BENCH_TESTS).
import type { RunId, ServerToEngine } from '@relay-v3/contract';
import { spawn } from 'node:child_process';
import { accessSync, constants } from 'node:fs';
import { monitorEventLoopDelay, type IntervalHistogram } from 'node:perf_hooks';
import { expect, test } from 'vitest';
import { controlStore, testGovernor } from './control/fixture';
import { ResourceGovernor, type LeaseKind } from '../src/control/governor';
import { LeaseArbiter, MAX_WAITERS_PER_PROJECT } from '../src/control/leases';
import { parseCpuList, usableCpus, type HostPressure, type PressureReading } from '../src/control/pressure';

const RUN = 'run-bench' as RunId;
const P99_LAG_MS = 25;
const BAD = 'p-a';
const MODEST = ['p-b', 'p-c', 'p-d', 'p-e'] as const;
type Grant = Extract<ServerToEngine, { type: 'lease.grant' }>;
type Deny = Extract<ServerToEngine, { type: 'lease.deny' }>;

/** Watches the event loop until `stop()`, which says its p99 lag in milliseconds. */
function watchLag(): { stop(): number } {
  const histogram: IntervalHistogram = monitorEventLoopDelay({ resolution: 5 });
  histogram.enable();
  return {
    stop() {
      histogram.disable();
      return histogram.percentile(99) / 1e6;
    },
  };
}

const turn = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

interface Tally { asked: number; granted: number; denied: Record<string, number>; waits: number[] }

/** One round's asks: ten more from the bad actor, and one from each modest project every fourth round. */
function askRound(ask: (projectId: string) => void, round: number): void {
  for (let at = 0; at < 10; at += 1) ask(BAD);
  if (round % 4 === 0) for (const id of MODEST) ask(id);
}

/** Counts `answer` in `tally` (a grant with how long it waited); says the granted lease's id, if it was one. */
function tally(into: Tally, answer: ServerToEngine, waitedMs: number): string | null {
  if (answer.type === 'lease.deny') into.denied[answer.reason] = (into.denied[answer.reason] ?? 0) + 1;
  if (answer.type !== 'lease.grant') return null;
  into.granted += 1;
  into.waits.push(waitedMs);
  return answer.leaseId;
}

/**
 * The flood: `p-a` asks for 200 `kind` leases at once and 10 more every round; each modest project asks for one every
 * fourth round. Each round the clock moves a second, the two oldest leases end, and the event loop turns. Runs until
 * every queue has drained; says what each project asked, was granted and refused, and how long its grants waited.
 */
async function flood(kind: LeaseKind, rounds = 150) {
  const clock = { now: 1_000 };
  const { governor } = testGovernor(20, { RELAY_AGENT_CAP: '4', RELAY_CHAT_CAP: '4' });
  const store = controlStore(clock);
  for (const id of MODEST.slice(1)) store.projects.add({ id, name: id, path: `/projects/${id}`, position: 9 });
  const tallies = new Map<string, Tally>([BAD, ...MODEST].map((id) => [id, { asked: 0, granted: 0, denied: {}, waits: [] }]));
  const askedAt = new Map<string, number>();
  const answered = new Map<string, number>();
  const held: { projectId: string; leaseId: string }[] = [];
  let maxBadWaiting = 0;
  const leases = new LeaseArbiter(store, {
    governor, ttlMs: 10 * 60_000, maxWaitMs: 60 * 60_000, now: () => clock.now,
    send: (projectId, answer) => {
      const key = `${projectId}/${(answer as Grant | Deny).requestId}`;
      answered.set(key, (answered.get(key) ?? 0) + 1);
      const grant = tally(tallies.get(projectId)!, answer, clock.now - askedAt.get(key)!);
      if (grant) held.push({ projectId, leaseId: grant });
    },
  });
  let seq = 0;
  const ask = (projectId: string): void => {
    const requestId = `r${(seq += 1)}`;
    askedAt.set(`${projectId}/${requestId}`, clock.now);
    tallies.get(projectId)!.asked += 1;
    leases.receive(projectId, { type: 'lease.request', requestId, kind, runId: RUN });
  };
  const waiting = () => leases.status().leases.find((each) => each.kind === kind)!.waiting;

  for (let at = 0; at < 200; at += 1) ask(BAD);
  for (let round = 0; round < rounds || waiting() > 0; round += 1) {
    clock.now += 1_000;
    if (round < rounds) askRound(ask, round);
    const bad = leases.status().projects.find((each) => each.projectId === BAD);
    maxBadWaiting = Math.max(maxBadWaiting, bad?.waitingLeases ?? 0);
    for (const lease of held.splice(0, 2)) leases.receive(lease.projectId, { type: 'lease.release', leaseId: lease.leaseId });
    leases.tick();
    await turn();
  }
  return { tallies, answered, askedCount: askedAt.size, maxBadWaiting, cap: governor.capFor(kind) };
}

for (const kind of ['agent', 'test'] as const) {
  test(`bad actor: a project flooding ${kind} leases is capped at ${MAX_WAITERS_PER_PROJECT} waiting, never starves the modest projects, and the loop stays under ${P99_LAG_MS} ms p99`, async () => {
    const lag = watchLag();
    const { tallies, answered, askedCount, maxBadWaiting, cap } = await flood(kind);
    const p99 = lag.stop();
    expect(cap).toBeGreaterThan(0);

    // Every request is answered exactly once: granted, or refused at once with `cap`.
    expect(answered.size).toBe(askedCount);
    expect([...answered.values()].every((count) => count === 1)).toBe(true);

    // The bad actor's excess is refused with `cap` and nothing else; its queue never grows past the per-project bound.
    const bad = tallies.get(BAD)!;
    expect(Object.keys(bad.denied)).toEqual(['cap']);
    expect(bad.denied.cap).toBeGreaterThan(bad.asked / 2);
    expect(bad.granted + bad.denied.cap!).toBe(bad.asked);
    expect(maxBadWaiting).toBeLessThanOrEqual(MAX_WAITERS_PER_PROJECT);
    expect(bad.granted).toBeGreaterThan(0);

    // Every modest request is granted, none refused, and none waits behind the flood: the next freed slot is theirs.
    for (const id of MODEST) {
      const modest = tallies.get(id)!;
      expect(modest).toMatchObject({ granted: modest.asked, denied: {} });
      expect(modest.asked).toBeGreaterThan(0);
      expect(Math.max(...modest.waits)).toBeLessThanOrEqual(2_000);
      expect(modest.granted / modest.asked).toBeGreaterThan(bad.granted / bad.asked);
    }
    const meanWait = (waits: readonly number[]) => waits.reduce((sum, wait) => sum + wait, 0) / waits.length;
    expect(meanWait(MODEST.flatMap((id) => tallies.get(id)!.waits))).toBeLessThan(meanWait(bad.waits));

    expect(p99).toBeLessThan(P99_LAG_MS);
  });
}

/** `taskset` in a fixed system folder, as the engine's containment finds it; null when absent. */
function taskset(): string | null {
  for (const dir of ['/usr/bin', '/bin']) {
    try {
      accessSync(`${dir}/taskset`, constants.X_OK);
      return `${dir}/taskset`;
    } catch {
      // not here
    }
  }
  return null;
}

const TASKSET = process.platform === 'linux' ? taskset() : null;
const GB = 1024 ** 3;

/** A host at normal pressure, as the governor reads it. */
const calm: HostPressure = {
  current: (): PressureReading => ({ level: 'normal', cpuPercent: 10, load1m: 0.5, loadPerCore: 0.1, memAvailableBytes: 8 * GB, memTotalBytes: 16 * GB, diskFreeBytes: 100 * GB }),
  floor: () => null,
};

/**
 * A hog: twice as many busy worker threads as the cores it is meant to have (at least four) for 700 ms; it prints the
 * CPUs it may run on, what `os.availableParallelism()` says, and the CPU time all its threads used over its wall time.
 */
const HOG = `
const { Worker } = require('node:worker_threads');
const { availableParallelism } = require('node:os');
const threads = Number(process.argv[1]);
const started = Date.now();
const busy = 'const end = Date.now() + 700; while (Date.now() < end) {}';
let left = threads;
for (let at = 0; at < threads; at += 1) new Worker(busy, { eval: true }).once('exit', () => {
  if ((left -= 1) > 0) return;
  const { user, system } = process.cpuUsage();
  const allowed = /^Cpus_allowed_list:\\s*(\\S+)/m.exec(require('node:fs').readFileSync('/proc/self/status', 'utf8'))[1];
  console.log(JSON.stringify({ allowed, parallelism: availableParallelism(), cpuMs: (user + system) / 1000, wallMs: Date.now() - started }));
});
`;

function run(file: string, args: readonly string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(file, args, { stdio: ['ignore', 'pipe', 'inherit'], shell: false });
    let out = '';
    child.stdout.setEncoding('utf8').on('data', (chunk: string) => (out += chunk));
    child.once('error', reject);
    child.once('close', (code) => (code === 0 ? resolve(out) : reject(new Error(`exited ${code}`))));
  });
}

test.skipIf(TASKSET === null || usableCpus().length < 4)(`taskset holds a multi-threaded CPU hog to its test slot's cores while the server loop stays under ${P99_LAG_MS} ms p99`, async () => {
  const clock = { now: 1_000 };
  const governor = new ResourceGovernor({ cpus: usableCpus(), pressure: calm });
  const grants: Grant[] = [];
  const leases = new LeaseArbiter(controlStore(clock), {
    governor, ttlMs: 60_000, now: () => clock.now,
    send: (_, answer) => answer.type === 'lease.grant' && grants.push(answer),
  });
  leases.receive('p-a', { type: 'lease.request', requestId: 'hog', kind: 'test', runId: RUN });
  const budget = grants[0]?.resourceBudget;
  expect(budget?.cpuSet).toBeDefined();
  const { cpuCores, cpuSet } = budget!;
  const slot = parseCpuList(cpuSet!);
  expect(slot).toHaveLength(cpuCores);
  // the slot is disjoint from the server's reserved headroom
  expect(slot.some((cpu) => governor.partition.reserved.includes(cpu))).toBe(false);
  const threads = Math.max(4, cpuCores * 2);

  // The server keeps arbitrating other projects while the hog runs; its loop is watched the whole time.
  const lag = watchLag();
  const hog = run(TASKSET!, ['-c', '--', cpuSet!, process.execPath, '-e', HOG, String(threads)]);
  let done = false;
  void hog.finally(() => (done = true)).catch(() => undefined);
  let asked = 0;
  while (!done) {
    clock.now += 100;
    leases.receive('p-b', { type: 'lease.request', requestId: `b${(asked += 1)}`, kind: 'agent', runId: RUN });
    leases.tick();
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
  const p99 = lag.stop();
  const measured = JSON.parse((await hog).trim()) as { allowed: string; parallelism: number; cpuMs: number; wallMs: number };

  expect(parseCpuList(measured.allowed)).toEqual(slot);
  // Node's own view of the host shrinks to the slot: a runner sizing its workers by it stays inside the budget.
  expect(measured.parallelism).toBe(cpuCores);
  // However many threads it started, the hog used at most its cores' worth of CPU time (plus scheduling slack).
  expect(threads).toBeGreaterThan(cpuCores);
  expect(measured.cpuMs / measured.wallMs).toBeLessThanOrEqual(cpuCores * 1.1 + 0.25);
  expect(p99).toBeLessThan(P99_LAG_MS);
}, 20_000);
