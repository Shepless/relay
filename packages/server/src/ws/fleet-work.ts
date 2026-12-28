import type { RpcInput, RpcOutput } from '@relay-v3/contract';

/** The engine procedures the fleet snapshot reads. */
type FleetCall = <N extends 'pipeline.runs' | 'roadmap.item' | 'efficiency.report'>(projectId: string, name: N, input: RpcInput<N>) => Promise<RpcOutput<N>>;

/** One job an open project's engine is running now; `workerId` is null for this computer's. */
export interface ActiveJob {
  readonly projectId: string;
  readonly title: string;
  readonly step: string;
  readonly startedAt: number;
  readonly workerId: string | null;
}

/** Per worker, the slices whose failing check the owner overruled this week, and the latest of them. */
export type Overruled = ReadonlyMap<string, { readonly slices: number; readonly lastSeenAt: number }>;

/** How many of an engine's newest runs are read; `pipeline.runs` cannot yet ask for open runs alone, so a long run outlived by this many newer ones is missed. */
const RUN_WINDOW = 20;
/** An open run with neither a slice nor a chat is a playbook's or a release's; both are workflow runs. */
const WORKFLOW_TITLE = 'Workflow run';
const CHAT_TITLE = 'Lead chat';

/**
 * One job per step dispatch running now. A run stays open while its slice is held, waits out a retry or an owner
 * ruling, or its playbook is parked at a gate, so an open run with no running step is not a job; parallel lanes (dual
 * review, dispatches on several machines) are one job each, on the machine running it.
 */
async function jobsOf(call: FleetCall, projectId: string): Promise<ActiveJob[]> {
  const { runs } = await call(projectId, 'pipeline.runs', { scope: 'list', limit: RUN_WINDOW });
  const titles = new Map<string, Promise<string>>();
  const titleOf = (sliceId: string): Promise<string> =>
    titles.get(sliceId) ?? titles.set(sliceId, call(projectId, 'roadmap.item', { target: 'slice', sliceId: sliceId as never }).then(({ title }) => title, () => sliceId)).get(sliceId)!;
  const jobs = runs.filter((run) => run.status === 'running').flatMap((run) =>
    (run.steps ?? []).filter((step) => step.status === 'running').map(async (step) => ({
      projectId,
      title: run.sliceId ? await titleOf(run.sliceId) : run.sessionId ? CHAT_TITLE : WORKFLOW_TITLE,
      step: step.name,
      startedAt: step.startedAt ?? run.startedAt,
      workerId: step.workerId ?? null,
    })),
  );
  return Promise.all(jobs);
}

async function strikesOf(call: FleetCall, projectId: string): Promise<NonNullable<RpcOutput<'efficiency.report'>['checkHealth']['machines']>> {
  const { checkHealth } = await call(projectId, 'efficiency.report', { includeSuggestions: false, releaseLimit: 1 });
  return checkHealth.machines ?? [];
}

/**
 * What the open project engines say about the fleet. Only engines already awake are asked (a sleeping project has
 * nothing running); one that fails to answer is left out rather than failing the whole Workers view.
 */
export async function readLiveJobs(call: FleetCall, projectIds: readonly string[]): Promise<ActiveJob[]> {
  const jobs = await Promise.allSettled(projectIds.map((id) => jobsOf(call, id)));
  return jobs.flatMap((result) => (result.status === 'fulfilled' ? result.value : []));
}

/** The workers whose failed checks the owner overruled, summed over the open engines' Check Health. */
export async function readOverruled(call: FleetCall, projectIds: readonly string[]): Promise<Overruled> {
  const overruled = new Map<string, { slices: number; lastSeenAt: number }>();
  for (const result of await Promise.allSettled(projectIds.map((id) => strikesOf(call, id)))) {
    if (result.status !== 'fulfilled') continue;
    for (const { workerId, slices, lastSeenAt } of result.value) {
      const seen = overruled.get(workerId);
      overruled.set(workerId, { slices: (seen?.slices ?? 0) + slices, lastSeenAt: Math.max(seen?.lastSeenAt ?? 0, lastSeenAt) });
    }
  }
  return overruled;
}
