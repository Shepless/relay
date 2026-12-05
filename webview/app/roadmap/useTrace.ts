import type { Trace } from '../../../src/shared/contracts/trace';
import type { Bridge } from '../bridge';
import { useView } from '../views';

/** The view of one milestone's questions and decisions: `trace:<project>:<milestone id>` (src/plan/views.ts). */
export const traceView = (project: string, milestoneId: string) => `trace:${project}:${milestoneId}`;

/** What was looked into and decided for a milestone, kept current by the host; undefined until it first arrives. */
export function useTrace(bridge: Bridge, project: string, milestoneId: string): Trace | undefined {
  return useView<Trace>(bridge, traceView(project, milestoneId));
}
