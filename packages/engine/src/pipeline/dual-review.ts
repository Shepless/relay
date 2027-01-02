// A review step with `parallelModels: 2` or `3` runs that many reviewers at once and rules once: the verdicts merge by severity
// (`needs_decision` over `changes_needed` over an approval), and a round 2+ re-runs only the reviewers who dissented.
import { withoutRepeatedSlots, type ReviewVerdict, type StepSlotConfig } from '@relay-v3/contract';

/** How many reviewers a review step runs at once (its `parallelModels`, 1 to 3); 1 is the ordinary single review. */
export const reviewerCount = (step: { readonly step_type: string; readonly parallelModels?: 1 | 2 | 3 | undefined }): number =>
  step.step_type === 'review' ? step.parallelModels ?? 1 : 1;

/** One acceptance-check ruling recorded by a reviewer's `verdict` tool call. */
export interface CheckRuling {
  readonly checkId: string;
  readonly met: boolean;
  readonly reason?: string;
}

/** The most hunks a review (merged or not) asks the owner to look at closely. */
export const MOST_LOOK_CLOSELY = 5;

/** One hunk a reviewer asks the owner to read closely; `by` names the reviewer once two reviews are merged. */
export interface LookClosely {
  readonly file: string;
  readonly line?: number;
  readonly note: string;
  readonly by?: string;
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

/** Most blocking first: the order summaries are told in. */
const SEVERITY: Record<ReviewVerdict, number> = { needs_decision: 0, changes_needed: 1, approve_with_fixes: 2, approve: 3 };

const unique = (lines: readonly string[]): string[] => [...new Set(lines)];

/**
 * The one ruling of rulings in owner order. A repair is handed every blocking finding of every reviewer in one list; an
 * approval keeps all findings, `[small]` notes included, on its record for the owner to read. Summaries lead with the most
 * blocking reviewer's, equals in owner order.
 */
export function mergeRulings(rulings: readonly Ruling[]): Merged {
  const has = (verdict: ReviewVerdict): boolean => rulings.some((ruling) => ruling.verdict === verdict);
  const verdict: ReviewVerdict = has('needs_decision') ? 'needs_decision' : has('changes_needed') ? 'changes_needed'
    : rulings.every((ruling) => ruling.verdict === 'approve') ? 'approve' : 'approve_with_fixes';
  const all = rulings.flatMap((ruling) => ruling.findings);
  const summaries = rulings.toSorted((a, b) => SEVERITY[a.verdict] - SEVERITY[b.verdict]).flatMap((ruling) => (ruling.summary ? [ruling.summary] : []));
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

/**
 * The lanes' callouts as one list capped at MOST_LOOK_CLOSELY, each attributed to its lane's reviewer: taken in turn from
 * each lane (so one reviewer cannot crowd the other out), a hunk two reviewers both flagged kept once.
 */
export function mergeLookClosely(perLane: readonly { readonly by: string; readonly items: readonly LookClosely[] }[]): LookClosely[] {
  const merged: LookClosely[] = [];
  const seen = new Set<string>();
  const rounds = Math.max(0, ...perLane.map(({ items }) => items.length));
  for (let at = 0; at < rounds && merged.length < MOST_LOOK_CLOSELY; at++) {
    for (const { by, items } of perLane) {
      const item = items[at];
      const key = item && `${item.file}:${item.line ?? ''}`;
      if (!item || seen.has(key as string) || merged.length >= MOST_LOOK_CLOSELY) continue;
      seen.add(key as string);
      merged.push({ ...item, by });
    }
  }
  return merged;
}

const sameSlot = (a: StepSlotConfig, b: StepSlotConfig): boolean => withoutRepeatedSlots([a, b]).length === 1;

/**
 * A parallel review step's next round: `kept`, the `approvers` still configured in `models` whose approval stands into a
 * re-review (with every slot approved there is no dissent to re-run, so all review afresh), and `lanes`, how many
 * reviewers must run now.
 */
export function reviewRound(approvers: readonly StepSlotConfig[], models: readonly StepSlotConfig[], width: number): { readonly kept: readonly StepSlotConfig[]; readonly lanes: number } {
  const active = approvers.filter((slot) => models.some((configured) => sameSlot(slot, configured)));
  const target = Math.min(width, models.length);
  const kept = active.length >= target ? [] : active;
  return { kept, lanes: Math.max(1, target - kept.length) };
}

/** Whether `models` still has at least one slot not in `taken` (matching runner, model, effort and speed). */
export const hasFallbackSlot = (models: readonly StepSlotConfig[], taken: readonly StepSlotConfig[]): boolean =>
  models.some((slot) => !taken.some((other) => sameSlot(slot, other)));
