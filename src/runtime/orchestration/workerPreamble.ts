import type { Dispatch, Run, Task } from '../../shared/contracts/orchestration';

/**
 * What a worker is told at the start of a dispatch (brief, section 9.3): who it works for, its ids,
 * the task, and how to report. Short on purpose: house rules and knowledge reach a session once, in
 * its own preamble, and are not repeated here.
 */
export function workerPreamble(input: { run: Run; task: Task; dispatch: Dispatch; coordinator: string; followUp: boolean; /** A step of the new core's pipeline: how it ends (see `CoreStep`). */ ends?: 'turn' | 'verdict' }): string {
  const { run, task, dispatch } = input;
  // The new core (docs/plans/relay-core.md, rule 3): nothing depends on a report. A builder's reply ending is the
  // signal; a reviewer ends with the one verdict field
  const finish =
    input.ends === 'turn'
      ? [
          '- When you are done, simply end your reply. Relay then measures what you changed in this folder, runs the tests itself and has the change checked. There is nothing you have to report.',
          '- If you like, call `report_done` once before you end (task and dispatch as above, outcome "succeeded"), only to give `doesNow` (one plain sentence for the owner on what the project does now) and `changes` (each file you changed, with its reason in one short line). Nothing depends on it.',
        ]
      : input.ends === 'verdict'
        ? ['- End with ONE call of the `verdict` tool: `verdict` is "approve", "approve_with_fixes" (only small fixes are left) or "changes_needed"; give each point you raise in `findings` ({text, severity: "must" or "small", file, line}). Nothing else is read: not your summary, not your wording. Then end your reply.']
        : undefined;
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
    ...(finish ?? [
      `- When you are done, call the \`report_done\` tool exactly once with task "${task.id}", dispatch "${dispatch.id}", an outcome of "succeeded" or "failed", a short summary, and the files you changed.`,
      '- If you changed files, give each one in `changes` with its reason: one short line per file, saying what you changed in it and why. The owner reads these beside your changes.',
      '- Report even when you could not do it: outcome "failed" with what stopped you. Never end without reporting.',
    ]),
    `- To ask ${input.coordinator} something, call \`ask\`. It returns at once; end your turn, and the answer will arrive as a new message.`,
    '- Stay inside the task. If it turns out to need something outside it, say so in your report instead of doing it.',
  ].join('\n');
}
