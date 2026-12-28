// Which remote worker a job may be placed on, and how full each one is. It grants nothing itself: the lease arbiter
// keeps the queue and the fair order, and asks here where a waiting job could run.
import { compareSemver, matchMachine, parseSemver, type MachineNeed, type ServerToEngine, type WorkerCapabilities, type WorkerRunnableAiTool, type WorkerTelemetry } from '@relay-v3/contract';
import type { GlobalStore } from '@relay-v3/storage';

/** What a placed job is: an AI agent turn (light) or a full-suite test check (heavy). */
export type WorkKind = 'agent' | 'test';

// One agent turn per 2 cores and 2 GB; one test check per 4 cores and 4 GB.
const PER_JOB: Record<WorkKind, { cores: number; mb: number }> = { agent: { cores: 2, mb: 2048 }, test: { cores: 4, mb: 4096 } };

/** Whether a worker reports `tool` installed and not signed out. */
const has = ({ tools }: WorkerCapabilities, tool: WorkerRunnableAiTool): boolean =>
  tools.some((each) => each.name === tool && each.ready && each.signedIn !== false);

/** How many jobs of `kind` a worker runs at once, at least one. `agent` is also the worker's total, every kind counted. */
export const workerSlots = ({ cpuCores, memoryMb }: WorkerCapabilities, kind: WorkKind = 'agent'): number =>
  Math.max(1, Math.min(Math.floor(cpuCores / PER_JOB[kind].cores), Math.floor(memoryMb / PER_JOB[kind].mb)));

/** A machine at or past this share of processor or memory takes no more work. */
const SATURATED = 0.9;

/** What is known of one machine's load: its slots, and its live processor and memory when reported. */
export interface LoadReading {
  readonly jobs: number;
  readonly slots: number;
  readonly cpuPercent?: number | undefined;
  readonly memUsedRatio?: number | undefined;
}

/**
 * How loaded a machine is, 0 (idle) to 1: its tighter of slot share and processor (memory only saturates: file caching routinely fills it). Infinity when it has no
 * free slot or its processor or memory is saturated, so it never wins against a machine with room.
 */
export function loadScore({ jobs, slots, cpuPercent = 0, memUsedRatio = 0 }: LoadReading): number {
  const share = jobs / slots;
  if (share >= 1 || cpuPercent / 100 >= SATURATED || memUsedRatio >= SATURATED) return Infinity;
  return Math.max(share, cpuPercent / 100);
}

const telemetryLoad = (telemetry: WorkerTelemetry | undefined): Pick<LoadReading, 'cpuPercent' | 'memUsedRatio'> =>
  telemetry ? { cpuPercent: telemetry.cpuPercent, memUsedRatio: telemetry.memUsedMb / telemetry.memTotalMb } : {};

/** Why no machine fits a job's `need`, as `lease.deny` carries it. */
export type NoMatch = NonNullable<Extract<ServerToEngine, { type: 'lease.deny' }>['detail']>;

/** The oldest worker release that reads a project's environment file; an older daemon would run the job without it. */
const MIN_ENVIRONMENT_WORKER = parseSemver('3.33.0')!;

/** Which unmet need to report when machines fail in different ways: the one closest to being fixable first. */
const CAUSE_ORDER: readonly NoMatch['cause'][] = ['missing_label', 'offline', 'worker_outdated', 'none_connected', 'unsupported_os'];

/** The cause `matchMachine` gives for a machine it ruled out (an architecture mismatch reads as an unsupported platform). */
export function refusalOf(match: Extract<ReturnType<typeof matchMachine>, { ok: false }>): NoMatch {
  return match.reason === 'missing_label' ? { cause: 'missing_label', missing: match.missing } : { cause: 'unsupported_os' };
}

/** The most fixable of `causes`, or `none_connected` when there are none. */
export function closest(causes: readonly NoMatch[]): NoMatch {
  return CAUSE_ORDER.flatMap((cause) => causes.filter((each) => each.cause === cause).slice(0, 1))[0] ?? { cause: 'none_connected' };
}

export interface Choice {
  /** Whether any online, unpaused worker that is not provisioning has reported its capabilities (and fits the `need`, when asked), busy or not. */
  readonly qualified: boolean;
  /** Why no worker fits the `need`; set only when one was asked for and none does. */
  readonly unmet?: NoMatch | undefined;
  /** The least loaded of those with room, if any; `load` is its {@link loadScore}. */
  readonly worker?: Placed | undefined;
  /** Every worker with room for the job, `worker` among them; lets a heavy check weigh them by speed. */
  readonly roomy: readonly Placed[];
}

interface Placed {
  readonly id: string;
  readonly slots: number;
  readonly load: number;
}

type Workers = Pick<GlobalStore['workers'], 'list'>;
type Listed = ReturnType<Workers['list']>[number];

const online = (worker: Listed): boolean => worker.status === 'online';

export class WorkerPool {
  /** The leases running on a worker now, by lease id. */
  private readonly placed = new Map<string, { readonly workerId: string; readonly projectId: string; readonly kind: WorkKind }>();

  constructor(
    private readonly workers: Workers,
    private readonly telemetries: () => ReadonlyMap<string, WorkerTelemetry> = () => new Map(),
    private readonly provisioning: (workerId: string) => boolean = () => false,
  ) {}

  /**
   * One reading for one pass over a queue: the workers are read at most once. Every online worker that has reported
   * its capabilities and is neither paused nor
   * provisioning is open to every project; naming a `tool` keeps only those that have it, and a `need` only those whose
   * machine and release fit it. The load is counted live, so a choice made after `occupy` sees it.
   */
  survey(kind: WorkKind = 'agent', tool?: WorkerRunnableAiTool, need?: MachineNeed): () => Choice {
    let listed: Listed[] | undefined;
    return () => {
      listed ??= this.workers.list();
      const fit = listed.flatMap((worker) => (this.open(worker) && worker.capabilities && (!tool || has(worker.capabilities, tool)) && (!need || !this.unfit(worker, need)) ? [{ id: worker.id, slots: workerSlots(worker.capabilities), kindSlots: workerSlots(worker.capabilities, kind) }] : []));
      const unmet = need && fit.length === 0 ? closest(listed.length === 0 ? [] : listed.flatMap((worker) => this.unfit(worker, need) ?? [])) : undefined;
      const roomy = this.withRoom(fit, kind);
      return { qualified: fit.length > 0, unmet, worker: leastLoaded(roomy), roomy: roomy.map(({ worker }) => worker) };
    };
  }

  private open(worker: Listed): boolean {
    return online(worker) && !worker.paused && !this.provisioning(worker.id);
  }

  /** Why `worker` cannot run a job with `need`; undefined when it can. A worker that fits but is not serving counts as offline. */
  private unfit(worker: Listed, need: MachineNeed): NoMatch | undefined {
    const { capabilities } = worker;
    if (!capabilities) return { cause: 'offline' };
    const match = matchMachine(need, { os: capabilities.os, arch: capabilities.arch, labels: worker.labels });
    if (!match.ok) return refusalOf(match);
    const version = capabilities.version === undefined ? null : parseSemver(capabilities.version);
    if (!version || compareSemver(version, MIN_ENVIRONMENT_WORKER) < 0) return { cause: 'worker_outdated' };
    return this.open(worker) ? undefined : { cause: 'offline' };
  }

  occupy(leaseId: string, workerId: string, projectId: string, kind: WorkKind = 'agent'): void {
    this.placed.set(leaseId, { workerId, projectId, kind });
  }

  vacate(leaseId: string): void {
    this.placed.delete(leaseId);
  }

  /** How many jobs (of `kind`, or all when omitted) each worker is running now; a worker with none is absent. */
  running(kind?: WorkKind): Map<string, number> {
    const running = new Map<string, number>();
    for (const placed of this.placed.values()) if (!kind || placed.kind === kind) running.set(placed.workerId, (running.get(placed.workerId) ?? 0) + 1);
    return running;
  }

  /** The leases whose worker has gone offline, been revoked or removed. A paused worker keeps its own until they end. */
  lost(): string[] {
    if (this.placed.size === 0) return [];
    const byId = new Map<string, Listed>(this.workers.list().map((worker) => [worker.id, worker]));
    return [...this.placed].flatMap(([leaseId, { workerId }]) => {
      const worker = byId.get(workerId);
      return worker && online(worker) ? [] : [leaseId];
    });
  }

  /** The workers with room for `kind`: not at their cap for it or overall, not saturated. */
  private withRoom(fit: readonly { id: string; slots: number; kindSlots: number }[], kind: WorkKind): Roomy[] {
    const running = this.running();
    const ofKind = this.running(kind);
    const telemetries = this.telemetries();
    const roomy: Roomy[] = [];
    for (const { id, slots, kindSlots } of fit) {
      const jobs = running.get(id) ?? 0;
      if ((ofKind.get(id) ?? 0) >= kindSlots) continue;
      const load = loadScore({ jobs, slots, ...telemetryLoad(telemetries.get(id)) });
      if (load !== Infinity) roomy.push({ worker: { id, slots, load }, jobs });
    }
    return roomy;
  }
}

interface Roomy {
  readonly worker: Placed;
  readonly jobs: number;
}

/** The worker with the lowest {@link loadScore}, then the fewest jobs; none when there are none. */
function leastLoaded(roomy: readonly Roomy[]): Placed | undefined {
  let best: Roomy | undefined;
  for (const each of roomy) if (!best || each.worker.load < best.worker.load || (each.worker.load === best.worker.load && each.jobs < best.jobs)) best = each;
  return best?.worker;
}
