import type { Runtime } from '../runtime/Runtime';
import type { Said, Who } from '../runtime/orchestration/relayActions';
import type { PlanMilestone, PlanSlice } from '../shared/contracts/plan';
import { MAIN_TARGET } from '../shared/contracts/product';
import { sliceStands } from '../shared/planStatus';
import type { createPlan } from './PlanService';
import type { leadActions } from './leadActions';
import { traceLines } from './traceActions';

/** What the wording helpers read of `agentTools`' closure. */
export interface AgentTextParts {
  runtime: Runtime;
  plan: ReturnType<typeof createPlan>;
  /** The ONE way an agent's action is put to the owner (see leadActions.ts). */
  card: ReturnType<typeof leadActions>['card'];
  projectName: () => string;
}

export const day = (at: number) => new Date(at).toISOString().slice(0, 16).replace('T', ' ');
export const said = (text: string): Said => ({ problem: null, said: text });
export const refused = (problem: string): Said => ({ problem });
export const section = (title: string, lines: string[]) => (lines.length ? ['', `${title}:`, ...lines] : []);

export const norm = (file: string) => file.replace(/\\/g, '/').replace(/^\.\//, '');
export const find = (parts: AgentTextParts, slice: string): { milestone: PlanMilestone; slice: PlanSlice } | undefined => {
  const want = norm(slice);
  for (const milestone of parts.plan.get().milestones) {
    const found = milestone.slices.find((candidate) => candidate.specPath === want) ?? milestone.slices.find((candidate) => candidate.specFile === want);
    if (found) {
      return { milestone, slice: found };
    }
  }
  return undefined;
};
export const noSlice = (slice: string) => refused(`${slice} is not a slice of this project's roadmap. Read roadmap_status for the slices there are.`);
export const folderOfRun = (parts: AgentTextParts, runId: string | null | undefined) => {
  const run = runId ? parts.runtime.orchestration.getRun(runId) : undefined;
  const copy = run?.worktreeId ? parts.runtime.worktrees?.get(run.worktreeId) : undefined;
  return copy?.state === 'ready' ? copy : undefined;
};

export const sliceText = async (parts: AgentTextParts, root: string, milestone: PlanMilestone, slice: PlanSlice): Promise<string> => {
  const record = slice.record;
  const copy = folderOfRun(parts, record?.runId);
  const history = await parts.plan.history(slice.specPath);
  const spec = parts.plan.spec(slice.specPath);
  return [
    `Slice: ${slice.title} (${slice.specPath}), in ${milestone.id}: ${milestone.title}`,
    `Stands: ${sliceStands(slice)}`,
    ...(slice.blockedOn.length ? [`Waits for: ${slice.blockedOn.join(', ')}`] : []),
    ...(record?.state === 'failed'
      ? [
          `Why it failed: ${record.reason ?? 'no reason was recorded'}`,
          ...(record.failure ? [`Trying again: ${record.failure.again}`, ...(record.failure.owner ? [`Only the user can settle it: ${{ switch: 'they switch back to the branch it needs', commit: 'they commit their own uncommitted changes first', allow: 'they allow the test command to run', rebuild: 'they have it built again', settle: 'two rounds of checking were not enough; they let Lead re-plan it, or stop it', closed: 'its pull request was closed without being merged; they have it built again, or drop the slice', replan: 'its check was still not satisfied after its rounds and a re-plan; they have it built again from a new plan, or stop it', declined: 'its builder did not build it, on purpose; they put it back to Planned, or have it built again' }[record.failure.owner]}.`] : [])] : []),
        ]
      : []),
    copy ? (record?.core ? `Its work: in ${copy.path}, on the branch ${copy.branch}. Read it there: its builder changes it, and Relay merges it.` : `Its work: in ${copy.path}, on the branch ${copy.branch}. Work there, never in the project's own folder.`) : record ? 'Its work: not in a folder of its own (it was merged, or the folder was removed).' : 'Its work: it has never been built.',
    ...section('What was already tried', (record?.failure?.tried ?? []).map((tried) => `- ${tried.agent}: ${tried.said}`)),
    ...(record?.failure?.output ? ['', 'The end of the output of what failed:', '```', record.failure.output, '```'] : []),
    // (a slice of the pipeline's is proven as a whole, from its event list: its checks are what it asks, never ruled one by one)
    ...(record?.core
      ? [...(record.core.proof ? ['', `Proof: ${record.core.proof}`] : []), ...section('Checks', (slice.checks ?? []).map((check) => `- ${check.text} (${check.id})`))]
      : section('Checks', (slice.checks ?? []).map((check) => `- [${check.status === 'met' ? 'met' : check.status === 'not-met' ? 'not met' : 'not ruled yet'}] ${check.text} (${check.id})${check.why ? `: ${check.why}` : ''}`))),
    ...section('Tasks', (slice.tasks ?? []).map((task, index) => `${index + 1}. [${task.done ? 'x' : ' '}] ${task.text}`)),
    ...section('Evidence, newest last', (slice.evidence ?? []).slice(-8).map((entry) => `- ${day(entry.at)} ${entry.result}${entry.current ? '' : ' (on older code)'}, ${entry.kind === 'tests' ? 'tests' : entry.by || entry.kind}: ${entry.text}`)),
    ...section('What happened to it, newest last', history.slice(-15).map((event) => `- ${day(event.at)} ${event.kind === 'state' ? (event.state ?? '') : event.kind}${event.text ? `: ${event.text}` : ''}`)),
    '',
    spec === null ? 'Its plan has not been written yet.' : `Its plan (${root ? slice.specPath : ''}):\n\n${spec.trim()}`,
  ].join('\n');
};

export const milestoneText = (parts: AgentTextParts, root: string, milestone: PlanMilestone): string => {
  const record = milestone.record;
  const kept = parts.runtime.milestones.get(root, milestone.id);
  const copy = kept?.worktreeId ? parts.runtime.worktrees?.get(kept.worktreeId) : undefined;
  return [
    `Milestone: ${milestone.id}: ${milestone.title}`,
    `Stands: ${milestone.status} (${milestone.done} of ${milestone.total} slices done)`,
    ...(milestone.summary.length ? [`For: ${milestone.summary.join(' ')}`] : []),
    ...(record?.state === 'failed'
      ? [`Why it could not be merged: ${record.reason ?? 'no reason was recorded'}`, ...(record.failure ? [`Trying again: ${record.failure.again}`] : [])]
      : []),
    copy?.state === 'ready' ? `Its work: in ${copy.path}, on the branch ${copy.branch} (its slices are merged there, then it is merged into ${record?.baseBranch ?? 'the user\'s branch'}).` : 'Its work: it has no folder of its own now.',
    ...section('What was already tried', (record?.failure?.tried ?? []).map((tried) => `- ${tried.agent}: ${tried.said}`)),
    ...(record?.failure?.output ? ['', 'The end of the output of what failed:', '```', record.failure.output, '```'] : []),
    ...section('Its slices, in order', milestone.slices.map((slice) => `- ${slice.specPath}: ${slice.title}. ${sliceStands(slice)}`)),
    ...(milestone.slices.length ? [] : ['', 'It has no slices yet. Add them with slice_save.']),
    ...traceLines(parts.runtime, root, milestone.id),
  ].join('\n');
};

/**
 * An agent's run of the product, when the recipe's commands are not allowed yet: a card that allows them, as shown,
 * and then does `then`. Never the app's dialog. Undefined when they are allowed (it runs at once).
 */
export const runCard = (parts: AgentTextParts, who: Who, recipe: { start: string; stop: string }, then: 'start' | 'stop' | 'restart' | undefined, target = MAIN_TARGET, next = then ? undefined : 'Save the run recipe again with prove now: its commands may run.'): Said | undefined => {
  if (parts.plan.commandsAllowed(recipe)) {
    return undefined;
  }
  const project = parts.projectName();
  const doing = then === 'start' ? 'start it' : then === 'stop' ? 'stop it' : then === 'restart' ? 'restart it' : '';
  return parts.card(
    who,
    {
      steps: [{ do: 'run', start: recipe.start, stop: recipe.stop, ...(then ? { then, target } : {}) }],
      what: `let Relay run ${project} with the commands \`${recipe.start}\` and \`${recipe.stop}\`${doing ? `, and ${doing}` : ''}`,
      did: `Relay may run ${project} with those commands${then === 'start' ? ', and it is started' : then === 'stop' ? ', and it is stopped' : then === 'restart' ? ', and it is started again' : ''}`,
      yes: doing ? `Allow and ${doing}` : 'Allow them',
      no: 'Not now',
      ...(next ? { next } : {}),
    },
    `Run ${project} with these commands? To start it: ${recipe.start}. To stop it: ${recipe.stop}. Relay runs them for you from now on.`,
  );
};
