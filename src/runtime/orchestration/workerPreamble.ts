import type { Dispatch, Run, Task } from '../../shared/contracts/orchestration';

/**
 * What a worker is told at the start of a dispatch (brief, section 9.3): who it works for, its ids,
 * the task, and how to report. Short on purpose: house rules and knowledge reach a session once, in
 * its own preamble, and are not repeated here.
 */
export function workerPreamble(input: { run: Run; task: Task; dispatch: Dispatch; coordinator: string; followUp: boolean }): string {
  const { run, task, dispatch } = input;
  return [
    `You are working on a task for ${input.coordinator}, who coordinates this run. ${input.followUp ? 'This continues your earlier work in this session.' : 'You have not seen their conversation; the task below is all you need.'}`,
    '',
    `run: ${run.id}`,
    `task: ${task.id}`,
    `dispatch: ${dispatch.id}`,
    `attempt: ${dispatch.attempt}`,
    '',
    `# ${task.title}`,
    '',
    task.spec,
    '',
    'How to finish:',
    `- When you are done, call the \`report_done\` tool exactly once with task "${task.id}", dispatch "${dispatch.id}", an outcome of "succeeded" or "failed", a short summary, and the files you changed.`,
    '- If you changed files, give each one in `changes` with its reason: one short line per file, saying what you changed in it and why. The owner reads these beside your changes.',
    '- Report even when you could not do it: outcome "failed" with what stopped you. Never end without reporting.',
    `- To ask ${input.coordinator} something, call \`ask\`. It returns at once; end your turn, and the answer will arrive as a new message.`,
    '- Stay inside the task. If it turns out to need something outside it, say so in your report instead of doing it.',
  ].join('\n');
}
