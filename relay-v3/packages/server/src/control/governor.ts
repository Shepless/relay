import type { RpcOutput, ServerToEngine } from '@relay-v3/contract';
import type { HardFloor, HostPressure, PressureLevel } from './pressure';

export type LeaseKind = 'agent' | 'chat' | 'test';
export type ResourceBudget = NonNullable<Extract<ServerToEngine, { type: 'lease.grant' }>['resourceBudget']>;
export type GovernorStatus = NonNullable<RpcOutput<'global.server.status'>['governor']>;
type ProjectStatus = GovernorStatus['projects'][number];

/**
 * How the usable CPUs are split: `reserved` is headroom for the server and its engines (never pinned to a job), each
 * of `testSlots` is a disjoint CPU set for one test run, and `agentPool` is shared by every builder. A host with too
 * few cores to keep them apart lets the agent pool overlap the test slots.
 */
export interface CorePartition {
  readonly usable: readonly number[];
  readonly reserved: readonly number[];
  readonly testSlots: readonly (readonly number[])[];
  readonly agentPool: readonly number[];
  /** Every core a job may run on: the usable ones less the reserved headroom. */
  readonly work: readonly number[];
}

/** Splits `cpus` (the `Cpus_allowed_list`) into headroom, disjoint test slots and the agent pool. */
export function partitionCores(cpus: readonly number[]): CorePartition {
  const usable = [...new Set(cpus)].sort((a, b) => a - b);
  const n = usable.length;
  // headroom: none on one core (nothing to keep), one up to 8, then an eighth, at most four
  const reservedCount = n <= 1 ? 0 : Math.min(4, Math.max(1, Math.floor(n / 8)));
  const reserved = usable.slice(0, reservedCount);
  const work = usable.slice(reservedCount);
  const slotCores = work.length >= 16 ? 4 : work.length >= 6 ? 2 : 1;
  // tests take at most half the work cores, from the top, always at least one slot
  const slotCount = Math.max(1, Math.floor(Math.floor(work.length / 2) / slotCores));
  const testSlots = Array.from({ length: slotCount }, (_, slot) => {
    const end = work.length - slot * slotCores;
    return work.slice(Math.max(0, end - slotCores), end);
  }).filter((slot) => slot.length > 0);
  const testCores = new Set(testSlots.flat());
  const apart = work.filter((cpu) => !testCores.has(cpu));
  return { usable, reserved, testSlots: testSlots.length > 0 ? testSlots : [usable], agentPool: apart.length > 0 ? apart : work.length > 0 ? work : usable, work: work.length > 0 ? work : usable };
}

/** `[0,1,2,3,6]` as `taskset -c` takes it: `0-3,6`. */
export function cpuListOf(cpus: readonly number[]): string {
  const runs: string[] = [];
  let at = 0;
  while (at < cpus.length) {
    let end = at;
    while (end + 1 < cpus.length && cpus[end + 1] === cpus[end]! + 1) end += 1;
    runs.push(end === at ? `${cpus[at]}` : `${cpus[at]}-${cpus[end]}`);
    at = end + 1;
  }
  return runs.join(',');
}

type EnvVars = Readonly<Record<string, string | undefined>>;

/**
 * Each kind's cap on an unpressed host. `test` is the number of disjoint test slots (`RELAY_TEST_CAP` may lower it,
 * never raise it past the slots); `agent` and `chat` scale with the cores, unless `RELAY_AGENT_CAP` or
 * `RELAY_CHAT_CAP` sets one to a positive whole number.
 */
export function baseCaps(partition: CorePartition, vars: EnvVars): Readonly<Record<LeaseKind, number>> {
  const set = (key: string): number | null => {
    const value = Math.floor(Number(vars[key]));
    return Number.isFinite(value) && value > 0 ? value : null;
  };
  const cores = partition.usable.length;
  return {
    agent: set('RELAY_AGENT_CAP') ?? Math.max(4, Math.min(12, Math.floor(cores / 2))),
    chat: set('RELAY_CHAT_CAP') ?? Math.max(4, Math.min(8, cores)),
    test: Math.min(partition.testSlots.length, set('RELAY_TEST_CAP') ?? partition.testSlots.length),
  };
}

const MB = 1024 ** 2;
/** The least memory a budget names: below it a Node test run cannot start. */
const MIN_MEMORY_MB = 512;
const NICE: Readonly<Record<'agent' | 'test', Readonly<Record<PressureLevel, number>>>> = {
  agent: { normal: 10, elevated: 12, saturated: 15, critical: 19 },
  test: { normal: 5, elevated: 10, saturated: 15, critical: 19 },
};

interface GovernorOptions {
  readonly cpus: readonly number[];
  readonly pressure: HostPressure;
  /** The environment the cap overrides are read from. */
  readonly vars?: EnvVars;
}

/**
 * The host's resource governor: it partitions the usable cores, says how many leases of each kind the host takes at
 * its present pressure, and sizes each grant's `resourceBudget`. Chats are exempt from CPU pressure (a person waits on
 * them); only a hard floor holds them. Under pressure `agent` and `test` shrink, never below one `test` slot while
 * the host is above its hard floors, so a pipeline can always make progress.
 */
export class ResourceGovernor {
  readonly partition: CorePartition;
  readonly caps: Readonly<Record<LeaseKind, number>>;

  constructor(private readonly options: GovernorOptions) {
    this.partition = partitionCores(options.cpus);
    this.caps = baseCaps(this.partition, options.vars ?? {});
  }

  get level(): PressureLevel {
    return this.options.pressure.current().level;
  }

  floor(): HardFloor | null {
    return this.options.pressure.floor();
  }

  /** How many live leases of `kind` the host takes now, at its present pressure (0 below a hard floor). */
  capFor(kind: LeaseKind): number {
    if (this.floor() !== null) return 0;
    const base = this.caps[kind];
    if (kind === 'chat') return base;
    const level = this.level;
    if (kind === 'test') return level === 'normal' ? base : level === 'elevated' ? Math.max(1, Math.ceil(base / 2)) : 1;
    if (level === 'normal') return base;
    if (level === 'elevated') return Math.max(1, Math.ceil(base / 2));
    return level === 'saturated' ? Math.max(1, Math.floor(base / 4)) : 0;
  }

  /** What a job granted a `kind` lease may use; a `test` lease names its slot. */
  budget(kind: LeaseKind, slot?: number): ResourceBudget {
    const reading = this.options.pressure.current();
    const host = {
      hostLoad1m: Math.round(reading.load1m * 100) / 100,
      hostCpuPercent: Math.min(100, Math.max(0, reading.cpuPercent)),
      pressure: reading.level,
    };
    const memoryMb = (share: number): number => Math.max(MIN_MEMORY_MB, Math.floor((reading.memAvailableBytes * 0.5) / share / MB));
    if (kind === 'chat') {
      return { cpuCores: this.partition.work.length, cpuSet: cpuListOf(this.partition.work), nice: 0, ioniceClass: 'best-effort', ...host };
    }
    const quiet = reading.level === 'saturated' || reading.level === 'critical';
    const ioniceClass = quiet ? 'idle' : 'best-effort';
    if (kind === 'test') {
      const cpus = this.partition.testSlots[slot ?? 0] ?? this.partition.testSlots[0]!;
      return { cpuCores: cpus.length, cpuSet: cpuListOf(cpus), memoryMb: memoryMb(this.caps.test), nice: NICE.test[reading.level], ioniceClass, ...host };
    }
    const pool = this.partition.agentPool;
    const share = reading.level === 'normal' ? 1 : reading.level === 'elevated' ? 2 : 4;
    return {
      cpuCores: Math.max(1, Math.ceil(pool.length / share)),
      cpuSet: cpuListOf(pool),
      memoryMb: memoryMb(this.caps.agent),
      nice: NICE.agent[reading.level],
      ioniceClass,
      ...host,
    };
  }
}

const MINUTE_MS = 60_000;
const WINDOW_MINUTES = 60;

interface Bucket {
  minute: number;
  heldMs: number;
  waitMs: number;
  timeouts: number;
}

type Tally = 'heldMs' | 'waitMs' | 'timeouts';

/**
 * Each project's lease use over the last hour, in a fixed ring of 60 one-minute buckets: memory is O(projects active
 * in the hour), a project quiet for an hour is forgotten, and nothing is ever read from `project.db`.
 */
export class ProjectWindow {
  private readonly rings = new Map<string, Bucket[]>();

  add(projectId: string, tally: Tally, amount: number, at: number): void {
    if (!(amount > 0)) return;
    const minute = Math.floor(at / MINUTE_MS);
    let ring = this.rings.get(projectId);
    if (!ring) {
      ring = Array.from({ length: WINDOW_MINUTES }, () => ({ minute: -1, heldMs: 0, waitMs: 0, timeouts: 0 }));
      this.rings.set(projectId, ring);
    }
    const bucket = ring[minute % WINDOW_MINUTES]!;
    if (bucket.minute !== minute) Object.assign(bucket, { minute, heldMs: 0, waitMs: 0, timeouts: 0 });
    bucket[tally] += amount;
  }

  /** The last hour's totals for `projectId`. */
  totals(projectId: string, at: number): Pick<ProjectStatus, 'heldMs1h' | 'waitMs1h' | 'waitTimeouts1h'> {
    const since = Math.floor(at / MINUTE_MS) - WINDOW_MINUTES;
    const totals = { heldMs1h: 0, waitMs1h: 0, waitTimeouts1h: 0 };
    for (const bucket of this.rings.get(projectId) ?? []) {
      if (bucket.minute <= since) continue;
      totals.heldMs1h += bucket.heldMs;
      totals.waitMs1h += bucket.waitMs;
      totals.waitTimeouts1h += bucket.timeouts;
    }
    return totals;
  }

  /** The projects with anything in the last hour; the rest are forgotten. */
  projects(at: number): string[] {
    const since = Math.floor(at / MINUTE_MS) - WINDOW_MINUTES;
    for (const [projectId, ring] of this.rings) {
      if (ring.every((bucket) => bucket.minute <= since)) this.rings.delete(projectId);
    }
    return [...this.rings.keys()];
  }
}
