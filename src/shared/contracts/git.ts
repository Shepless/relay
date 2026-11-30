import { z } from 'zod';

/** Where Relay did something with git: the user's own checkout, or a job's own copy of the project. */
export const gitPlaceSchema = z.enum(['checkout', 'copy']);

/** One thing Relay did with git, as the user sees it in Library › Git. */
export const gitActionSchema = z.object({
  id: z.number(),
  at: z.number(),
  place: gitPlaceSchema,
  /** What kind of action (copy_made, committed, synced, added, refused, set_aside, put_back, not_put_back, carried, dropped, copy_removed, link_left_out, own_files (Relay kept its folder committed), relay_folder (changes in a copy's .relay/ moved to the project's own)). */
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
  /** For a copy: the job it was made for, so its work can be added from here. */
  runId: z.string().nullable().optional(),
});
export type GitLeftover = z.infer<typeof gitLeftoverSchema>;

/** Library › Git: where the project is, what was left behind, and what Relay did. */
export const gitActivitySchema = z.object({
  repoRoot: z.string().nullable(),
  branch: z.string().nullable(),
  /** Your project at a glance: files you have changed and not committed, and jobs' own copies on disk. */
  changed: z.number().optional(),
  copies: z.number().optional(),
  leftovers: z.array(gitLeftoverSchema),
  actions: z.array(gitActionSchema),
});
export type GitActivityView = z.infer<typeof gitActivitySchema>;

/** One commit of the project's history, for the picture of its branches: main, each milestone's branch, each slice's. */
export const gitCommitSchema = z.object({
  hash: z.string(),
  /** Its parents: the first is the branch it is on; a second is the branch that was merged in. */
  parents: z.array(z.string()),
  at: z.number(),
  subject: z.string(),
  /** The branches that end here, by name (the one checked out first). */
  refs: z.array(z.string()),
  /** The commit that is checked out in the project's own folder. */
  head: z.boolean().optional(),
});
export type GitCommit = z.infer<typeof gitCommitSchema>;

/** What one commit changed: for a merge, what it brought into the branch it is on. */
export const gitCommitDetailSchema = z.object({
  hash: z.string(),
  subject: z.string(),
  /** The rest of its message, when it has more than one line. */
  body: z.string(),
  at: z.number(),
  merge: z.boolean(),
  files: z.array(z.object({ path: z.string(), added: z.number().nullable(), removed: z.number().nullable() })),
});
export type GitCommitDetail = z.infer<typeof gitCommitDetailSchema>;

/** What adding a job's work would do to the user's uncommitted edits (a dry run): each file both changed. */
export const gitPreviewSchema = z.object({
  worktreeId: z.string(),
  runId: z.string().nullable(),
  /** How many files the job changed. */
  jobFiles: z.number(),
  yours: z.array(z.object({ path: z.string(), state: z.enum(['combines', 'overlaps', 'same']) })),
});
export type GitPreview = z.infer<typeof gitPreviewSchema>;

/** One job's git, for its side panel: its own copy, its work, what its tests passed on, a dry run of adding it, and what Relay did. */
export const gitJobSchema = z.object({
  worktreeId: z.string(),
  branch: z.string(),
  path: z.string(),
  startedFrom: z.object({ sha: z.string(), subject: z.string() }),
  /** Your branch, and how many commits it has gained since the job's copy last met it. */
  yourBranch: z.string().nullable(),
  behind: z.number(),
  commits: z.array(z.object({ sha: z.string(), subject: z.string(), author: z.string() })),
  /** Files changed in the copy and not yet committed (Relay commits them before adding). */
  uncommitted: z.number(),
  files: z.array(z.object({ path: z.string(), added: z.number().nullable(), removed: z.number().nullable() })),
  /** What Relay linked into the copy (node_modules): never part of the work. */
  links: z.array(z.string()),
  tested: z.object({ command: z.string(), at: z.number(), passed: z.boolean(), stamp: z.string() }).nullable(),
  preview: z.array(z.object({ path: z.string(), state: z.enum(['combines', 'overlaps', 'same']) })),
  actions: z.array(gitActionSchema),
  /** A project of the new core: its work goes in through Relay's merge in a copy of its own, never combined with edits in the folder. */
  core: z.boolean().optional(),
});
export type GitJob = z.infer<typeof gitJobSchema>;

/** One line of a change: added, removed or around them, with its number before and after. */
export const changedLineSchema = z.object({ kind: z.enum(['+', '-', ' ']), old: z.number().nullable(), new: z.number().nullable(), text: z.string() });
/** One file of a change, as git's own diff has it (docs/plans/relay-app.md, A.7), headed by who changed it and why. */
export const changedFileSchema = z.object({
  path: z.string(),
  /** Where it was before, when it was moved. */
  from: z.string().nullable(),
  status: z.enum(['added', 'removed', 'changed', 'moved']),
  added: z.number(),
  removed: z.number(),
  binary: z.boolean(),
  /** Too long to show line by line: its numbers only. */
  big: z.boolean(),
  /** Who changed it (its commits' authors) and why (its last commit's subject); null while it is not committed yet. */
  who: z.string().nullable(),
  why: z.string().nullable(),
  hunks: z.array(z.object({ header: z.string(), lines: z.array(changedLineSchema) })),
});
export type ChangedFile = z.infer<typeof changedFileSchema>;
/** A slice's changes: in its own copy while it is built, or as merged into the project once it is in. */
export const sliceChangesSchema = z.object({
  from: z.enum(['copy', 'merge']),
  /** What it is compared with, and what it is: commits, short. Tip is null in a copy (its files as they are now). */
  base: z.string(),
  tip: z.string().nullable(),
  files: z.array(changedFileSchema),
  /** Where the owner's notes on its lines go, and its button's words; null when they can go nowhere. */
  notes: z.object({ label: z.string(), to: z.string() }).nullable().optional(),
});
export type SliceChanges = z.infer<typeof sliceChangesSchema>;
