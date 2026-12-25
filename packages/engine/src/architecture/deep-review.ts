// The Deep audit's plan and merge: one bounded quality pass per major part, one across the seams between them, one on
// structure alone, then one reply for the quote verifier.
import { findingAreaOf } from '@relay-v3/contract';
import { isAcpAuthError, isAcpRateLimitError } from '../acp/session';
import { LeaseError } from '../pipeline/containment';
import { MIN_SEAM_PARTS, type PassKind } from './audit-plan';
import type { ArchitectureCandidate } from './candidates';
import { isReviewVersionStale, type KeptResults } from './freshness';
import { isTestPath } from './polyglot';
import {
  MAX_APPROACHES, MAX_DEEP_APPROACHES, MAX_FINDINGS, QUALITY_BUDGETS, splitAccepted, STRUCTURAL_CANDIDATES,
  type QualityReviewReply, type ReviewFocus, type Suppressions,
} from './quality-review';
import { findingFiles, patternFiles, type ArchitecturePattern, type ArchitectureReviewData, type ArchitectureSemanticFinding } from './review';
import type { StoredSnapshot } from './store';

/** Parts audited on their own; all smaller ones share one last pass, so the number of passes stays bounded. */
const MAX_SOLO_PARTS = 7;
const SEAMS_LABEL = 'Cross-part seams & shared contracts';
const MAX_SEAM_LINKS = 30;
const MAX_SEAM_PARTS = 40;
const MAX_SEAM_GROUPS = 8;
const MAX_SEAM_GROUP_FILES = 6;
const MAX_SUMMARY_FINDINGS = 40;
const MAX_SUMMARY_APPROACHES = 30;
const STRUCTURE_LABEL = 'Structure & design';
/** As many files as a focused prompt lists: the nominated ones, filled up with the largest. */
const MAX_STRUCTURE_FILES = 40;

export interface QualityPass {
  readonly focus: ReviewFocus | undefined;
  readonly candidates: readonly ArchitectureCandidate[];
  readonly priorReview: ArchitectureReviewData | null;
  readonly changedPaths: readonly string[];
  /** The cross-part synthesis pass, told what the part passes found. */
  readonly seams?: boolean;
}

type File = StoredSnapshot['files'][number];
const linesOf = (files: readonly File[]): number => files.reduce((sum, file) => sum + file.lines, 0);

/** Takes the first of each list, then the second of each, so a ceiling never cuts off whole parts. */
export const interleave = <T>(lists: readonly (readonly T[])[]): T[] =>
  Array.from({ length: Math.max(0, ...lists.map((list) => list.length)) }, (_, at) => lists.flatMap((list) => list.slice(at, at + 1))).flat();

/** Files a pass should open first: changed since the last review, nominated by the scan, or flagged and not kept as-is. */
const priorityPaths = (
  candidates: readonly ArchitectureCandidate[], review: ArchitectureReviewData | null, changedPaths: readonly string[],
  suppressions: Suppressions,
): Set<string> => new Set([
  ...changedPaths,
  ...candidates.flatMap((candidate) => [candidate.path, ...candidate.linkedFiles]),
  ...splitAccepted(review?.semanticFindings ?? [], suppressions).active.flatMap(findingFiles),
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

/** No more findings than a pass can answer for, followed by the accepted ones it is only told about. */
function promptFindings(
  findings: readonly ArchitectureSemanticFinding[], suppressions: Suppressions, slots = MAX_FINDINGS,
): ArchitectureSemanticFinding[] {
  const { active, accepted } = splitAccepted(findings, suppressions);
  return [...active.slice(0, slots), ...accepted];
}

/** The earlier results in `files` that one pass is shown. */
const askedOf = (review: ArchitectureReviewData, files: ReadonlySet<string>, suppressions: Suppressions): ArchitectureReviewData => ({
  ...review,
  semanticFindings: promptFindings((review.semanticFindings ?? []).filter((finding) => files.has(finding.path)), suppressions),
  patterns: (review.patterns ?? []).filter((pattern) => drawsOn(pattern, files)).slice(0, MAX_APPROACHES),
});

/** Each part pass sees only its own candidates, earlier results and changes; a project with no parts gets one. Every
 *  audit ends on the Structure pass. */
export function planDeepPasses(
  stored: StoredSnapshot, candidates: readonly ArchitectureCandidate[], review: ArchitectureReviewData | null,
  changedPaths: readonly string[], suppressions: Suppressions = new Map(),
): QualityPass[] {
  const planned = focuses(stored, priorityPaths(candidates, review, changedPaths, suppressions), review);
  const structure = structurePass(stored, candidates, review, changedPaths, suppressions);
  if (planned.length === 0) {
    const all = new Set(stored.files.map((file) => file.path));
    return [{ focus: undefined, candidates, priorReview: review && askedOf(review, all, suppressions), changedPaths }, structure];
  }
  const passes: QualityPass[] = planned.map((focus) => {
    const own = new Set(focus.files);
    return {
      focus,
      candidates: candidates.filter((candidate) => own.has(candidate.path)),
      changedPaths: changedPaths.filter((path) => own.has(path)),
      priorReview: review && askedOf(review, own, suppressions),
    };
  });
  const seams = stored.parts.length >= MIN_SEAM_PARTS ? [seamsPass(stored, candidates, review, changedPaths, suppressions)] : [];
  return [...passes, ...seams, structure];
}

/** The parts the listed links name, then the largest; a big monorepo's others are only counted. */
function partsLine(stored: StoredSnapshot, links: StoredSnapshot['links'], nameOf: ReadonlyMap<string, string>): string {
  const lines = new Map<string, number>();
  for (const file of stored.files) lines.set(file.partId, (lines.get(file.partId) ?? 0) + file.lines);
  const bySize = [...nameOf.keys()].sort((a, b) => (lines.get(b) ?? 0) - (lines.get(a) ?? 0));
  const linked = new Set(links.flatMap((link) => [link.from, link.to]));
  const shown = [...bySize.filter((id) => linked.has(id)), ...bySize.filter((id) => !linked.has(id))].slice(0, MAX_SEAM_PARTS);
  const more = nameOf.size - shown.length;
  return `Parts: ${shown.map((id) => nameOf.get(id)).join('; ')}${more > 0 ? `; and ${more} more` : ''}`;
}

const namesOfParts = ({ parts }: StoredSnapshot): ReadonlyMap<string, string> =>
  new Map(parts.map((part) => [part.id, `${part.name} (${part.path})`]));

/** How the parts connect: the parts themselves and the busiest imports between them. */
function connectionLines(stored: StoredSnapshot): string[] {
  const nameOf = namesOfParts(stored);
  const links = [...(stored.links ?? [])].sort((a, b) => b.count - a.count).slice(0, MAX_SEAM_LINKS);
  return [
    partsLine(stored, links, nameOf),
    ...(links.length > 0 ? ['Imports between parts:', ...links.map((link) => `- ${nameOf.get(link.from)} -> ${nameOf.get(link.to)}: ${link.count}`)] : []),
  ];
}

/** Judges the design of the whole codebase from the scan's structural clues and its largest files, with no room for bugs. */
function structurePass(
  stored: StoredSnapshot, candidates: readonly ArchitectureCandidate[], review: ArchitectureReviewData | null,
  changedPaths: readonly string[], suppressions: Suppressions,
): QualityPass {
  const clues = candidates.filter((candidate) => STRUCTURAL_CANDIDATES.has(candidate.kind));
  const scanned = new Set(stored.files.map((file) => file.path));
  const largest = stored.files.filter((file) => !isTestPath(file.path)).sort((a, b) => b.lines - a.lines).map((file) => file.path);
  const files = [...new Set([...clues.flatMap((candidate) => [candidate.path, ...candidate.linkedFiles]), ...largest])]
    .filter((path) => scanned.has(path)).slice(0, MAX_STRUCTURE_FILES);
  const earlier = (review?.semanticFindings ?? []).filter((finding) => findingAreaOf(finding) === 'structure');
  const brief = [
    'This is the Structure & design pass of a deep audit, covering the whole codebase. Bugs are audited elsewhere: judge only how the code is organised and what that makes costly to change.',
    'Read files in parallel batches, 20–30 in all: the possible design problems and largest files first, then whatever uses them.',
    ...connectionLines(stored),
  ];
  return {
    focus: { mode: 'structure_only', label: STRUCTURE_LABEL, files, brief }, candidates: clues, changedPaths,
    priorReview: review && {
      ...review, semanticFindings: promptFindings(earlier, suppressions, QUALITY_BUDGETS.structure.structure), patterns: [],
    },
  };
}

/** Asked about what already spans parts, and told how the parts connect. */
function seamsPass(
  stored: StoredSnapshot, candidates: readonly ArchitectureCandidate[], review: ArchitectureReviewData | null,
  changedPaths: readonly string[], suppressions: Suppressions,
): QualityPass {
  const partOf = new Map(stored.files.map((file) => [file.path, file.partId]));
  const crosses = (paths: readonly string[]): boolean => new Set(paths.flatMap((path) => partOf.get(path) ?? [])).size > 1;
  const crossing = candidates.filter((candidate) => crosses([candidate.path, ...candidate.linkedFiles]));
  const groups = (stored.coChangeGroups ?? []).filter((group) => crosses(group.files)).slice(0, MAX_SEAM_GROUPS);
  const findings = (review?.semanticFindings ?? []).filter((finding) => crosses(findingFiles(finding)));
  const patterns = (review?.patterns ?? []).filter((pattern) => crosses(patternFiles(pattern)));
  const files = [...new Set([
    ...crossing.flatMap((candidate) => [candidate.path, ...candidate.linkedFiles]),
    ...groups.flatMap((group) => group.files.slice(0, MAX_SEAM_GROUP_FILES)),
    ...splitAccepted(findings, suppressions).active.flatMap(findingFiles),
  ])].filter((path) => partOf.has(path));
  const brief = [
    'This is the cross-part pass of a deep audit: each part has been audited on its own. Judge only what crosses parts: one job or rule built in two parts, contracts or types that have drifted apart, competing approaches to one job, and a part bypassing another.',
    'Read files on both sides of a boundary in parallel batches, 20–30 in all.',
    ...connectionLines(stored),
    ...(groups.length > 0 ? ['Files in different parts that change together:', ...groups.map((group) => `- ${group.files.slice(0, MAX_SEAM_GROUP_FILES).join(', ')}`)] : []),
  ];
  return {
    seams: true, focus: { label: SEAMS_LABEL, files, brief }, candidates: crossing, changedPaths,
    priorReview: review && {
      ...review, semanticFindings: promptFindings(findings, suppressions), patterns: patterns.slice(0, MAX_APPROACHES),
    },
  };
}

type Results = { readonly findings: readonly Pick<ArchitectureSemanticFinding, 'kind' | 'path' | 'why'>[]; readonly approaches: readonly ArchitecturePattern[] };

/** Tells the seams pass what the part passes reported, this run or one it resumes, so it can connect them. */
export function withPartResults(pass: QualityPass, results: readonly Results[]): QualityPass {
  if (!pass.focus?.brief) return pass;
  const findings = [...new Set(interleave(results.map((result) => result.findings.map((f) => `- ${f.kind} ${f.path}: ${f.why}`))))];
  const approaches = [...new Set(interleave(results.map((result) => result.approaches.map((a) => `- ${a.title} (${a.status}): ${a.files.slice(0, 3).join(', ')}`))))];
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

/** The keys of carried-over findings that still need a verdict. In a resumed audit only those owed before can be: the rest
 *  are what its finished passes reported. */
export function owedKeys(
  review: ArchitectureReviewData | null, done: readonly QualityPass[], { keptFindings }: KeptResults,
  reported: readonly ArchitectureSemanticFinding[],
): string[] {
  const before = done.length > 0 ? new Set(review?.completedPasses?.owed) : null;
  const answered = new Set(reported.map(({ key }) => key));
  return keptFindings.map(({ key }) => key).filter((key) => !answered.has(key) && (before?.has(key) ?? true));
}

const union = (a: readonly string[], b: readonly string[]): string[] => [...new Set([...a, ...b])];

/** The same approach seen in two parts is one: its files add up, and the less favourable verdict wins. */
export function joinPatterns(first: ArchitecturePattern, next: ArchitecturePattern): ArchitecturePattern {
  const worse = first.status === 'good' || next.status === 'rethink' ? next : first;
  const driftingFiles = union(first.driftingFiles, next.driftingFiles);
  return {
    ...first, status: worse.status, ...(worse.driftNote ? { driftNote: worse.driftNote } : {}),
    files: union(first.files, next.files), driftingFiles, driftCount: driftingFiles.length,
  };
}

/** What a finished part pass saved is that pass's answer, so a resumed audit keeps it even when the seams pass was asked about
 *  it too and did not repeat it. A finding it only carried over is no answer, so a later pass may still clear it. Approaches found again are joined as in a full run, and come first, so the ceiling never
 *  cuts off a saved answer. */
export function joinSavedResults<Q extends { readonly patterns: readonly ArchitecturePattern[] }>(
  review: ArchitectureReviewData | null, done: readonly QualityPass[], kept: KeptResults, quality: Q,
): { kept: KeptResults; quality: Q } {
  const doneFiles = new Set(done.flatMap(({ focus, seams }) => (seams ? [] : focus?.files ?? [])));
  const owed = new Set(review?.completedPasses?.owed);
  const savedFindings = (review?.semanticFindings ?? []).filter((finding) => doneFiles.has(finding.path) && !owed.has(finding.key));
  const saved = (review?.patterns ?? []).filter((pattern) => drawsOn(pattern, doneFiles));
  const savedIds = new Set(saved.map((pattern) => pattern.id));
  const found = new Map(quality.patterns.map((pattern) => [pattern.id, pattern]));
  const joined = saved.flatMap((pattern) => {
    const next = found.get(pattern.id);
    return next ? [joinPatterns(pattern, next)] : [];
  });
  return {
    kept: {
      keptFindings: [...new Set([...savedFindings, ...kept.keptFindings])],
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
    // Each reply is already cut to its pass's share of verified findings. The Structure pass's come first, so the part
    // passes cannot take the structure slots from it.
    findings: [
      ...replies.filter((reply) => reply.structureOnly).flatMap((reply) => reply.findings),
      ...interleave(replies.filter((reply) => !reply.structureOnly).map((reply) => reply.findings)),
    ],
    approaches: [...approaches.values()].slice(0, MAX_DEEP_APPROACHES),
  };
}

/** The phases of a Deep audit in order, and how many of a phase's passes may run at once. */
const PHASES: readonly { readonly kinds: readonly PassKind[]; readonly width: number }[] = [
  { kinds: ['map'], width: 1 },
  { kinds: ['reader'], width: 3 },
  { kinds: ['seams', 'structure'], width: 2 },
  { kinds: ['synthesis'], width: 1 },
];

/** A failure every other pass would meet too: signed out, out of quota, or no slot to run in. */
const isSystemic = (error: unknown): boolean => error instanceof LeaseError || isAcpAuthError(error) || isAcpRateLimitError(error);

/** Runs `work` over `indices`, at most `width` at a time. A cancel or `stopped` starts no new ones and waits for those
 *  under way. */
async function runBounded(
  indices: readonly number[], width: number, signal: AbortSignal, stopped: () => boolean, work: (index: number) => Promise<void>,
): Promise<void> {
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < indices.length && !signal.aborted && !stopped()) await work(indices[next++]!);
  };
  const settled = await Promise.allSettled(Array.from({ length: Math.max(1, Math.min(width, indices.length)) }, worker));
  signal.throwIfAborted();
  const broken = settled.find((result) => result.status === 'rejected');
  if (broken) throw broken.reason;
}

/** Where a run's answers are kept; the Deep audit journal is one, which restores each answer by its slot key. */
interface AuditSlots<A> {
  /** Defined when the pass at `index` needs no asking. */
  readonly answer: (index: number) => unknown;
  /** Returns once the answer is kept. */
  readonly save: (index: number, answer: A, signal: AbortSignal) => void;
}

interface AuditSchedule<A> {
  /** The kind of each pass, by place in the plan. */
  readonly kinds: readonly PassKind[];
  readonly slots: AuditSlots<A>;
  /** How many reviewers the project lets run at once. */
  readonly limit: number;
  readonly signal: AbortSignal;
  readonly ask: (index: number) => Promise<A>;
}

/**
 * Asks every pass that has no answer yet, phase by phase, each phase only once all before it answered. One pass failing
 * leaves the others of its phase running; a systemic failure, or an answer that cannot be saved, starts no more. Returns
 * the failures by place in the plan.
 */
export async function scheduleAudit<A>({ kinds, slots, limit, signal, ask }: AuditSchedule<A>): Promise<Map<number, unknown>> {
  const failures = new Map<number, unknown>();
  let stopped = false;
  const fail = (index: number, error: unknown): void => {
    signal.throwIfAborted();
    if (kinds.length > 1) console.warn(`relay-engine: architecture audit pass ${index + 1} of ${kinds.length} failed`, error);
    failures.set(index, error);
  };
  const run = async (index: number): Promise<void> => {
    let answer: A;
    try {
      answer = await ask(index);
    } catch (error) {
      stopped ||= isSystemic(error);
      fail(index, error);
      return;
    }
    try {
      slots.save(index, answer, signal);
    } catch (error) {
      stopped = true;
      fail(index, error);
    }
  };
  for (const phase of PHASES) {
    const owed = kinds.flatMap((kind, index) => (phase.kinds.includes(kind) && slots.answer(index) === undefined ? [index] : []));
    await runBounded(owed, Math.min(phase.width, limit), signal, () => stopped, run);
    if (failures.size > 0) break;
  }
  return failures;
}

const kindOf = ({ seams, focus }: QualityPass): PassKind => {
  if (seams) return 'seams';
  return focus?.mode === 'structure_only' ? 'structure' : 'reader';
};

interface AuditPhases<A extends { readonly reply: QualityReviewReply }> {
  readonly passes: readonly QualityPass[];
  /** By place in the plan: saved answers on the way in, joined by each new one as it arrives. */
  readonly answers: Map<number, A>;
  /** Passes an earlier run answered without saving the reply. */
  readonly skip: ReadonlySet<number>;
  /** How many reviewers the project lets run at once. */
  readonly limit: number;
  readonly signal: AbortSignal;
  /** What earlier runs saved, for the seams pass to connect. */
  readonly earlier: readonly Results[];
  readonly ask: (pass: QualityPass, index: number) => Promise<A>;
}

/** {@link scheduleAudit} over quality passes: the part passes, then the connections and design checks. */
export function runAuditPhases<A extends { readonly reply: QualityReviewReply }>(
  { passes, answers, skip, limit, signal, earlier, ask }: AuditPhases<A>,
): Promise<Map<number, unknown>> {
  const kinds = passes.map(kindOf);
  const partReplies = (): QualityReviewReply[] => kinds.flatMap((kind, index) => {
    const answer = kind === 'reader' ? answers.get(index) : undefined;
    return answer ? [answer.reply] : [];
  });
  return scheduleAudit<A>({
    kinds, limit, signal,
    slots: {
      answer: (index) => answers.get(index) ?? (skip.has(index) ? true : undefined),
      save: (index, answer) => { answers.set(index, answer); },
    },
    ask: (index) => {
      const pass = passes[index]!;
      return ask(pass.seams ? withPartResults(pass, [...earlier, ...partReplies()]) : pass, index);
    },
  });
}
