import type { Plan, PlanSlice } from '../../src/shared/contracts/plan';
import type { Bridge } from './bridge';

/**
 * Actions that answer at once (docs/plans/relay-app.md, A.6): what the action is expected to do is drawn over the
 * view the moment it is pressed, while the request goes to the host. When the host has done it, the view that comes
 * next shows the real thing and the layer goes; when it has not, the layer goes at once and the screen is as it was.
 * `run` says whether it was done. The promise settles when the host has answered, so the button shows it is working
 * until then.
 */
export async function layered<T>(bridge: Bridge, view: string, expect: (value: T) => T, run: () => Promise<boolean>, shown?: (value: T) => boolean): Promise<void> {
  const layer = bridge.layer(view, (value: T) => expect(value), shown && ((value: T) => shown(value)));
  let done = false;
  try {
    done = await run();
  } finally {
    layer.settle(done);
  }
}

/** The engine's own record of a slice exists now: Build's effect is shown by the engine itself. */
export function hasRecord(plan: Plan, specPath: string): boolean {
  return plan.milestones.some((milestone) => milestone.slices.some((slice) => slice.specPath === specPath && !!slice.record && slice.record.state !== 'done' && slice.record.state !== 'failed'));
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
