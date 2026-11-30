import type { Plan, PlanMilestone, PlanSlice } from './contracts/plan';
import { PHASE_WORD } from './contracts/slices';
import { milestoneProgress, slicePhase } from './needs';

/**
 * The roadmap as agents are told it (the `roadmap_status` tool, and the project's state given to an agent started
 * fresh): written from the plan the screens are drawn from, and from nothing else. So where a slice stands, what is
 * done, how far a milestone is and what can be started are the Board's and `roadmap_item`'s own answers: a slice's
 * record and `slicePhase`, `milestoneProgress`, the milestone's one word. Nothing here reads a plan file, a tick or a
 * job report (it once did, and told Lead that 19 merged slices of 72 were "ready": the owner, 2026-11-30).
 */

/**
 * How a slice stands, in the one line every screen and both tools say: "Done · merged into main as 3f2a91c",
 * "Build · try 2 of 3", "Failed · the tests still fail after 3 tries", "Plan · waits for Prompts". One asked to be
 * built that has not started says so too (the Board's "Queued").
 */
export function sliceStands(slice: Pick<PlanSlice, 'line' | 'record' | 'checked' | 'queued'>): string {
  const phase = slicePhase(slice);
  const line = slice.line ?? (slice.record ? PHASE_WORD[slice.record.state] : phase === 'done' ? PHASE_WORD.done : PHASE_WORD.planned);
  return phase === 'plan' && slice.queued ? `${line} · queued: Relay starts it by itself as soon as it can` : line;
}

/**
 * The slices of a milestone that can be started now: planned (never one that is done, failed, stopped or being
 * built), not already queued, with a plan written, and everything they need merged.
 */
export function canStartNow(milestone: Pick<PlanMilestone, 'slices'>): PlanSlice[] {
  const byPath = new Map(milestone.slices.map((slice) => [slice.specPath, slice]));
  const merged = (specPath: string) => ((slice) => !!slice && slicePhase(slice) === 'done')(byPath.get(specPath));
  return milestone.slices.filter((slice) => slicePhase(slice) === 'plan' && !slice.queued && slice.hasSpec && !slice.blockedOn.length && slice.needs.every(merged));
}

/** How many slices of the whole plan are done (merged), of how many. */
export function planProgress(plan: Pick<Plan, 'milestones'>): { done: number; total: number } {
  return plan.milestones.reduce((sum, milestone) => ((progress) => ({ done: sum.done + progress.done, total: sum.total + progress.total }))(milestoneProgress(milestone)), { done: 0, total: 0 });
}

const fileOf = (specPath: string) => specPath.split('/').pop() ?? specPath;

/** The whole roadmap as text: each milestone with how it stands and how far it is, each slice with its one line, and what can start now. */
export function planStatusText(plan: Plan, /** The plan is kept in Relay's store, not in files of the project's records. */ inStore: boolean): string {
  const change = 'milestone_save adds a milestone, slice_save a slice';
  if (!plan.hasRoadmap && !plan.milestones.length) {
    return inStore ? `This project has no roadmap yet: ${change}.` : `This project has no roadmap yet (\`.relay/roadmap.md\` and \`.relay/milestones/<id>/roadmap.md\`): ${change}.`;
  }
  const { done, total } = planProgress(plan);
  const out: string[] = [`# ${plan.title || 'Roadmap'}`, '', `${done}/${total} slices done (done means merged into the project).`, ''];
  for (const milestone of plan.milestones) {
    const progress = milestoneProgress(milestone);
    out.push(`## ${milestone.id}: ${milestone.title} [${milestone.status}]`, '');
    if (milestone.planning) {
      out.push('_An agent is planning its slices now._', '');
    }
    if (!milestone.slices.length) {
      out.push('_No slices yet. They are added with slice_save when the user wants it planned._', '');
      continue;
    }
    out.push(`${progress.done}/${progress.total} slices done.`, '');
    for (const slice of milestone.slices) {
      const needs = slice.needs.length ? `; needs: ${slice.needs.map(fileOf).join(', ')}` : '';
      out.push(`- \`${slice.specPath}\` — ${slice.title}: ${sliceStands(slice)}${needs}`);
    }
    const ready = canStartNow(milestone);
    if (ready.length) {
      out.push('', `Can start now: ${ready.map((slice) => `\`${slice.specPath}\``).join(', ')}`);
    }
    out.push('');
  }
  if (plan.problems.length) {
    out.push(inStore ? '## Problems in the plan' : '## Problems in the roadmap files', '', ...plan.problems.slice(0, 10).map((problem) => `- ${problem}`), '');
  }
  return out.join('\n').trimEnd();
}
