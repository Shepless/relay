// The Deep audit's plan and merge: one bounded quality pass per major part, then one reply for the quote verifier.
import type { ArchitectureCandidate } from './candidates';
import { MAX_DEEP_APPROACHES, MAX_FINDINGS, type QualityReviewReply, type ReviewFocus } from './quality-review';
import type { ArchitecturePattern, ArchitectureReviewData } from './review';
import type { StoredSnapshot } from './store';

/** Parts audited on their own; all smaller ones share one last pass, so the number of passes stays bounded. */
const MAX_SOLO_PARTS = 7;

export interface QualityPass {
  readonly focus: ReviewFocus | undefined;
  readonly candidates: readonly ArchitectureCandidate[];
  readonly priorReview: ArchitectureReviewData | null;
  readonly changedPaths: readonly string[];
}

type File = StoredSnapshot['files'][number];
const linesOf = (files: readonly File[]): number => files.reduce((sum, file) => sum + file.lines, 0);

function focuses(stored: StoredSnapshot): ReviewFocus[] {
  const groups = stored.parts
    .map((part) => ({ label: `${part.name} (${part.path})`, files: stored.files.filter((file) => file.partId === part.id) }))
    .filter((group) => group.files.length > 0)
    .sort((a, b) => linesOf(b.files) - linesOf(a.files));
  const rest = groups.slice(MAX_SOLO_PARTS);
  const shown = rest.length > 0
    ? [...groups.slice(0, MAX_SOLO_PARTS), { label: 'the remaining smaller parts', files: rest.flatMap((group) => group.files) }]
    : groups;
  return shown.map(({ label, files }) => ({ label, files: [...files].sort((a, b) => b.lines - a.lines).map((file) => file.path) }));
}

/** Each pass sees only its own part's candidates, earlier results and changes. A project with no parts gets one pass. */
export function planDeepPasses(
  stored: StoredSnapshot, candidates: readonly ArchitectureCandidate[], review: ArchitectureReviewData | null,
  changedPaths: readonly string[],
): QualityPass[] {
  const planned = focuses(stored);
  if (planned.length === 0) return [{ focus: undefined, candidates, priorReview: review, changedPaths }];
  return planned.map((focus) => {
    const own = new Set(focus.files);
    return {
      focus,
      candidates: candidates.filter((candidate) => own.has(candidate.path)),
      changedPaths: changedPaths.filter((path) => own.has(path)),
      priorReview: review && {
        ...review,
        semanticFindings: (review.semanticFindings ?? []).filter((finding) => own.has(finding.path)),
        patterns: (review.patterns ?? []).filter((pattern) => [...pattern.files, ...pattern.driftingFiles].some((path) => own.has(path))),
      },
    };
  });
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
