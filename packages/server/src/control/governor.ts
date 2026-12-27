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

/** The owner's overrides of the partition (`global.settings` `governor*`); unset or null sizes each from the cores. */
export interface CoreOverrides {
  readonly reservedCores?: number | null | undefined;
  readonly testSlots?: number | null | undefined;
  readonly coresPerTest?: number | null | undefined;
  /** Not part of the core split: how many slices one project builds at once. */
  readonly maxParallelSlices?: number | null | undefined;
}

/** The partition overrides `settings` names; a field `settings` leaves out stays undefined. */
export function coreOverridesOf(settings: RpcOutput<'global.settings.get'>['settings']): CoreOverrides {
  return {
    reservedCores: settings.governorReservedCores,
    testSlots: settings.governorTestSlots,
    coresPerTest: settings.governorCoresPerTest,
    maxParallelSlices: settings.governorMaxParallelSlices,
  };
}

const clamp = (value: number, least: number, most: number): number => Math.min(most, Math.max(least, Math.floor(value)));

/**
 * Splits `cpus` (the `Cpus_allowed_list`) into headroom, disjoint test slots and the agent pool. Each override is
 * clamped to the host: headroom always leaves a core, every slot keeps at least one core of its own, and slots never
 * take more cores than there are. Unset, a 20-core host keeps 2 back, pins 2 six-core test slots and shares 6.
 */
export function partitionCores(cpus: readonly number[], overrides: CoreOverrides = {}): CorePartition {
  const usable = [...new Set(cpus)].sort((a, b) => a - b);
  const n = usable.length;
  // headroom: none on one core (nothing to keep), one up to 8, then an eighth, at most four
  const reservedCount = overrides.reservedCores == null ? (n <= 1 ? 0 : Math.min(4, Math.max(1, Math.floor(n / 8)))) : clamp(overrides.reservedCores, 0, Math.max(0, n - 1));
  const reserved = usable.slice(0, reservedCount);
  const work = usable.slice(reservedCount);
  const { slotCores, slotCount } = slotSizing(work.length, overrides);
  const testSlots = Array.from({ length: slotCount }, (_, slot) => {
    const end = work.length - slot * slotCores;
    return work.slice(Math.max(0, end - slotCores), end);
  }).filter((slot) => slot.length > 0);
  const testCores = new Set(testSlots.flat());
  const apart = work.filter((cpu) => !testCores.has(cpu));
  return { usable, reserved, testSlots: testSlots.length > 0 ? testSlots : [usable], agentPool: apart.length > 0 ? apart : work.length > 0 ? work : usable, work: work.length > 0 ? work : usable };
}

/** How many cores each test slot gets and how many slots there are, out of `workCores`. */
function slotSizing(workCores: number, { testSlots, coresPerTest }: CoreOverrides): { slotCores: number; slotCount: number } {
  const room = Math.max(1, workCores);
  const autoCores = workCores >= 16 ? Math.min(8, Math.floor(workCores / 3)) : workCores >= 6 ? Math.max(2, Math.floor(workCores / 3)) : 1;
  // a slot count named without a size shrinks the slots to fit it, never below one core each
  const slotCores =
    coresPerTest != null ? clamp(coresPerTest, 1, room)
    : testSlots != null ? clamp(Math.min(autoCores, Math.floor(workCores / Math.max(1, testSlots))), 1, room)
    : autoCores;
  const fits = Math.max(1, Math.floor(workCores / slotCores));
  // unset, tests take at most two thirds of the work cores, always at least one slot
  const slotCount = clamp(testSlots ?? Math.floor(Math.floor((workCores * 2) / 3) / slotCores), 1, fits);
  return { slotCores, slotCount };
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

/** How many slices one project builds at once on a host of `cores` usable cores taking `agentCap` builders. */
function autoParallelSlices(cores: number, agentCap: number): number {
  const sized = cores <= 4 ? 2 : cores <= 8 ? 3 : clamp(agentCap / 2, 4, 6);
  return Math.min(agentCap, sized);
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
  /** The owner's partition overrides at start; `reconfigure` changes them live. */
  readonly overrides?: CoreOverrides;
}

/**
 * The host's resource governor: it partitions the usable cores, says how many leases of each kind the host takes at
 * its present pressure, and sizes each grant's `resourceBudget`. Chats are exempt from CPU pressure (a person waits on
 * them); only a hard floor holds them. Under pressure `agent` and `test` shrink, never below one `test` slot while
 * the host is above its hard floors, so a pipeline can always make progress.
 */
export class ResourceGovernor {
  private current!: {
    readonly partition: CorePartition;
    readonly caps: Readonly<Record<LeaseKind, number>>;
    readonly parallelSlices: { readonly auto: number; readonly effective: number };
  };

  constructor(private readonly options: GovernorOptions) {
    this.reconfigure(options.overrides ?? {});
  }

  get partition(): CorePartition {
    return this.current.partition;
  }

  get caps(): Readonly<Record<LeaseKind, number>> {
    return this.current.caps;
  }

  /**
   * Re-partitions the cores with `overrides`, live: caps and budgets follow at once. A lease already granted keeps
   * running; one whose test slot no longer exists is budgeted the first slot until it ends.
   */
  reconfigure(overrides: CoreOverrides): void {
    const partition = partitionCores(this.options.cpus, overrides);
    const caps = baseCaps(partition, this.options.vars ?? {});
    const auto = autoParallelSlices(partition.usable.length, caps.agent);
    const effective = overrides.maxParallelSlices == null ? auto : clamp(overrides.maxParallelSlices, 1, caps.agent);
    this.current = { partition, caps, parallelSlices: { auto, effective } };
  }

  /** Slices one project builds at once: the host's own figure and the one in force. Pressure is left to leases. */
  get parallelSlices(): { readonly auto: number; readonly effective: number } {
    return this.current.parallelSlices;
  }

  /** The host's live pressure, for comparing this computer's headroom with a worker's. */
  get pressure(): HostPressure {
    return this.options.pressure;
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
