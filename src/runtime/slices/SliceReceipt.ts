/** What a slice's receipt says: gathered by the engine when the slice is done or has failed. */
export interface SliceReceiptFacts {
  title: string;
  state: 'done' | 'failed';
  /** Why it failed, in a line. */
  reason: string | null;
  mergeCommit: string | null;
  mergedInto: string | null;
  /** When it was merged or failed. */
  at: number;
  specPath: string;
  /** How many acceptance items its spec lists, when Relay could read them. */
  acceptance: number | null;
  /** How many of its checks were met when they were last ruled on, of how many ruled. Null: they were never ruled on. */
  checks?: { met: number; of: number } | null;
  /** How much evidence was recorded for it, and how much of that is on the code as it ended. */
  evidence?: { recorded: number; current: number } | null;
  /** Its latest revision: the code put up when its build was approved. */
  revision?: { n: number; commit: string | null } | null;
  /** What the merge changed. */
  changed: { files: number; added: number; removed: number } | null;
  tests: { command: string; passed: boolean; passCount: number | null } | null;
  /** Each reviewer's last verdict. */
  reviews: { reviewer: string; verdict: string }[];
  tries: { n: number; of: number } | null;
  /**
   * A slice of the new core's pipeline: its proof (`proofOf` in core/sliceLog.ts: the tests Relay ran, who checked it
   * and what they said, its commit) and how many times its builder was given the work, both read from its event list.
   * Its receipt has no per-check rulings, evidence or revisions: the pipeline keeps none.
   */
  pipeline?: { proof: string; builds: number };
}

const two = (value: number) => String(value).padStart(2, '0');
const when = (at: number) => {
  const date = new Date(at);
  return `${date.getFullYear()}-${two(date.getMonth() + 1)}-${two(date.getDate())} ${two(date.getHours())}:${two(date.getMinutes())}`;
};
const sentence = (text: string) => (text ? `${text.charAt(0).toUpperCase()}${text.slice(1)}` : text);

/** The one line a slice ends with, in its chat and at the top of its receipt. */
export function sliceResultLine(facts: Pick<SliceReceiptFacts, 'state' | 'reason' | 'mergeCommit' | 'mergedInto'>): string {
  if (facts.state === 'done') {
    return facts.mergeCommit ? `Done. Merged into ${facts.mergedInto ?? 'your branch'} as ${facts.mergeCommit}.` : 'Done. Merged.';
  }
  return `Failed. ${sentence(facts.reason ?? 'it could not be finished')}.`;
}

/**
 * A slice's receipt: one per slice, always in the same short form, replaced when the slice is tried
 * again. A line Relay has no fact for says so rather than being left out, so every receipt reads the same.
 */
export function sliceReceipt(facts: SliceReceiptFacts): string {
  const result: [string, string] = ['Result', facts.state === 'done' ? `Done, merged into ${facts.mergedInto ?? 'your branch'}${facts.mergeCommit ? ` as ${facts.mergeCommit}` : ''} on ${when(facts.at)}` : `Failed on ${when(facts.at)}: ${facts.reason ?? 'it could not be finished'}`];
  const changed: [string, string] = ['Changed', facts.changed ? `${facts.changed.files} file${facts.changed.files === 1 ? '' : 's'} (+${facts.changed.added} −${facts.changed.removed})` : facts.state === 'done' ? 'not recorded' : 'nothing merged'];
  const rows: [string, string][] = facts.pipeline
    ? [result, ['Asked', facts.specPath], changed, ['Proof', facts.pipeline.proof || 'none yet'], ['Builds', `${facts.pipeline.builds}`]]
    : [
        result,
        ['Asked', `${facts.specPath}${facts.acceptance !== null ? ` (${facts.acceptance} check${facts.acceptance === 1 ? '' : 's'})` : ''}`],
        ['Checks', facts.checks ? `${facts.checks.met} of ${facts.checks.of} met` : facts.acceptance ? 'not ruled on' : 'none written'],
        ['Evidence', facts.evidence?.recorded ? `${facts.evidence.recorded} recorded, ${facts.evidence.current} on the code as it ended` : 'none recorded'],
        ['Revision', facts.revision ? `R${facts.revision.n}${facts.revision.commit ? ` at ${facts.revision.commit}` : ''}` : 'none: its build was never approved'],
        changed,
        ['Tests', facts.tests ? `${facts.tests.command} ${facts.tests.passed ? 'passed' : 'failed'}${facts.tests.passCount !== null ? `, ${facts.tests.passCount} test${facts.tests.passCount === 1 ? '' : 's'}` : ''}` : 'none ran'],
        ['Review', facts.reviews.length ? facts.reviews.map((review) => `${review.reviewer} ${review.verdict === 'approved' ? 'approved' : review.verdict === 'changes_needed' ? 'asked for changes' : 'gave no verdict'}`).join('; ') : 'not reviewed'],
        ['Tries', facts.tries ? `${facts.tries.n} of ${facts.tries.of}` : 'none'],
      ];
  const width = Math.max(...rows.map(([label]) => label.length)) + 2;
  return [`# ${facts.title}`, '', '```', ...rows.map(([label, value]) => `${`${label}:`.padEnd(width)} ${value}`), '```', ''].join('\n');
}
