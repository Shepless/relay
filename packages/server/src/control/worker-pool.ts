// Which remote worker a job may be placed on, and how full each one is. It grants nothing itself: the lease arbiter
// keeps the queue and the fair order, and asks here where a waiting job could run.
import { unmetWorkerNeeds, type WorkerCapabilities, type WorkerRouting } from '@relay-v3/contract';
import type { GlobalStore } from '@relay-v3/storage';

const CORES_PER_JOB = 4;
const MB_PER_JOB = 4096;

/** How many jobs a worker runs at once: one for each 4 cores and 4 GB it reported, and at least one. */
export const workerSlots = ({ cpuCores, memoryMb }: WorkerCapabilities): number =>
  Math.max(1, Math.min(Math.floor(cpuCores / CORES_PER_JOB), Math.floor(memoryMb / MB_PER_JOB)));

export interface Choice {
  readonly mode: WorkerRouting['mode'];
  /** Whether any online, allowed worker meets the project's needs, busy or not. */
  readonly qualified: boolean;
  /** The least loaded of those with a free slot, if any. */
  readonly worker?: { readonly id: string; readonly slots: number } | undefined;
}

type Workers = Pick<GlobalStore['workers'], 'list' | 'routing'>;
type Listed = ReturnType<Workers['list']>[number];

const allowed = (worker: Listed, projectId: string): boolean => worker.status === 'online' && worker.projectIds.includes(projectId);

export class WorkerPool {
  /** The leases running on a worker now, by lease id. */
  private readonly placed = new Map<string, { readonly workerId: string; readonly projectId: string }>();

  constructor(private readonly workers: Workers) {}

  /**
   * One reading for one pass over a queue: the workers are read at most once and each project's routing once. The load
   * is counted live, so a choice made after `occupy` sees it.
   */
  survey(): (projectId: string) => Choice {
    let listed: Listed[] | undefined;
    const routings = new Map<string, WorkerRouting | undefined>();
    return (projectId) => {
      if (!routings.has(projectId)) routings.set(projectId, this.workers.routing(projectId));
      const routing = routings.get(projectId);
      if (!routing || routing.mode === 'local') return { mode: 'local', qualified: false };
      listed ??= this.workers.list();
      const fit = listed.flatMap((worker) =>
        allowed(worker, projectId) && worker.capabilities && unmetWorkerNeeds(routing.needs, worker.capabilities).length === 0
          ? [{ id: worker.id, slots: workerSlots(worker.capabilities) }]
          : [],
      );
      return { mode: routing.mode, qualified: fit.length > 0, worker: this.leastLoaded(fit) };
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

  /** The leases whose worker has gone offline, been revoked or removed, or may no longer work for their project. */
  lost(): string[] {
    if (this.placed.size === 0) return [];
    const byId = new Map<string, Listed>(this.workers.list().map((worker) => [worker.id, worker]));
    return [...this.placed].flatMap(([leaseId, { workerId, projectId }]) => {
      const worker = byId.get(workerId);
      return worker && allowed(worker, projectId) ? [] : [leaseId];
    });
  }

  /** The worker with a free slot that has the smallest share of its slots taken, then the fewest jobs, then the oldest. */
  private leastLoaded(fit: readonly { id: string; slots: number }[]): Choice['worker'] {
    const running = this.running();
    let best: { worker: { id: string; slots: number }; share: number; jobs: number } | undefined;
    for (const worker of fit) {
      const jobs = running.get(worker.id) ?? 0;
      if (jobs >= worker.slots) continue;
      const share = jobs / worker.slots;
      if (!best || share < best.share || (share === best.share && jobs < best.jobs)) best = { worker, share, jobs };
    }
    return best?.worker;
  }
}
