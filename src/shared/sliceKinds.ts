/**
 * What a slice is: a feature, a bug, a tidy-up or a chore. Kept in its plan's front matter as `kind: bug`. The kind
 * sets the least its plan must hold; effort or size is never asked for. A slice planned before kinds has none.
 */
export const SLICE_KINDS = ['feature', 'bug', 'tidy', 'chore'] as const;
export type SliceKind = (typeof SLICE_KINDS)[number];
export const KIND_WORD: Record<SliceKind, string> = { feature: 'Feature', bug: 'Bug', tidy: 'Tidy-up', chore: 'Chore' };

export const isSliceKind = (word: string | undefined): word is SliceKind => SLICE_KINDS.some((kind) => kind === word);

/** What each kind needs beyond an Outcome, a check and a task, as agents are told it. */
export const KIND_NEEDS: Record<SliceKind, string> = {
  feature: 'a check proved by tests or in the product, and three tasks or more',
  bug: 'a check proved by tests',
  tidy: 'a check proved by tests',
  chore: 'nothing more',
};

/** The kinds and what each needs, in one paragraph. */
export const KINDS_FORMAT = `A slice states its kind in slice_save (\`kind\`): ${SLICE_KINDS.map((kind) => `${kind} (${KIND_WORD[kind]}) needs ${KIND_NEEDS[kind]}`).join('; ')}. Every kind needs an Outcome, a check and a task. Never give an effort or a size.`;

/** What the plan lacks for its kind, each as a phrase ("a check proved by tests"); none when it holds enough. A slice with no kind needs nothing more. */
export function kindGaps(kind: SliceKind | null | undefined, plan: { acceptance: { kind: string | null }[]; tasks: unknown[] }): string[] {
  if (kind === 'feature') {
    return [
      ...(plan.acceptance.some((check) => check.kind === 'tests' || check.kind === 'product') ? [] : ['a check proved by tests or in the product (proof: tests | proof: in the product)']),
      ...(plan.tasks.length >= 3 ? [] : [`three tasks (it has ${plan.tasks.length})`]),
    ];
  }
  if (kind === 'bug' || kind === 'tidy') {
    return plan.acceptance.some((check) => check.kind === 'tests') ? [] : ['a check proved by tests (proof: tests)'];
  }
  return [];
}
