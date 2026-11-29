import type { SentBack, SliceProgress, SliceState } from '../../shared/contracts/slices';

/**
 * How a slice at work is going, in one line (Part E, "Progress"; stage 5 decision 8): the stage it is in, what its
 * agent at work is doing, and when it started. The one rule for a working slice's line: Home's Working rows, the
 * Board's cards and the slice's record read it, and decide nothing themselves. There is no "usually takes" (decision 1).
 *
 * - The stage is the pipeline's own: build, the tests, the check, merging. While its builder fixes what the check
 *   found, it is still in the check ("Check · Coder: fixing 2 findings"); while it fixes the failing tests, in the
 *   tests.
 * - What is being done: the builder fixing the check's findings or the failing tests, said as such; else what its
 *   agent at work is doing this minute (`liveStep`); else, while it is being added, how that stands.
 * - Since: when this build of it began (its job), not when it last moved.
 */
export function sliceProgress(input: {
  state: SliceState;
  /** When its job began. */
  startedAt: number;
  /** The pipeline's saved stage, and whether its builder makes the small fixes of an approval. */
  phase?: string;
  fixingSmall?: boolean;
  builder?: string;
  /** The last time it went back to its builder, when that is being fixed now. */
  sentBack?: SentBack;
  /** The check's points its builder has not answered yet. */
  openFindings: number;
  /** What its agent at work is doing this minute (`liveStep`). */
  live: string | null;
  /** How adding it stands, while it is being added. */
  adding?: string | null;
}): SliceProgress | null {
  const { state } = input;
  if (state !== 'building' && state !== 'checking' && state !== 'reviewing' && state !== 'merging') {
    return null;
  }
  const builder = input.builder || 'Coder';
  const fixing = state === 'building' && input.phase === 'build' ? (input.fixingSmall ? 'review' : input.sentBack?.state === 'fixing' ? input.sentBack.why : undefined) : undefined;
  if (fixing === 'review') {
    return { stage: 'reviewing', doing: `${builder}: fixing ${input.openFindings ? `${input.openFindings} finding${input.openFindings === 1 ? '' : 's'}` : 'what the check found'}`, since: input.startedAt };
  }
  if (fixing === 'tests') {
    return { stage: 'checking', doing: `${builder}: fixing the failing tests`, since: input.startedAt };
  }
  return { stage: state, doing: state === 'merging' ? input.adding || null : input.live, since: input.startedAt };
}
