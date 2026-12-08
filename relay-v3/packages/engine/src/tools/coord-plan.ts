// The plan of a run Lead coordinates itself, kept whole in `runs.pipeline_json`: its tasks, their states and
// dependencies, and the decision gates raised on them; task and gate ids name their run.
export type TaskState = 'ready' | 'running' | 'completed' | 'failed' | 'stopped';
export interface Task { readonly id: string; readonly title: string; readonly spec: string; readonly role: string; readonly dependsOn: readonly string[]; state: TaskState; dispatchId: string | null }
export interface Gate { readonly id: string; readonly taskId: string; readonly question: string; readonly options: readonly string[]; readonly raisedBy: string; resolution: string | null }
export interface Plan { readonly coordinated: true; readonly specPath: string | null; readonly tasks: Task[]; readonly gates: Gate[]; summary?: string }

/** A task or gate id names its run: `<runId>/t<n>`, `<runId>/g<n>`, so finding one is one primary-key read. */
const CHILD_ID = /^([0-9a-f-]{36})\/([tg])\d+$/;

export const fail = (message: string): never => { throw new Error(message); };

/** The run a task or gate id names. */
export const runOf = (childId: string): string => CHILD_ID.exec(childId)?.[1] ?? fail(`${childId} is not a task or gate id`);
export const taskIn = (plan: Plan, taskId: string): Task => plan.tasks.find((each) => each.id === taskId) ?? fail(`No task ${taskId}`);

/** Throws unless `task` may be given to a worker now: not done, no worker on it (`busy`), its dependencies done, no gate open. */
export function startable(plan: Plan, task: Task, busy: boolean): void {
  if (task.state === 'completed' || busy) throw new Error(`Task ${task.id} is ${task.state}`);
  const unmet = task.dependsOn.filter((dependency) => taskIn(plan, dependency).state !== 'completed');
  if (unmet.length > 0) throw new Error(`Task ${task.id} waits for ${unmet.join(', ')}`);
  if (plan.gates.some((gate) => gate.taskId === task.id && gate.resolution === null)) throw new Error(`Task ${task.id} waits on an open decision gate`);
}
