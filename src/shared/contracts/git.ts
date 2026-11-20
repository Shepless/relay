import { z } from 'zod';

/** Where Relay did something with git: the user's own checkout, or a job's own copy of the project. */
export const gitPlaceSchema = z.enum(['checkout', 'copy']);

/** One thing Relay did with git, as the user sees it in Library › Git. */
export const gitActionSchema = z.object({
  id: z.number(),
  at: z.number(),
  place: gitPlaceSchema,
  /** What kind of action (copy_made, committed, synced, added, refused, set_aside, put_back, not_put_back, carried, dropped, copy_removed, reports, link_left_out). */
  kind: z.string(),
  outcome: z.enum(['done', 'failed', 'note']),
  /** What happened, in a line. */
  text: z.string(),
  /** More: what git said, or the files. */
  detail: z.string().nullable(),
  /** The commit, branch or stash it is about. */
  ref: z.string().nullable(),
  runId: z.string().nullable(),
  worktreeId: z.string().nullable(),
});
export type GitAction = z.infer<typeof gitActionSchema>;

/** Something Relay left behind that the user may want gone: a stash of their changes, or a finished job's copy. */
export const gitLeftoverSchema = z.object({
  kind: z.enum(['stash', 'copy']),
  /** The stash's commit, or the copy's worktree id. */
  id: z.string(),
  at: z.number(),
  title: z.string(),
  text: z.string(),
  files: z.array(z.string()),
  /** For a stash: its files that differ from the user's files now. */
  differs: z.array(z.string()),
});
export type GitLeftover = z.infer<typeof gitLeftoverSchema>;

/** Library › Git: where the project is, what was left behind, and what Relay did. */
export const gitActivitySchema = z.object({
  repoRoot: z.string().nullable(),
  branch: z.string().nullable(),
  leftovers: z.array(gitLeftoverSchema),
  actions: z.array(gitActionSchema),
});
export type GitActivityView = z.infer<typeof gitActivitySchema>;

/** What adding a job's work would do to the user's uncommitted edits (a dry run): each file both changed. */
export const gitPreviewSchema = z.object({
  worktreeId: z.string(),
  runId: z.string().nullable(),
  /** How many files the job changed. */
  jobFiles: z.number(),
  yours: z.array(z.object({ path: z.string(), state: z.enum(['combines', 'overlaps', 'same']) })),
});
export type GitPreview = z.infer<typeof gitPreviewSchema>;
