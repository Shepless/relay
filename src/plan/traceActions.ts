import type { Runtime } from '../runtime/Runtime';
import type { RelayActions, Said } from '../runtime/orchestration/relayActions';
import type { Trace } from '../shared/contracts/trace';
import type { createPlan } from './PlanService';

type Plan = Pick<ReturnType<typeof createPlan>, 'get'>;
type TraceActions = Pick<RelayActions, 'saveInvestigation' | 'saveDecision' | 'traceProblem'>;

const said = (text: string): Said => ({ problem: null, said: text });
const refused = (problem: string): Said => ({ problem });
const ids = (list: { id: string }[]) => list.map((one) => one.id).join(', ') || 'none';

/** The refusal for a milestone the roadmap does not have, with the ones it has. */
export const noMilestone = (plan: Plan, id: string): Said => refused(`there is no milestone "${id}". Milestones: ${ids(plan.get().milestones)}`);

/** What was looked into and decided for a milestone, as `roadmap_item` says it, each by its id. */
export function traceLines(runtime: Runtime, root: string, milestoneId: string): string[] {
  const { investigations, decisions }: Trace = runtime.sliceRecords.trace.of(root, milestoneId);
  return [
    ...(decisions.length ? ['', 'Its decisions, newest first:'] : []),
    ...decisions.map((one) => `- ${one.id} (${one.date}): ${one.sentence} Why: ${one.reason}${one.investigationId ? ` (from ${one.investigationId})` : ''}`),
    ...(investigations.length ? ['', 'What was looked into for it, in the order asked:'] : []),
    ...investigations.map((one) => `- ${one.id} (${one.mode}${one.agent ? `, ${one.agent}` : ''}): ${one.question} ${one.state === 'answered' ? `Answer: ${one.shortAnswer ?? one.answer ?? ''}` : 'Not answered yet.'}`),
  ];
}

/**
 * The milestone's questions and decisions as agents write them (`investigation_save`, `decision_save`), kept by the
 * runtime's trace: the same rows its page reads. The question is asked in the caller's chat.
 */
export function traceActions(runtime: Runtime, plan: Plan, rootOf: () => string | undefined): TraceActions {
  const trace = runtime.sliceRecords.trace;
  /** The project's folder, or why the milestone cannot be written to. */
  const where = (milestone: string): string | Said => {
    const root = rootOf();
    return !root ? refused('no project folder is open') : plan.get().milestones.some((one) => one.id === milestone) ? root : noMilestone(plan, milestone);
  };
  return {
    async saveInvestigation(who, input) {
      const root = where(input.milestone);
      if (typeof root !== 'string') {
        return root;
      }
      const asked = trace.of(root, input.milestone).investigations;
      if (input.id) {
        if (!asked.some((one) => one.id === input.id)) {
          return refused(`there is no question "${input.id}" in ${input.milestone}. Its questions: ${ids(asked)}`);
        }
        if (!input.answer) {
          return refused('give its answer (and a one-line short_answer) to end it');
        }
        trace.answer(root, input.id, { answer: input.answer, shortAnswer: input.short_answer, reportPath: input.report });
        return said(`The question ${input.id} is answered. It shows on ${input.milestone}'s page.`);
      }
      if (!input.question) {
        return refused('give the question to begin one, or its id and answer to end one');
      }
      if (input.task && !runtime.orchestration.getTask(input.task)) {
        return refused(`there is no task "${input.task}": give the id task_create returned, or leave it out`);
      }
      const id = trace.ask({ project: root, milestone: input.milestone, question: input.question, mode: input.mode ?? 'look', taskId: input.task, askedIn: who.sessionId });
      return said(`The question is ${id}. When its answer is in, end it with investigation_save and this id.`);
    },
    async saveDecision(_who, input) {
      const root = where(input.milestone);
      if (typeof root !== 'string') {
        return root;
      }
      const { investigations, decisions } = trace.of(root, input.milestone);
      if (input.from_investigation && !(/\/i\d+$/.test(input.from_investigation) && trace.has(root, input.from_investigation))) {
        return refused(`there is no question "${input.from_investigation}". ${input.milestone}'s questions: ${ids(investigations)}`);
      }
      let n: number | undefined;
      if (input.id) {
        n = decisions.find((one) => one.id === input.id)?.n;
        if (n === undefined) {
          return refused(`there is no decision "${input.id}" in ${input.milestone}. Its decisions: ${ids(decisions)}`);
        }
      }
      const id = trace.decide({ project: root, milestone: input.milestone, n, decidedOn: input.date, sentence: input.sentence, reason: input.reason, investigationId: input.from_investigation });
      return said(`${n === undefined ? 'Recorded' : 'Changed'} the decision ${id}. It shows on ${input.milestone}'s page.`);
    },
    async traceProblem(_who, input) {
      const root = rootOf();
      if (!root) {
        return refused('no project folder is open');
      }
      for (const [given, kind, word] of [[input.from_decision, 'd', 'decision'], [input.from_investigation, 'i', 'question']] as const) {
        if (given && !(new RegExp(`/${kind}\\d+$`).test(given) && trace.has(root, given))) {
          // (the ones there are: of the milestone the id names, when it is one; else of the slice's own)
          const milestone = plan.get().milestones.some((one) => given.startsWith(`${one.id}/`)) ? given.slice(0, given.lastIndexOf('/')) : input.milestone;
          const { decisions, investigations } = trace.of(root, milestone);
          return refused(`there is no ${word} "${given}" in this project. ${milestone}'s ${word}s: ${ids(kind === 'd' ? decisions : investigations)}`);
        }
      }
      return { problem: null };
    },
  };
}
