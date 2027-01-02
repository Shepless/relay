import { array, boolean, discriminated, literal, nullable, object, oneOf, optional, string } from '../schema';
import { count, name, procedure, milestoneId, sliceId, timestamp, toMilestone, toSlice } from './common';

/**
 * The bounds of one `git.diff` answer. Every changed file is always listed; only the first `maxFiles` carry hunks, within the
 * per-file and total bounds. A file asked for by path is answered in pages of `maxSingleFileLines` or `maxSingleFileBytes`
 * (always at least one line). No git command runs longer than `gitTimeoutMs`.
 */
export const DIFF_LIMITS = {
  maxCommits: 15,
  maxFiles: 200,
  maxFileBytes: 131_072,
  maxSingleFileBytes: 524_288,
  maxFileLines: 1_500,
  maxSingleFileLines: 4_000,
  maxTotalBytes: 1_048_576,
  gitTimeoutMs: 15_000,
} as const;

/** A slice that touched a file: its code ("M85/02", or "02" within one milestone) and title. */
const diffSliceTag = object({ sliceId, code: name, title: string() });
const fileSelection = { path: optional(name), fullFile: optional(boolean()), startLine: optional(count) };
const diffLine = object({ kind: oneOf(['context', 'add', 'del']), oldLine: nullable(count), newLine: nullable(count), text: string() });
const diffHunk = object({ header: string(), oldStart: count, oldLines: count, newStart: count, newLines: count, lines: array(diffLine) });
const diffFile = object({
  path: name,
  oldPath: nullable(name),
  status: oneOf(['added', 'modified', 'deleted', 'renamed']),
  binary: boolean(),
  additions: count,
  deletions: count,
  truncated: boolean(),
  truncatedReason: nullable(oneOf(['file_too_large', 'diff_budget_exceeded'])),
  slices: array(diffSliceTag),
  hunks: array(diffHunk),
  nextLine: optional(count),
});

/** Git's own changes, read for review. */
export const GIT_PROCEDURES = {
  /**
   * What the project working tree changed, what a milestone's integration worktree holds since its base, what a slice changed (its live copy, uncommitted and untracked files included, or what it landed) or a release
   * ships, as parsed hunks within `DIFF_LIMITS`. `path` answers that one file alone, one page of its diff lines from `startLine`
   * (counted from 1 across its hunks); `nextLine` names where the next page starts, and is absent on the last one.
   * With a path, fullFile includes unchanged context. A context-only file uses modified with zero additions and deletions.
   */
  'git.diff': procedure(
    discriminated('target',
      object({ ...toSlice.shape, ...fileSelection }),
      object({ target: literal('release'), releaseId: name, ...fileSelection }),
      object({ target: literal('working'), ...fileSelection, includeTree: optional(boolean()) }),
      object({ ...toMilestone.shape, ...fileSelection, includeTree: optional(boolean()) }),
    ),
    object({
      source: oneOf(['worktree', 'merged', 'release', 'none']),
      baseCommit: nullable(string()),
      headCommit: nullable(string()),
      worktree: nullable(object({ path: name, branch: nullable(name) })),
      totalFiles: count,
      totalAdditions: count,
      totalDeletions: count,
      slices: array(diffSliceTag),
      files: array(diffFile),
      worktrees: optional(array(object({ ...diffSliceTag.shape, branch: nullable(name) }))),
      milestoneWorktrees: optional(array(object({ milestoneId, code: name, title: string(), branch: name }))),
      paths: optional(array(name)),
      /** Set on a `source` view snapshot whose read failed: the empty lists then mean unknown, not unchanged. */
      readError: optional(string()),
      commits: optional(array(object({ sha: name, subject: string(), committedAt: timestamp }))),
    }),
  ),
};
