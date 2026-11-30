/**
 * Which tasks of a slice's plan are done: THE one rule, for the slice's Overview, Lead's reading of the slice, and
 * anywhere its tasks are shown (decided for the owner 2026-11-30, docs/plans/relay-core.md). A task is done when its
 * box is ticked in the plan, when its builder said so as it went (`task_done`, a tool it has and calls by itself), or
 * once the slice is merged: what was merged is its plan built, tested and approved as a whole. No agent is asked for
 * anything more, and nothing waits on it.
 */
export function tasksDone<T extends { text: string; checked: boolean }>(tasks: readonly T[], input: { ticked: Iterable<number>; merged: boolean }): { text: string; done: boolean }[] {
  const ticked = new Set(input.ticked);
  return tasks.map((task, index) => ({ text: task.text, done: input.merged || task.checked || ticked.has(index + 1) }));
}
