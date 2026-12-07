// Where a repair or the one replan runs, and whether it may resume the build's own session. The step it runs as (the
// workflow's `repair` step, or the `architecture` workflow's `design` step for a replan) comes from the `onFailure`
// policy; this routes it over that step's own slots and decides the session. Resuming is the cheap path only when
// the runner keeps its prompt cache and the thread has room: anything else starts a fresh, compact session.
import type { StepSlotConfig, WorkflowStep } from '@relay-v3/contract';
import { dialectFor } from '../dialects/registry';
import type { Hold } from '../pipeline/fsm';
import { providerOf, routeStep, sameRoute, type Availability } from './router';

/** The build session a failure came from: its route, how full its context is, and whether it crashed. */
export interface BuildThread {
  readonly route: StepSlotConfig;
  readonly contextUsed: number;
  readonly contextSize: number;
  /** True when the session crashed or was reaped rather than ending its turn. */
  readonly crashed: boolean;
}

/** Above this share of its context a thread is not resumed: a fresh compact session costs less than a full one. */
const RESUME_CONTEXT_LIMIT = 0.65;

/** One escalation to route. */
export interface EscalationRequest {
  readonly workflowSlug: string;
  /** The step it runs as: the workflow's repair step, or the replan's design step. */
  readonly step: WorkflowStep;
  readonly tried: readonly StepSlotConfig[];
  readonly thread: BuildThread | null;
  /** False only for the first repair after a build; true for any later repair and for the replan. */
  readonly escalated: boolean;
}

export type EscalationRoute =
  | { readonly kind: 'dispatch'; readonly route: StepSlotConfig; readonly session: 'resume' | 'fresh' }
  | { readonly kind: 'hold'; readonly hold: Hold };

/**
 * Whether the first repair may resume `thread` on `route`: the route is exactly the thread's (runner, model, effort
 * and speed), the runner keeps its prompt cache on resume, the thread did not crash, and less than 65% of its context
 * is used. A family switch is a different route, so it never resumes.
 */
function resumesThread(thread: BuildThread, route: StepSlotConfig, availability: Availability): boolean {
  return (
    sameRoute(thread.route, route) &&
    dialectFor(providerOf(route.runner, availability.subscriptions)).preservesCache &&
    !thread.crashed &&
    thread.contextSize > 0 &&
    thread.contextUsed / thread.contextSize < RESUME_CONTEXT_LIMIT
  );
}

/** Routes an escalation over its step's own slots and says whether it resumes the build thread or starts fresh. */
export function routeEscalation(request: EscalationRequest, availability: Availability): EscalationRoute {
  const { step, thread } = request;
  const routed = routeStep({ workflowSlug: request.workflowSlug, step, tried: request.tried, builtOn: null }, availability);
  if (routed.kind === 'hold') return routed;
  const resume = !request.escalated && step.step_type === 'repair' && thread !== null && resumesThread(thread, routed.route, availability);
  return { kind: 'dispatch', route: routed.route, session: resume ? 'resume' : 'fresh' };
}
