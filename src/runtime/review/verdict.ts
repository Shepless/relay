import type { Check, Review, ReviewFinding } from '../../shared/contracts/orchestration';

export interface RequiredReviewer {
  agent: string;
  /** Which part of the change they look at; '' when the review is not split. */
  shard: string;
  /** Why they were asked: named by the caller, or the rule that required them. */
  reason: string;
}

export interface ReviewerRow {
  reviewer: string;
  shard: string;
  /** The round of their latest verdict; 0 when they have given none. */
  round: number;
  /** How their latest round stands: every verdict of it must approve for it to count as approved. */
  verdict: 'approved' | 'changes_needed' | 'failed' | 'none';
  /** Whether that verdict was given on the tree as it is now. */
  current: boolean;
  reason: string;
}

export interface LoopVerdict {
  verdict: 'approved' | 'changes_needed' | 'unreviewed';
  /** The last check on the current tree: true, false, or undefined when none ran on it. */
  checkPassed: boolean | undefined;
  rows: ReviewerRow[];
}

/**
 * The one place a verdict is worked out (brief, section 10.3). The loop, the board and the receipt
 * all call this with the same rows, so a header can never disagree with its table.
 *
 * Approved only when the latest verdict of every required reviewer and shard approves the tree as
 * it is now, and the check passed on that same tree (or the project has no check). A reviewer who
 * answered twice in their latest round with a split verdict has not approved.
 */
export function loopVerdict(input: {
  reviews: readonly Review[];
  checks: readonly Check[];
  required: readonly RequiredReviewer[];
  stamp: string;
  checkRequired: boolean;
  /**
   * What the check found (D.5), when it keeps findings: a reviewer whose musts are all settled has approved, and its
   * approval stands as the work moves on (it is not asked again; the tests must still pass on the files as they are).
   */
  findings?: readonly Pick<ReviewFinding, 'reviewerAgent' | 'shard' | 'severity' | 'state'>[];
}): LoopVerdict {
  const onTree = input.checks.filter((check) => check.treeStamp === input.stamp && (check.state === 'passed' || check.state === 'failed' || check.state === 'errored'));
  const lastCheck = onTree.at(-1);
  const checkPassed = lastCheck ? lastCheck.state === 'passed' : undefined;

  // Everyone required, plus anyone who reviewed without being required: their verdict counts too
  const keys = new Map<string, RequiredReviewer>();
  for (const reviewer of input.required) {
    keys.set(`${reviewer.agent}\0${reviewer.shard}`, reviewer);
  }
  for (const review of input.reviews) {
    const key = `${review.reviewerAgent}\0${review.shard}`;
    if (!keys.has(key)) {
      keys.set(key, { agent: review.reviewerAgent, shard: review.shard, reason: review.reason ?? 'reviewed' });
    }
  }
  const rows: ReviewerRow[] = [...keys.values()].map((reviewer) => {
    const theirs = input.reviews.filter((review) => review.reviewerAgent === reviewer.agent && review.shard === reviewer.shard);
    const round = Math.max(0, ...theirs.map((review) => review.round));
    // (the latest of that round only: the same work reviewed again on the same try, after the files moved
    // under the first review, replaces the earlier verdict instead of being held back by it)
    const latest = theirs.filter((review) => review.round === round).slice(-1);
    const said = !latest.length ? 'none' : latest.every((review) => review.verdict === 'approved') ? 'approved' : latest.some((review) => review.verdict === 'changes_needed') ? 'changes_needed' : 'failed';
    const open = input.findings?.some((finding) => finding.reviewerAgent === reviewer.agent && finding.shard === reviewer.shard && finding.severity === 'must' && (finding.state === 'open' || finding.state === 'disputed'));
    const settled = input.findings !== undefined && (said === 'approved' || said === 'changes_needed') && !open;
    const verdict = settled ? 'approved' : said;
    return { reviewer: reviewer.agent, shard: reviewer.shard, round, verdict, current: settled || (latest.length > 0 && latest.every((review) => review.treeStamp === input.stamp)), reason: reviewer.reason };
  });

  const reviewed = rows.some((row) => row.verdict !== 'none');
  const allApprove = rows.length > 0 && rows.every((row) => row.verdict === 'approved' && row.current);
  const checkOk = input.checkRequired ? checkPassed === true : checkPassed !== false;
  const verdict = !reviewed ? 'unreviewed' : allApprove && checkOk ? 'approved' : 'changes_needed';
  return { verdict, checkPassed, rows };
}

/** The part a second reviewer is given on a risky change. */
export const SECOND_OPINION = 'second opinion';

/**
 * Who checks a change of this size (D.4), the one rule for the old pipeline and the new core's: small, the one quick
 * evidence check by the first reviewer; normal, the reviewers named; ui, those and the UI designer; risky, those,
 * every reviewer a path rule requires, and a second opinion from another model family.
 */
export function reviewersFor(tier: 'small' | 'normal' | 'ui' | 'risky', named: RequiredReviewer[], required: { agent: string; reason: string }[], hasAgent: (agent: string) => boolean): RequiredReviewer[] {
  const list: RequiredReviewer[] = tier === 'small' ? named.slice(0, 1) : [...named];
  const add = (reviewer: RequiredReviewer) => {
    if (!list.some((other) => other.agent === reviewer.agent && other.shard === reviewer.shard)) {
      list.push(reviewer);
    }
  };
  if (tier === 'ui' && hasAgent('UIDesigner') && !list.some((reviewer) => reviewer.agent === 'UIDesigner')) {
    add({ agent: 'UIDesigner', shard: '', reason: 'a change seen on screen' });
  }
  if (tier === 'risky') {
    for (const extra of required) {
      if (!list.some((reviewer) => reviewer.agent === extra.agent)) {
        add({ agent: extra.agent, shard: '', reason: extra.reason });
      }
    }
    if (named[0] && new Set(named.map((reviewer) => reviewer.agent)).size === 1) {
      add({ agent: named[0].agent, shard: SECOND_OPINION, reason: 'a risky change: a second opinion from another model family' });
    }
  }
  return list;
}
