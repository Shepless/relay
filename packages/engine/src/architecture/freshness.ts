// Keeps stored AI findings fresh: a zero-token quote re-check on every scan, the rules for the daily deep audit, and the
// Fast update that judges only what changed while keeping the rest of a deep audit.
import { join } from 'node:path';
import { BLUEPRINT_VERSION } from './blueprint';
import type { ArchitectureCandidate } from './candidates';
import {
  findQuoteLine, MAX_APPROACHES, MAX_DEEP_APPROACHES, MAX_DEEP_FINDINGS, MAX_FINDINGS, qualityLimits, readQuotableLines, splitAccepted,
  type Suppressions,
} from './quality-review';
import { findingFiles, patternFiles, type ArchitecturePattern, type ArchitectureReviewData, type ArchitectureSemanticFinding } from './review';

const AUTO_REFRESH_INTERVAL_MS = 24 * 60 * 60 * 1_000;
/** How long after a failed daily refresh a merge may try it once more. */
export const AUTO_REFRESH_RETRY_MS = 15 * 60 * 1_000;
/** The least time between two automatic Fast re-checks of flagged items. */
const FAST_RECHECK_COOLDOWN_MS = 15 * 60 * 1_000;

type Finding = ArchitectureSemanticFinding;
interface QuoteCheck { readonly quote: string | undefined; readonly quoteLine: number | undefined; readonly status: 'open' | 'may_be_fixed' }

async function checkQuote(repoDir: string, finding: Finding, files: Map<string, string[] | null>): Promise<QuoteCheck> {
  if (!files.has(finding.path)) files.set(finding.path, await readQuotableLines(join(repoDir, finding.path)));
  const content = files.get(finding.path);
  const { quote, quoteLine } = finding;
  if (!content) return { quote, quoteLine, status: 'may_be_fixed' };
  // Findings stored before quotes were verified can only be told apart by their file still being there.
  if (quote === undefined) return { quote, quoteLine, status: 'open' };
  const line = findQuoteLine(content, quote, quoteLine ?? 1);
  return line === null ? { quote, quoteLine, status: 'may_be_fixed' } : { quote, quoteLine: line, status: 'open' };
}

/**
 * Reads each stored finding's file once, at no token cost, and returns how to re-mark a review: code that is gone or
 * changed reads "May be fixed", and reads open again if it comes back. Applied to whichever review is latest when saved.
 */
export async function reverifyStoredReviewQuotes(
  repoDir: string, review: ArchitectureReviewData | null,
): Promise<(latest: ArchitectureReviewData) => ArchitectureReviewData> {
  const files = new Map<string, string[] | null>();
  const checks = new Map<string, QuoteCheck>();
  for (const finding of review?.semanticFindings ?? []) checks.set(finding.key, await checkQuote(repoDir, finding, files));
  return (latest) => (latest.semanticFindings ? {
    ...latest,
    semanticFindings: latest.semanticFindings.map((finding) => {
      const check = checks.get(finding.key);
      if (!check || check.quote !== finding.quote) return finding;
      return { ...finding, status: check.status, ...(check.quoteLine === undefined ? {} : { quoteLine: check.quoteLine }) };
    }),
  } : latest);
}

/** The findings whose code is still there, at the line it is on now. */
export async function stillQuoted(repoDir: string, findings: readonly Finding[]): Promise<Finding[]> {
  const files = new Map<string, string[] | null>();
  const present: Finding[] = [];
  for (const finding of findings) {
    const { status, quoteLine } = await checkQuote(repoDir, finding, files);
    if (status === 'open') present.push({ ...finding, status, ...(quoteLine === undefined ? {} : { quoteLine }) });
  }
  return present;
}

/** A review written by an older reviewer, due to be redone in full. */
export const isReviewVersionStale = (review: ArchitectureReviewData | null): boolean =>
  review !== null && (review.blueprintVersion ?? 0) < BLUEPRINT_VERSION;

/** Everything a merge could touch that the review or the next one cares about, deleted files included. */
export function reviewedPaths(
  review: ArchitectureReviewData, files: readonly { readonly path: string }[], candidates: readonly ArchitectureCandidate[],
): Set<string> {
  return new Set([
    ...files.map((file) => file.path),
    ...candidates.flatMap((candidate) => [candidate.path, ...candidate.linkedFiles]),
    ...(review.semanticFindings ?? []).flatMap(findingFiles),
    ...(review.patterns ?? []).flatMap(patternFiles),
  ]);
}

/** A first review is never started here; after it, at most one a day (`retryAt` lets a failed one run again sooner), and
 *  only when there is something new to judge. */
export function shouldAutoRefreshDaily(input: {
  readonly enabled: boolean; readonly autoRefresh: boolean; readonly lastAutoRefreshAt: number | null; readonly nowMs: number;
  readonly retryAt: number | null;
  readonly review: ArchitectureReviewData | null; readonly changedPaths: readonly string[];
  readonly trackedPaths: ReadonlySet<string>; readonly mapChanged: boolean;
}): boolean {
  const { review, lastAutoRefreshAt, retryAt } = input;
  if (!input.enabled || !input.autoRefresh || !review?.reviewCommitId) return false;
  const cooling = lastAutoRefreshAt !== null && input.nowMs - lastAutoRefreshAt < AUTO_REFRESH_INTERVAL_MS;
  if (cooling && (retryAt === null || input.nowMs < retryAt)) return false;
  return isReviewVersionStale(review) || input.mapChanged || input.changedPaths.some((path) => input.trackedPaths.has(path));
}

/** Whether changed files reach an issue not kept as-is, or an approach that is not solid. */
function touchesFlagged(review: ArchitectureReviewData, changedPaths: readonly string[], suppressedKeys: ReadonlySet<string>): boolean {
  const changed = new Set(changedPaths);
  const touches = (paths: readonly string[]): boolean => paths.some((path) => changed.has(path));
  return (review.semanticFindings ?? []).some((finding) => !suppressedKeys.has(finding.key) && touches(findingFiles(finding)))
    || (review.patterns ?? []).some((pattern) => pattern.status !== 'good' && touches(patternFiles(pattern)));
}

/** A current review backed by an audit, so a scoped update keeps everything it was not asked about. */
const isAudited = (review: ArchitectureReviewData | null): review is ArchitectureReviewData =>
  Boolean(review?.reviewCommitId && review.includesAudit) && !isReviewVersionStale(review);

const within = (since: number | null, nowMs: number, spanMs: number): boolean => since !== null && nowMs - since < spanMs;

/** Between daily audits, a merge that touches something flagged earns one scoped Fast re-check, so a cleanup shows as
 *  done. Never when the map or reviewer changed, which needs more than that. */
export function shouldAutoRecheckFast(input: {
  readonly enabled: boolean; readonly autoRefresh: boolean; readonly lastAutoRefreshAt: number | null; readonly nowMs: number;
  readonly lastFastRecheckAt: number | null;
  readonly review: ArchitectureReviewData | null; readonly changedPaths: readonly string[];
  readonly suppressedKeys: ReadonlySet<string>; readonly mapChanged: boolean;
}): boolean {
  const { review, nowMs } = input;
  if (!input.enabled || !input.autoRefresh || input.mapChanged || !isAudited(review)) return false;
  return within(input.lastAutoRefreshAt, nowMs, AUTO_REFRESH_INTERVAL_MS)
    && !within(input.lastFastRecheckAt, nowMs, FAST_RECHECK_COOLDOWN_MS)
    && touchesFlagged(review, input.changedPaths, input.suppressedKeys);
}

/** Splits a review and its candidates into what a Fast update after an audit asks about again and what it keeps untouched.
 *  Anything beyond what one pass can answer for is kept too: a finding is dropped only when the AI was asked about it.
 *  Accepted findings are only named to the AI; the caller carries them over. */
export function scopeReview(
  review: ArchitectureReviewData, candidates: readonly ArchitectureCandidate[], changedPaths: readonly string[],
  suppressions: Suppressions = new Map(),
) {
  const limits = qualityLimits(true);
  const changed = new Set(changedPaths);
  const touches = (paths: readonly string[]): boolean => paths.some((path) => changed.has(path));
  const { active: findings, accepted } = splitAccepted(review.semanticFindings ?? [], suppressions);
  const patterns = review.patterns ?? [];
  const asked = findings.filter((finding) => finding.status === 'may_be_fixed' || touches(findingFiles(finding))).slice(0, limits.findings);
  const askedPatterns = patterns.filter((pattern) => touches(patternFiles(pattern))).slice(0, limits.approaches);
  return {
    promptReview: { ...review, semanticFindings: [...asked, ...accepted], patterns: askedPatterns },
    candidates: candidates.filter((candidate) => touches([candidate.path, ...candidate.linkedFiles])),
    keptFindings: findings.filter((finding) => !asked.includes(finding)),
    keptPatterns: patterns.filter((pattern) => !askedPatterns.includes(pattern)),
  };
}

export interface KeptResults { readonly keptFindings: readonly Finding[]; readonly keptPatterns: readonly ArchitecturePattern[] }

/** New results give way to kept ones at the ceiling, but always get at least one pass's worth of room. */
const roomFor = (kept: readonly unknown[], ceiling: number, onePass: number): number => Math.max(onePass, ceiling - kept.length);

/** New verdicts win; a finding or approach that was asked about and not repeated is dropped. */
export function mergeScopedQuality(
  kept: KeptResults,
  quality: { readonly semanticFindings: readonly Finding[]; readonly patterns: readonly ArchitecturePattern[] },
): { semanticFindings: Finding[]; patterns: ArchitecturePattern[] } {
  const findings = quality.semanticFindings.slice(0, roomFor(kept.keptFindings, MAX_DEEP_FINDINGS, MAX_FINDINGS));
  const patterns = quality.patterns.slice(0, roomFor(kept.keptPatterns, MAX_DEEP_APPROACHES, MAX_APPROACHES));
  const keys = new Set(findings.map((finding) => finding.key));
  const ids = new Set(patterns.map((pattern) => pattern.id));
  const trouble = (finding: Finding): number => Number(finding.severity === 'trouble');
  return {
    semanticFindings: [...findings, ...kept.keptFindings.filter((finding) => !keys.has(finding.key))]
      .sort((a, b) => trouble(b) - trouble(a)).slice(0, MAX_DEEP_FINDINGS),
    patterns: [...patterns, ...kept.keptPatterns.filter((pattern) => !ids.has(pattern.id))].slice(0, MAX_DEEP_APPROACHES),
  };
}
