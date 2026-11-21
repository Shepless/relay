import { z } from 'zod';

/** A git worktree Relay made for a run (brief, section 10.1). */
export const WORKTREE_STATES = ['creating', 'ready', 'failed', 'removed'] as const;
export const worktreeStateSchema = z.enum(WORKTREE_STATES);
export type WorktreeState = z.infer<typeof worktreeStateSchema>;

export const worktreeSchema = z.object({
  id: z.string(),
  /** The checkout it was made from. */
  repoRoot: z.string(),
  path: z.string(),
  branch: z.string(),
  /** The commit it started at. */
  baseCommit: z.string(),
  /** A snapshot of it as created: what the run changed is measured against this. */
  baseTree: z.string().nullable(),
  runId: z.string().nullable(),
  state: worktreeStateSchema,
  /** What creation is doing, or why it failed: adding, linking, copying, setup, setup_needs_consent, done. */
  step: z.string(),
  createdAt: z.number(),
  removedAt: z.number().nullable(),
  /** A job's own worktree, or the one Relay keeps for a milestone's branch (its slices are merged there). */
  kind: z.enum(['job', 'milestone']).optional(),
  /** The worktree its work is merged into (a slice's milestone). None: the user's own checkout. */
  targetId: z.string().nullable().optional(),
});
export type Worktree = z.infer<typeof worktreeSchema>;

/**
 * A project's `.relay/worktrees.json`: what makes a fresh worktree usable. Shared folders are
 * linked from the main checkout, ignored files are copied in, and a setup command is run.
 */
export const worktreeSettingsSchema = z.looseObject({
  /** Folders linked from the main checkout, for example `node_modules`. */
  link: z.array(z.string().min(1)).default([]),
  /** Ignored files copied in, for example `.env`. */
  copy: z.array(z.string().min(1)).default([]),
  /** A command run once in the new worktree, for example `npm ci`. Needs the user's consent. */
  setup: z.string().min(1).optional(),
});
export type WorktreeSettings = z.infer<typeof worktreeSettingsSchema>;
