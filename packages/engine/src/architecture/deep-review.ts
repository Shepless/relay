// The Deep audit's plan and merge: one bounded quality pass per major part, one across the seams between them, then one
// reply for the quote verifier.
import type { ArchitectureCandidate } from './candidates';
import { isReviewVersionStale, type KeptResults } from './freshness';
import { MAX_APPROACHES, MAX_DEEP_APPROACHES, MAX_FINDINGS, type QualityReviewReply, type ReviewFocus } from './quality-review';
import { findingFiles, patternFiles, type ArchitecturePattern, type ArchitectureReviewData, type ArchitectureSemanticFinding } from './review';
import type { StoredSnapshot } from './store';

/** Parts audited on their own; all smaller ones share one last pass, so the number of passes stays bounded. */
const MAX_SOLO_PARTS = 7;
/** With fewer parts, the part passes already see across what few seams there are. */
const MIN_SEAM_PARTS = 3;
const SEAMS_LABEL = 'Cross-part seams & shared contracts';
const MAX_SEAM_LINKS = 30;
const MAX_SEAM_GROUPS = 8;
const MAX_SEAM_GROUP_FILES = 6;
const MAX_SUMMARY_FINDINGS = 40;
const MAX_SUMMARY_APPROACHES = 30;

export interface QualityPass {
  readonly focus: ReviewFocus | undefined;
  readonly candidates: readonly ArchitectureCandidate[];
  readonly priorReview: ArchitectureReviewData | null;
  readonly changedPaths: readonly string[];
  /** The synthesis pass, which runs only once every part pass has answered. */
  readonly seams?: boolean;
}

type File = StoredSnapshot['files'][number];
const linesOf = (files: readonly File[]): number => files.reduce((sum, file) => sum + file.lines, 0);

/** Files a pass should open first: changed since the last review, nominated by the scan, or already flagged. */
const priorityPaths = (
  candidates: readonly ArchitectureCandidate[], review: ArchitectureReviewData | null, changedPaths: readonly string[],
): Set<string> => new Set([
  ...changedPaths,
  ...candidates.flatMap((candidate) => [candidate.path, ...candidate.linkedFiles]),
  ...(review?.semanticFindings ?? []).flatMap(findingFiles),
  ...(review?.patterns ?? []).filter((pattern) => pattern.status !== 'good').flatMap(patternFiles),
]);

/** Priority files, then unread and longest-unread ones, so successive audits work through the whole part. */
function readingOrder(
  files: readonly File[], priority: ReadonlySet<string>, auditedFiles: Readonly<Record<string, number>> = {},
): string[] {
  const rank = ({ path }: File): number => (priority.has(path) ? -1 : auditedFiles[path] ?? 0);
  return [...files].sort((a, b) => rank(a) - rank(b) || b.lines - a.lines).map((file) => file.path);
}

function focuses(stored: StoredSnapshot, priority: ReadonlySet<string>, review: ArchitectureReviewData | null): ReviewFocus[] {
  const groups = stored.parts
    .map((part) => ({ label: `${part.name} (${part.path})`, files: stored.files.filter((file) => file.partId === part.id) }))
    .filter((group) => group.files.length > 0)
    .sort((a, b) => linesOf(b.files) - linesOf(a.files));
  const rest = groups.slice(MAX_SOLO_PARTS);
  const shown = rest.length > 0
    ? [...groups.slice(0, MAX_SOLO_PARTS), { label: 'the remaining smaller parts', files: rest.flatMap((group) => group.files) }]
    : groups;
  return shown.map(({ label, files }) => ({ label, files: readingOrder(files, priority, review?.auditedFiles) }));
}

const drawsOn = (pattern: ArchitecturePattern, files: ReadonlySet<string>): boolean =>
  [...pattern.files, ...pattern.driftingFiles].some((path) => files.has(path));

/** The earlier results in `files` that one pass is asked about, no more than it can answer for. */
const askedOf = (review: ArchitectureReviewData, files: ReadonlySet<string>): ArchitectureReviewData => ({
  ...review,
  semanticFindings: (review.semanticFindings ?? []).filter((finding) => files.has(finding.path)).slice(0, MAX_FINDINGS),
  patterns: (review.patterns ?? []).filter((pattern) => drawsOn(pattern, files)).slice(0, MAX_APPROACHES),
});

/** Each pass sees only its own part's candidates, earlier results and changes. A project with no parts gets one pass. */
export function planDeepPasses(
  stored: StoredSnapshot, candidates: readonly ArchitectureCandidate[], review: ArchitectureReviewData | null,
  changedPaths: readonly string[],
): QualityPass[] {
  const planned = focuses(stored, priorityPaths(candidates, review, changedPaths), review);
  if (planned.length === 0) {
    const all = new Set(stored.files.map((file) => file.path));
    return [{ focus: undefined, candidates, priorReview: review && askedOf(review, all), changedPaths }];
  }
  const passes: QualityPass[] = planned.map((focus) => {
    const own = new Set(focus.files);
    return {
      focus,
      candidates: candidates.filter((candidate) => own.has(candidate.path)),
      changedPaths: changedPaths.filter((path) => own.has(path)),
      priorReview: review && askedOf(review, own),
    };
  });
  return stored.parts.length >= MIN_SEAM_PARTS ? [...passes, seamsPass(stored, candidates, review, changedPaths)] : passes;
}

/** Asked about what already spans parts, and told how the parts connect. */
function seamsPass(
  stored: StoredSnapshot, candidates: readonly ArchitectureCandidate[], review: ArchitectureReviewData | null,
  changedPaths: readonly string[],
): QualityPass {
  const partOf = new Map(stored.files.map((file) => [file.path, file.partId]));
  const nameOf = new Map(stored.parts.map((part) => [part.id, `${part.name} (${part.path})`]));
  const crosses = (paths: readonly string[]): boolean => new Set(paths.flatMap((path) => partOf.get(path) ?? [])).size > 1;
  const crossing = candidates.filter((candidate) => crosses([candidate.path, ...candidate.linkedFiles]));
  const groups = (stored.coChangeGroups ?? []).filter((group) => crosses(group.files)).slice(0, MAX_SEAM_GROUPS);
  const findings = (review?.semanticFindings ?? []).filter((finding) => crosses(findingFiles(finding)));
  const patterns = (review?.patterns ?? []).filter((pattern) => crosses(patternFiles(pattern)));
  const links = [...(stored.links ?? [])].sort((a, b) => b.count - a.count).slice(0, MAX_SEAM_LINKS);
  const files = [...new Set([
    ...crossing.flatMap((candidate) => [candidate.path, ...candidate.linkedFiles]),
    ...groups.flatMap((group) => group.files.slice(0, MAX_SEAM_GROUP_FILES)),
    ...findings.flatMap(findingFiles),
  ])].filter((path) => partOf.has(path));
  const brief = [
    'This is the last pass of a deep audit: each part has been audited on its own. Judge only what crosses parts: one job or rule built in two parts, contracts or types that have drifted apart, competing approaches to one job, and a part bypassing another.',
    'Read files on both sides of a boundary in parallel batches, 20–30 in all.',
    `Parts: ${[...nameOf.values()].join('; ')}`,
    ...(links.length > 0 ? ['Imports between parts:', ...links.map((link) => `- ${nameOf.get(link.from)} -> ${nameOf.get(link.to)}: ${link.count}`)] : []),
    ...(groups.length > 0 ? ['Files in different parts that change together:', ...groups.map((group) => `- ${group.files.slice(0, MAX_SEAM_GROUP_FILES).join(', ')}`)] : []),
  ];
  return {
    seams: true, focus: { label: SEAMS_LABEL, files, brief }, candidates: crossing, changedPaths,
    priorReview: review && {
      ...review, semanticFindings: findings.slice(0, MAX_FINDINGS), patterns: patterns.slice(0, MAX_APPROACHES),
    },
  };
}

type Results = { readonly findings: readonly Pick<ArchitectureSemanticFinding, 'kind' | 'path' | 'why'>[]; readonly approaches: readonly ArchitecturePattern[] };

/** Tells the seams pass what the part passes reported, this run or one it resumes, so it can connect them. */
export function withPartResults(pass: QualityPass, results: readonly Results[]): QualityPass {
  if (!pass.focus?.brief) return pass;
  const findings = [...new Set(results.flatMap((result) => result.findings.map((f) => `- ${f.kind} ${f.path}: ${f.why}`)))];
  const approaches = [...new Set(results.flatMap((result) => result.approaches.map((a) => `- ${a.title} (${a.status}): ${a.files.slice(0, 3).join(', ')}`)))];
  const brief = [
    ...pass.focus.brief,
    ...(approaches.length > 0 ? ['Approaches the part passes found:', ...approaches.slice(0, MAX_SUMMARY_APPROACHES)] : []),
    ...(findings.length > 0 ? ['Problems the part passes reported (do not repeat one unless it reaches into another part):', ...findings.slice(0, MAX_SUMMARY_FINDINGS)] : []),
  ];
  return { ...pass, focus: { ...pass.focus, brief } };
}

/** The passes of a partly failed audit still to run. All of them when nothing was saved for this commit by this reviewer. */
export function resumablePasses(passes: readonly QualityPass[], review: ArchitectureReviewData | null, commitSha: string | null) {
  const saved = review?.qualityPending && !isReviewVersionStale(review) ? review.completedPasses : undefined;
  const answered = new Set(saved && saved.commitSha === commitSha ? saved.labels : []);
  const isDone = ({ focus }: QualityPass): boolean => focus !== undefined && answered.has(focus.label);
  const pending = passes.filter((pass) => !isDone(pass));
  return pending.length === 0 ? { pending: passes, done: [] } : { pending, done: passes.filter(isDone) };
}

/** Earlier results no finished pass was asked about, or that a failed pass still owes a verdict on. Those whose files are
 *  gone from the project are left out. */
export function unjudgedResults(
  stored: StoredSnapshot, review: ArchitectureReviewData | null, passes: readonly QualityPass[], failed: readonly QualityPass[],
): KeptResults {
  const askedIn = (some: readonly QualityPass[]): Set<unknown> =>
    new Set(some.flatMap(({ priorReview }) => [...(priorReview?.semanticFindings ?? []), ...(priorReview?.patterns ?? [])]));
  const asked = askedIn(passes);
  const owed = askedIn(failed);
  const unjudged = (item: unknown): boolean => !asked.has(item) || owed.has(item);
  const scanned = new Set(stored.files.map((file) => file.path));
  return {
    keptFindings: (review?.semanticFindings ?? []).filter((finding) => scanned.has(finding.path) && unjudged(finding)),
    keptPatterns: (review?.patterns ?? []).filter((pattern) => drawsOn(pattern, scanned) && unjudged(pattern)),
  };
}

/** Takes the first of each list, then the second of each, so a ceiling never cuts off whole parts. */
const interleave = <T>(lists: readonly (readonly T[])[]): T[] =>
  Array.from({ length: Math.max(0, ...lists.map((list) => list.length)) }, (_, at) => lists.flatMap((list) => list.slice(at, at + 1))).flat();

const union = (a: readonly string[], b: readonly string[]): string[] => [...new Set([...a, ...b])];

/** The same approach seen in two parts is one: its files add up, and the less favourable verdict wins. */
function joinPatterns(first: ArchitecturePattern, next: ArchitecturePattern): ArchitecturePattern {
  const worse = first.status === 'good' || next.status === 'rethink' ? next : first;
  const driftingFiles = union(first.driftingFiles, next.driftingFiles);
  return {
    ...first, status: worse.status, ...(worse.driftNote ? { driftNote: worse.driftNote } : {}),
    files: union(first.files, next.files), driftingFiles, driftCount: driftingFiles.length,
  };
}

/** Approaches saved from a finished pass are that pass's answer, so a resumed audit joins them with the new ones as a full
 *  run would, and keeps those not repeated. Joined ones come first, so the ceiling never cuts off a saved answer. */
export function joinSavedApproaches<Q extends { readonly patterns: readonly ArchitecturePattern[] }>(
  review: ArchitectureReviewData | null, done: readonly QualityPass[], kept: KeptResults, quality: Q,
): { kept: KeptResults; quality: Q } {
  const doneFiles = new Set(done.flatMap(({ focus }) => focus?.files ?? []));
  const saved = (review?.patterns ?? []).filter((pattern) => drawsOn(pattern, doneFiles));
  const savedIds = new Set(saved.map((pattern) => pattern.id));
  const found = new Map(quality.patterns.map((pattern) => [pattern.id, pattern]));
  const joined = saved.flatMap((pattern) => {
    const next = found.get(pattern.id);
    return next ? [joinPatterns(pattern, next)] : [];
  });
  return {
    kept: {
      ...kept,
      keptPatterns: [...saved.filter(({ id }) => !found.has(id)), ...kept.keptPatterns.filter(({ id }) => !savedIds.has(id))],
    },
    quality: { ...quality, patterns: [...joined, ...quality.patterns.filter(({ id }) => !savedIds.has(id))] },
  };
}

/** One reply from all the passes. Duplicate findings are left to the verifier, which merges overlapping quotes. */
export function mergeDeepReplies(replies: readonly QualityReviewReply[]): QualityReviewReply {
  const approaches = new Map<string, ArchitecturePattern>();
  for (const approach of interleave(replies.map((reply) => reply.approaches))) {
    const known = approaches.get(approach.id);
    approaches.set(approach.id, known ? joinPatterns(known, approach) : approach);
  }
  return {
    findings: interleave(replies.map((reply) => reply.findings.slice(0, MAX_FINDINGS))),
    approaches: [...approaches.values()].slice(0, MAX_DEEP_APPROACHES),
  };
}
