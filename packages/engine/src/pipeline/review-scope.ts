// What a re-review is shown beyond the first: the run's earlier judged reviews and the repair made since, so a reviewer
// verifies what was found instead of hunting the whole diff afresh. A review that never ruled (`verdict IS NULL`: a runner
// abort) is not a round, so a retry after one is still a full first review. Every query seeks one run's rows by index.
import type { ReviewVerdict, StepSlotConfig } from '@relay-v3/contract';
import type { SqlConnection } from '@relay-v3/storage';

/** A review that ruled, and the commit it was shown (the latest build or repair head before it). */
export interface PriorReview {
  readonly round: number;
  readonly verdict: ReviewVerdict;
  readonly summary: string | null;
  readonly findings: readonly string[];
  readonly defectKeys: readonly string[];
  readonly reviewedCommit: string | null;
}

/** What a round 2+ review is told: the review it verifies, what the repair changed since, and any file the repair strayed into. */
export interface Rereview {
  readonly round: number;
  readonly previous: PriorReview;
  /** The files changed from the reviewed commit to HEAD; undefined when git could not list them. */
  readonly repairFiles: readonly string[] | undefined;
  readonly scopeWarnedFiles: readonly string[];
}

/** The change a review is shown: the commit the build started from, the files it committed over it (undefined when git could not list them), pre-review scope-warned files for Round 1, and a re-review's history. */
export interface ReviewScope {
  readonly baseCommit: string;
  readonly changedFiles: readonly string[] | undefined;
  readonly scopeWarnedFiles?: readonly string[] | undefined;
  readonly rereview?: Rereview | undefined;
}

/** The run's judged reviews, oldest first (`step_dispatches_run_created` seeks the run and serves the order); a reviewer's own (`?2`) reads its own findings, not a dual round's merged ruling. */
export const PRIOR_REVIEWS = `SELECT rowid, verdict,
    CASE WHEN ?2 IS NULL OR json_type(config_json, '$.own') IS NULL THEN summary ELSE json_extract(config_json, '$.own.summary') END AS summary,
    CASE WHEN ?2 IS NULL OR json_type(config_json, '$.own') IS NULL THEN findings_json ELSE json_extract(config_json, '$.own.findings') END AS findings,
    CASE WHEN ?2 IS NOT NULL AND json_type(config_json, '$.own.defectKeys') IS NOT NULL
      THEN json_extract(config_json, '$.own.defectKeys') ELSE json_extract(config_json, '$.defectKeys') END AS defectKeys
  FROM step_dispatches
  WHERE run_id = ?1 AND step_type = 'review' AND verdict IS NOT NULL AND outcome IS NOT 'interrupted'
    AND (?2 IS NULL OR (runner_kind = ?2 AND model_id = ?3 AND effort IS ?4 AND speed IS ?5))
  ORDER BY created_at, rowid`;
/** The commit the build or repair left before dispatch `?2` (by rowid): what a review of it was shown. */
export const REVIEWED_COMMIT_BEFORE = `SELECT head_commit AS commitId FROM step_dispatches
  WHERE run_id = ?1 AND head_commit IS NOT NULL AND rowid < ?2 ORDER BY created_at DESC, rowid DESC LIMIT 1`;
/** The files repairs touched out of scope in this run after dispatch `?2` (`pipeline_events_run` seeks the run, the dispatch by its key). */
export const SCOPE_WARNINGS_SINCE = `SELECT e.data_json AS data FROM pipeline_events AS e JOIN step_dispatches AS d ON d.id = e.dispatch_id
  WHERE e.run_id = ?1 AND e.kind = 'repair_scope_warning' AND d.rowid > ?2 ORDER BY e.id`;

interface PriorRow { rowid: number; verdict: ReviewVerdict; summary: string | null; findings: string | null; defectKeys: string | null }

/** `PRIOR_REVIEWS`' route binds (`?2`..`?5`): all null for a single review, which counts every reviewer's rounds. */
const routeBinds = (route: StepSlotConfig | undefined): (string | null)[] =>
  route ? [route.runner, route.model, route.effort ?? null, route.speed ?? null] : [null, null, null, null];

/**
 * The round the next review of `runId` is, the latest judged review before it, and the files repairs strayed into since
 * (or all pre-review warnings when `round === 1`). A dual review passes the reviewer's `route`: each reviewer verifies its
 * own earlier findings, not its peer's.
 */
export function loadReviewHistory(conn: SqlConnection, runId: string, route?: StepSlotConfig): { round: number; previous: PriorReview | null; scopeWarnedFiles: readonly string[] } {
  const prior = conn.prepare(PRIOR_REVIEWS).all(runId, ...routeBinds(route)) as unknown as PriorRow[];
  const last = prior.at(-1);
  // SQLite rowids start at 1, so `0` loads all pre-review `repair_scope_warning` events for Round 1.
  const warned = (conn.prepare(SCOPE_WARNINGS_SINCE).all(runId, last?.rowid ?? 0) as { data: string }[])
    .flatMap(({ data }) => (JSON.parse(data) as { files?: string[] }).files ?? []);
  const scopeWarnedFiles = [...new Set(warned)].sort();
  if (!last) return { round: 1, previous: null, scopeWarnedFiles };
  const reviewed = conn.prepare(REVIEWED_COMMIT_BEFORE).get(runId, last.rowid) as { commitId: string } | undefined;
  return {
    round: prior.length + 1,
    previous: {
      round: prior.length, verdict: last.verdict, summary: last.summary,
      findings: JSON.parse(last.findings ?? '[]') as string[], defectKeys: JSON.parse(last.defectKeys ?? '[]') as string[],
      reviewedCommit: reviewed?.commitId ?? null,
    },
    scopeWarnedFiles,
  };
}

const list = (files: readonly string[]): string => files.map((file) => `- ${file}`).join('\n');

/** Spotlight section for files a repair touched out of scope (shown on Round 1 reviews and Round 2+ re-reviews). */
export const scopeWarningsSection = (files: readonly string[]): string =>
  `Out-of-scope files a repair touched (audit these carefully for test-weakening or scope drift):\n${list(files)}`;

/** The re-review section of a review's task: what to verify, what changed since, and the rules that keep the review from moving the goalposts. */
export function rereviewSection({ round, previous, repairFiles, scopeWarnedFiles }: Rereview): string {
  const since = previous.reviewedCommit ? `${previous.reviewedCommit.slice(0, 12)}..HEAD` : 'the last review';
  const lines = [`Re-review (round ${round}):`];
  if (previous.reviewedCommit) lines.push(`Previously reviewed commit: ${previous.reviewedCommit}`);
  lines.push(repairFiles === undefined ? `Files changed since the last review: they could not be listed; inspect ${since} directly.`
    : repairFiles.length === 0 ? `Files changed since the last review (${since}): none` : `Files changed since the last review (${since}):\n${list(repairFiles)}`);
  if (scopeWarnedFiles.length > 0) lines.push(scopeWarningsSection(scopeWarnedFiles));
  lines.push(`Prior review (round ${previous.round}, verdict: ${previous.verdict}) findings to verify:`);
  if (previous.summary) lines.push(previous.summary);
  lines.push(previous.findings.length === 0 ? 'None recorded.' : list(previous.findings));
  if (previous.defectKeys.length) lines.push(
    `Prior blocking keys: ${previous.defectKeys.join(', ')}`,
    'Use the part after "check:" as the check ID or after "class:" as the defectClass.',
  );
  lines.push(
    'Focus strictly on three things: every prior "must" finding is resolved, every acceptance check is met, and the repair diff introduces no genuine regression (in it or its direct callers). '
    + 'On code the repair did not touch, add no new findings: no speculative edge cases, alternate interpretations, polish, style or refactors. The only exception is a new "must" for an indisputable crash, security hole or data-loss bug. '
    + 'When all three hold and there is no such exception, give approve.',
  );
  return lines.join('\n');
}
