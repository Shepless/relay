// A review step with `parallelReviewers: 2` runs two reviewers at once and rules once: the verdicts merge by severity
// (`needs_decision` over `changes_needed` over an approval), and a round 2+ re-runs only the reviewers who dissented.
import type { ReviewVerdict, StepSlotConfig } from '@relay-v3/contract';

/** The reviewers one dual review step runs at once. */
export const DUAL_REVIEWERS = 2;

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

/** The reviewers that keep their approval into a re-review: with every slot approved there is no dissent to re-run, so all review afresh. */
export const keptApprovers = (approvers: readonly StepSlotConfig[]): readonly StepSlotConfig[] => (approvers.length >= DUAL_REVIEWERS ? [] : approvers);
