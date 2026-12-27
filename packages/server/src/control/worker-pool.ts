// Which remote worker a job may be placed on, and how full each one is. It grants nothing itself: the lease arbiter
// keeps the queue and the fair order, and asks here where a waiting job could run.
import { unmetWorkerNeeds, type WorkerCapabilities, type WorkerRouting, type WorkerTelemetry } from '@relay-v3/contract';
import type { GlobalStore } from '@relay-v3/storage';

const CORES_PER_JOB = 4;
const MB_PER_JOB = 4096;

/** How many jobs a worker runs at once: one for each 4 cores and 4 GB it reported, and at least one. */
export const workerSlots = ({ cpuCores, memoryMb }: WorkerCapabilities): number =>
  Math.max(1, Math.min(Math.floor(cpuCores / CORES_PER_JOB), Math.floor(memoryMb / MB_PER_JOB)));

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
 * How loaded a machine is, 0 (idle) to 1: its tightest of slot share, processor and memory. Infinity when it has no
 * free slot or its processor or memory is saturated, so it never wins against a machine with room.
 */
export function loadScore({ jobs, slots, cpuPercent = 0, memUsedRatio = 0 }: LoadReading): number {
  const share = jobs / slots;
  if (share >= 1 || cpuPercent / 100 >= SATURATED || memUsedRatio >= SATURATED) return Infinity;
  return Math.max(share, cpuPercent / 100, memUsedRatio);
}

export const telemetryLoad = (telemetry: WorkerTelemetry | undefined): Pick<LoadReading, 'cpuPercent' | 'memUsedRatio'> =>
  telemetry ? { cpuPercent: telemetry.cpuPercent, memUsedRatio: telemetry.memUsedMb / telemetry.memTotalMb } : {};

export interface Choice {
  readonly mode: WorkerRouting['mode'];
  /** Whether any online, allowed worker meets the project's needs, busy or not. */
  readonly qualified: boolean;
  /** The least loaded of those with room, if any; `load` is its {@link loadScore}. */
  readonly worker?: { readonly id: string; readonly slots: number; readonly load: number } | undefined;
}

type Workers = Pick<GlobalStore['workers'], 'list' | 'routing'>;
type Listed = ReturnType<Workers['list']>[number];

const online = (worker: Listed): boolean => worker.status === 'online';

export class WorkerPool {
  /** The leases running on a worker now, by lease id. */
  private readonly placed = new Map<string, { readonly workerId: string; readonly projectId: string }>();

  constructor(
    private readonly workers: Workers,
    private readonly telemetries: () => ReadonlyMap<string, WorkerTelemetry> = () => new Map(),
  ) {}

  /**
   * One reading for one pass over a queue: the workers are read at most once and each project's routing once. Every
   * online worker is open to every project; only its stated needs narrow them. The load is counted live, so a choice
   * made after `occupy` sees it.
   */
  survey(): (projectId: string) => Choice {
    let listed: Listed[] | undefined;
    const routings = new Map<string, WorkerRouting | undefined>();
    return (projectId) => {
      if (!routings.has(projectId)) routings.set(projectId, this.workers.routing(projectId));
      const routing = routings.get(projectId);
      const needs = routing?.needs ?? [];
      listed ??= this.workers.list();
      const fit = listed.flatMap((worker) =>
        online(worker) && worker.capabilities && unmetWorkerNeeds(needs, worker.capabilities).length === 0
          ? [{ id: worker.id, slots: workerSlots(worker.capabilities) }]
          : [],
      );
      return { mode: routing?.mode ?? 'local', qualified: fit.length > 0, worker: this.leastLoaded(fit) };
    };
  }

  occupy(leaseId: string, workerId: string, projectId: string): void {
    this.placed.set(leaseId, { workerId, projectId });
  }

  vacate(leaseId: string): void {
    this.placed.delete(leaseId);
  }

  /** How many jobs each worker is running now; a worker with none is absent. */
  running(): Map<string, number> {
    const running = new Map<string, number>();
    for (const { workerId } of this.placed.values()) running.set(workerId, (running.get(workerId) ?? 0) + 1);
    return running;
  }

  /** The leases whose worker has gone offline, been revoked or removed. */
  lost(): string[] {
    if (this.placed.size === 0) return [];
    const byId = new Map<string, Listed>(this.workers.list().map((worker) => [worker.id, worker]));
    return [...this.placed].flatMap(([leaseId, { workerId }]) => {
      const worker = byId.get(workerId);
      return worker && online(worker) ? [] : [leaseId];
    });
  }

  /** The worker with the lowest {@link loadScore}, then the fewest jobs; none when every one is full or saturated. */
  private leastLoaded(fit: readonly { id: string; slots: number }[]): Choice['worker'] {
    const running = this.running();
    const telemetries = this.telemetries();
    let best: { worker: { id: string; slots: number; load: number }; jobs: number } | undefined;
    for (const { id, slots } of fit) {
      const jobs = running.get(id) ?? 0;
      const load = loadScore({ jobs, slots, ...telemetryLoad(telemetries.get(id)) });
      if (load === Infinity) continue;
      if (!best || load < best.worker.load || (load === best.worker.load && jobs < best.jobs)) best = { worker: { id, slots, load }, jobs };
    }
    return best?.worker;
  }
}
