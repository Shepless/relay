// A review step with `parallelReviewers: 2` runs two reviewers at once and rules once: the verdicts merge by severity
// (`needs_decision` over `changes_needed` over an approval), and a round 2+ re-runs only the reviewers who dissented.
import { withoutRepeatedSlots, type ReviewVerdict, type StepSlotConfig } from '@relay-v3/contract';

/** The reviewers one dual review step runs at once. */
export const DUAL_REVIEWERS = 2;

/** One acceptance-check ruling recorded by a reviewer's `verdict` tool call. */
export interface CheckRuling {
  readonly checkId: string;
  readonly met: boolean;
  readonly reason?: string;
}

/** One reviewer's ruling this round. */
interface Ruling {
  readonly verdict: ReviewVerdict;
  readonly findings: readonly string[];
  readonly summary?: string | undefined;
}

export const approves = (verdict: ReviewVerdict | null | undefined): verdict is 'approve' | 'approve_with_fixes' => verdict === 'approve' || verdict === 'approve_with_fixes';

/** The merged ruling and which of the rulings (by index) carries it. */
interface Merged {
  readonly primary: number;
  readonly verdict: ReviewVerdict;
  readonly findings: readonly string[];
  readonly summary: string | undefined;
}

const unique = (lines: readonly string[]): string[] => [...new Set(lines)];

/**
 * The one ruling of rulings in owner order. A repair is handed every blocking finding of every reviewer in one list; an
 * approval keeps all findings, `[small]` notes included, on its record for the owner to read.
 */
export function mergeRulings(rulings: readonly Ruling[]): Merged {
  const has = (verdict: ReviewVerdict): boolean => rulings.some((ruling) => ruling.verdict === verdict);
  const verdict: ReviewVerdict = has('needs_decision') ? 'needs_decision' : has('changes_needed') ? 'changes_needed'
    : rulings.every((ruling) => ruling.verdict === 'approve') ? 'approve' : 'approve_with_fixes';
  const all = rulings.flatMap((ruling) => ruling.findings);
  const summaries = rulings.flatMap((ruling) => (ruling.summary ? [ruling.summary] : []));
  return {
    primary: Math.max(0, rulings.findIndex((ruling) => ruling.verdict === verdict)),
    verdict,
    findings: unique(approves(verdict) ? all : all.filter((finding) => !finding.startsWith('[small]'))),
    summary: summaries.length > 0 ? summaries.join('\n\n') : undefined,
  };
}

/**
 * Merges concurrent reviewers' rulings on each acceptance check deterministically (AND of `met`):
 * a check is met only when every reviewer that ruled it marked it met, preserving unmet reasons in owner order.
 */
export function mergeCheckRulings(perLane: readonly (readonly CheckRuling[])[]): CheckRuling[] {
  const byCheck = new Map<string, CheckRuling[]>();
  for (const lane of perLane) {
    for (const ruling of lane) {
      const list = byCheck.get(ruling.checkId);
      if (list) list.push(ruling);
      else byCheck.set(ruling.checkId, [ruling]);
    }
  }
  return [...byCheck.entries()].map(([checkId, rulings]) => {
    const met = rulings.every((ruling) => ruling.met);
    const reasons = unique(rulings.filter((ruling) => ruling.met === met && ruling.reason).map((ruling) => ruling.reason as string));
    return { checkId, met, ...(reasons.length > 0 ? { reason: reasons.join('; ') } : {}) };
  });
}

const sameSlot = (a: StepSlotConfig, b: StepSlotConfig): boolean => withoutRepeatedSlots([a, b]).length === 1;

/** The reviewers still configured in `models` that keep their approval into a re-review: with every slot approved there is no dissent to re-run, so all review afresh. */
export function keptApprovers(approvers: readonly StepSlotConfig[], models: readonly StepSlotConfig[]): readonly StepSlotConfig[] {
  const active = approvers.filter((slot) => models.some((configured) => sameSlot(slot, configured)));
  const target = Math.min(DUAL_REVIEWERS, models.length);
  return active.length >= target ? [] : active;
}

/** Whether `models` still has at least one slot not in `taken` (matching runner, model, effort and speed). */
export const hasFallbackSlot = (models: readonly StepSlotConfig[], taken: readonly StepSlotConfig[]): boolean =>
  models.some((slot) => !taken.some((other) => sameSlot(slot, other)));
