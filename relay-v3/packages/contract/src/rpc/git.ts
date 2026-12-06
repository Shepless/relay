import { array, boolean, discriminated, literal, nullable, object, oneOf, optional, string } from '../schema';
import { count, done, fileChange, limit, name, none, page, procedure, runId, sliceId, timestamp } from './common';

const commit = object({ sha: name, subject: string(), author: string() });

/** Git: the project's branch and worktrees, history, diffs, commits and stashes. */
export const GIT_PROCEDURES = {
  'git.view': procedure(
    none,
    object({
      branch: name,
      ahead: count,
      behind: count,
      dirty: array(fileChange),
      stashes: array(object({ stash: name, message: string() })),
      worktrees: array(object({ path: name, branch: name, sliceId: nullable(sliceId) })),
    }),
  ),
  'git.graph': procedure(
    object({ limit: optional(limit) }),
    object({ commits: array(object({ sha: name, parents: array(name), subject: string(), author: string(), at: timestamp })) }),
  ),
  /** What one commit changed. */
  'git.show': procedure(
    object({ sha: name }),
    object({ sha: name, subject: string(), body: string(), at: timestamp, merge: boolean(), files: array(fileChange) }),
  ),
  /** For each job under way, what adding its work would do to the owner's uncommitted edits (a dry run). */
  'git.preview': procedure(
    none,
    object({
      jobs: array(
        object({
          worktree: name,
          runId: nullable(runId),
          jobFiles: count,
          yours: array(object({ path: name, state: oneOf(['combines', 'overlaps', 'same']) })),
        }),
      ),
    }),
  ),
  /** One job's git: its copy, where it started, its commits and files, and how far the owner's branch moved on. */
  'git.job': procedure(
    object({ runId }),
    object({
      job: nullable(
        object({
          worktree: name,
          branch: name,
          startedFrom: commit,
          yourBranch: nullable(name),
          behind: count,
          commits: array(commit),
          uncommitted: count,
          files: array(fileChange),
        }),
      ),
    }),
  ),
  /** The project's first commit, for a project that has none yet. */
  'git.commit': procedure(object({ message: optional(string()) }), object({ sha: name })),
  'git.changes': procedure(
    discriminated(
      'of',
      object({ of: literal('slice'), sliceId }),
      object({ of: literal('worktree'), path: name }),
      object({ of: literal('stash'), stash: name }),
    ),
    object({ files: array(fileChange), patch: nullable(string()) }),
  ),
  /** Which runs changed a file, newest first (`before` a time): by which agent, on which try, and by how much. */
  'git.fileHistory': procedure(
    object({ path: name, ...page }),
    object({
      rows: array(
        object({
          sliceId: nullable(sliceId),
          runId,
          agent: name,
          try: count,
          added: count,
          removed: count,
          why: nullable(string()),
          at: timestamp,
        }),
      ),
      more: boolean(),
    }),
  ),
  /** Drops a stash by its name, or removes a worktree: one still holding work only with `discard`, the owner's confirmation. */
  'git.remove': procedure(
    discriminated(
      'what',
      object({ what: literal('stash'), stash: name }),
      object({ what: literal('worktree'), path: name, discard: optional(boolean()) }),
    ),
    done,
  ),
} as const;
