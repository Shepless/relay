// The plan of a run Lead coordinates itself, kept whole in `runs.pipeline_json`: its tasks, their states and
// dependencies; task ids name their run. Also how a task's worker is routed and how it reports.
import type { WorkflowStep } from '@relay-v3/contract';
import { text, type Args } from './pipeline-tools';
import { findingLine, type Finding } from './verdict';

export type TaskState = 'ready' | 'running' | 'completed' | 'failed' | 'stopped';
export interface Task { readonly id: string; readonly title: string; readonly spec: string; readonly role: string; readonly dependsOn: readonly string[]; state: TaskState; dispatchId: string | null }
export interface Plan { readonly coordinated: true; readonly specPath: string | null; readonly tasks: Task[]; summary?: string }

/** A task id names its run: `<runId>/t<n>`, so finding one is one primary-key read. */
const CHILD_ID = /^([0-9a-f-]{36})\/t\d+$/;

export const fail = (message: string): never => { throw new Error(message); };

/** The run a task id names. */
export const runOf = (childId: string): string => CHILD_ID.exec(childId)?.[1] ?? fail(`${childId} is not a task id`);
export const taskIn = (plan: Plan, taskId: string): Task => plan.tasks.find((each) => each.id === taskId) ?? fail(`No task ${taskId}`);

/** Throws unless `task` may be given to a worker now: not done, no worker on it (`busy`), and its dependencies done. */
export function startable(plan: Plan, task: Task, busy: boolean): void {
  if (task.state === 'completed' || busy) throw new Error(`Task ${task.id} is ${task.state}`);
  const unmet = task.dependsOn.filter((dependency) => taskIn(plan, dependency).state !== 'completed');
  if (unmet.length > 0) throw new Error(`Task ${task.id} waits for ${unmet.join(', ')}`);
}

/** A worker's report to its coordinator: how its task ended, what it says it did, and any review it gave. */
export function reportOf(taskId: string, dispatchId: string, outcome: TaskState, args: Args): string {
  const changes = ((args.changes ?? []) as { file: string; why: string }[]).map(({ file, why }) => `- ${file}: ${why}`);
  return [`Task ${taskId} ${outcome}. Dispatch ${dispatchId}.`, text(args, 'summary'), ...(typeof args.doesNow === 'string' ? [`Does now: ${args.doesNow}`] : []),
    ...changes, ...(typeof args.verdict === 'string' ? [`Verdict: ${args.verdict}`] : []), ...((args.findings ?? []) as Finding[]).map((f) => `- ${findingLine(f)}`)].join('\n\n');
}

/** The first enabled step of `workflows` run by `role` (any case): for a review, a review step when one is, routed as a review. */
export function stepFor(workflows: readonly { slug: string; steps: readonly WorkflowStep[] }[], role: string, review: boolean): { slug: string; step: WorkflowStep } | undefined {
  const matches = workflows.flatMap(({ slug, steps }) => steps.filter((step) => step.enabled && step.role?.toLowerCase() === role).map((step) => ({ slug, step })));
  const matched = (review ? matches.find(({ step }) => step.step_type === 'review') : undefined) ?? matches[0];
  return matched && review ? { slug: matched.slug, step: { ...matched.step, step_type: 'review' } } : matched;
}
