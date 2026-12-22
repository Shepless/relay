import { array, boolean, discriminated, literal, nullable, object, oneOf, optional, string } from '../schema';
import { count, name, procedure, milestoneId, sliceId, timestamp, toMilestone, toSlice } from './common';

/** The bounds of one `git.diff` answer: what is cut (`truncated`) never reaches the wire, and no git command runs longer than `gitTimeoutMs`. */
export const DIFF_LIMITS = {
  maxPaths: 2_000,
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
const fileSelection = { path: optional(name), fullFile: optional(boolean()) };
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
});

/** Git's own changes, read for review. */
export const GIT_PROCEDURES = {
  /**
   * What the project working tree changed, what a milestone's integration worktree holds since its base, what a slice changed (its live copy, uncommitted and untracked files included, or what it landed) or a release
   * ships, as parsed hunks within `DIFF_LIMITS`. `path` answers that one file alone, with the larger single-file bounds.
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
      truncatedFiles: boolean(),
      totalAdditions: count,
      totalDeletions: count,
      slices: array(diffSliceTag),
      files: array(diffFile),
      worktrees: optional(array(object({ ...diffSliceTag.shape, branch: nullable(name) }))),
      milestoneWorktrees: optional(array(object({ milestoneId, code: name, title: string(), branch: name }))),
      paths: optional(array(name)),
      truncatedPaths: optional(boolean()),
      commits: optional(array(object({ sha: name, subject: string(), committedAt: timestamp }))),
    }),
  ),
};
