// The one rule for where a slice's work lands. Builds, merge recoveries and the merge queue all read it here, so they
// cannot disagree. A standalone quick task has no milestone: where the project integrates through milestone branches it
// goes through its own pull request, never straight onto the target branch.
import type { SqlConnection } from '@relay-v3/storage';

type DeliveryMode = 'direct' | 'pull_request' | 'milestone_branch';

interface DeliveryMilestone {
  readonly id: string;
  readonly code: string | null;
  readonly branchName: string | null;
}

/** Onto the target branch (`direct`), a pull request against it, or the slice's milestone branch. */
export type DeliveryTarget =
  | { readonly mode: 'direct' | 'pull_request' }
  | { readonly mode: 'milestone_branch'; readonly milestone: DeliveryMilestone };

/** The open pull request a GitHub alert's fix slice pushes onto, instead of opening one of its own. */
export interface PrFixTarget {
  readonly number: number;
  readonly url: string;
  /** The pull request's branch on origin: a slice's own `relay/slice-*` branch, or its milestone's branch. */
  readonly branch: string;
  /** Set when the pull request is a milestone's, so the milestone's recorded push moves with it. */
  readonly milestoneId: string | null;
}

/** A slice as its delivery needs it. */
export interface SliceDelivery {
  readonly title: string;
  /** A standalone quick task's plain intent; null for a milestone's slice. */
  readonly intent: string | null;
  readonly target: DeliveryTarget;
  /** Present for a `pr_fix` slice: it lands on this pull request's branch whatever the delivery mode says. */
  readonly prFix: PrFixTarget | null;
  /** A pull request only because a quick task has no milestone branch to join. */
  readonly standsInForBranch: boolean;
  readonly autoMerge: boolean;
  /** Whether a branch this slice lands on locally is then pushed to `origin`. */
  readonly autoPush: boolean;
}

interface Row {
  readonly title: string;
  readonly plan: string;
  readonly milestoneId: string | null;
  readonly code: string | null;
  readonly branchName: string | null;
  readonly mode: DeliveryMode;
  readonly prMergeMode: string;
  readonly autoPush: number;
}

const SLICE_DELIVERY = `SELECT s.title, s.spec_markdown AS plan, m.id AS milestoneId, m.code, m.branch_name AS branchName,
    p.delivery_mode AS mode, p.pr_merge_mode AS prMergeMode, p.auto_push AS autoPush
  FROM slices AS s JOIN project_settings AS p ON p.id = 1 LEFT JOIN milestones AS m ON m.id = s.milestone_id WHERE s.id = ?`;

const PR_FIX_LINK = `SELECT pr_number AS number, url, pr_branch AS branch, milestone_id AS milestoneId FROM external_links
  WHERE slice_id = ? AND kind = 'pr_fix' AND pr_number IS NOT NULL AND pr_branch IS NOT NULL ORDER BY updated_at DESC, id LIMIT 1`;

function targetOf({ mode, milestoneId, code, branchName }: Row): DeliveryTarget {
  if (mode !== 'milestone_branch') return { mode };
  return milestoneId === null ? { mode: 'pull_request' } : { mode, milestone: { id: milestoneId, code, branchName } };
}

/** How slice `sliceId` is delivered under the project's current settings; undefined when there is no such slice. */
export function readSliceDelivery(conn: SqlConnection, sliceId: string): SliceDelivery | undefined {
  const row = conn.prepare(SLICE_DELIVERY).get(sliceId) as Row | undefined;
  if (!row) return undefined;
  const standalone = row.milestoneId === null;
  return {
    title: row.title,
    intent: standalone ? row.plan.trim() : null,
    target: targetOf(row),
    prFix: (conn.prepare(PR_FIX_LINK).get(sliceId) as PrFixTarget | undefined) ?? null,
    standsInForBranch: standalone && row.mode === 'milestone_branch',
    autoMerge: row.prMergeMode === 'auto',
    autoPush: row.autoPush === 1,
  };
}
