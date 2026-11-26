import type { Plan, PlanSlice } from '../../src/shared/contracts/plan';
import type { Bridge } from './bridge';

/**
 * Actions that answer at once (docs/plans/relay-app.md, A.6): what the action is expected to do is drawn over the
 * view the moment it is pressed, while the request goes to the host. When the host has done it, the view that comes
 * next shows the real thing and the layer goes; when it has not, the layer goes at once and the screen is as it was.
 * `run` says whether it was done. The promise settles when the host has answered, so the button shows it is working
 * until then.
 */
export async function layered<T>(bridge: Bridge, view: string, expect: (value: T) => T, run: () => Promise<boolean>): Promise<void> {
  const layer = bridge.layer(view, (value: T) => expect(value));
  let done = false;
  try {
    done = await run();
  } finally {
    layer.settle(done);
  }
}

/** The plan with one slice changed. */
export function withSlice(plan: Plan, specPath: string, change: (slice: PlanSlice) => PlanSlice): Plan {
  return { ...plan, milestones: plan.milestones.map((milestone) => (milestone.slices.some((slice) => slice.specPath === specPath) ? { ...milestone, slices: milestone.slices.map((slice) => (slice.specPath === specPath ? change(slice) : slice)) } : milestone)) };
}

/** What Build is expected to do: the slice is starting to be built. (Only shown until the engine's own record arrives.) */
export function starting(slice: PlanSlice, now = Date.now()): PlanSlice {
  const record = slice.record ?? { id: `starting:${slice.specPath}`, project: '', specPath: slice.specPath, runId: null, mergeCommit: null, mergedInto: null, mergedAt: null, createdAt: now, updatedAt: now, stamp: null, detail: '', tries: null, retry: null };
  return { ...slice, status: 'agreed', record: { ...record, state: 'building', detail: 'starting', reason: null, failure: null, retry: null, tries: null, updatedAt: now }, line: 'Building · starting' };
}
