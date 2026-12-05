import { z } from 'zod';
import { jobViewSchema } from '../jobView';
import { fileChangeSchema } from '../changes';
import { usageRowSchema } from '../usage';
import { worktreeSchema } from '../worktrees';
import { gitActivitySchema, gitCommitDetailSchema, gitCommitSchema, gitJobSchema, gitPreviewSchema, sliceChangesSchema } from '../git';
import { activityEntrySchema, fileHistoryRowSchema, sliceStepsSchema } from '../slices';
import { productServiceSchema, productViewSchema, runRecipeSchema } from '../product';
import { checkSchema, dispatchSchema, gateSchema, loopSchema, messageSchema, reviewSchema, runSchema, taskSchema } from '../orchestration';
import { releaseRecipeSchema, dryRunSchema, savedRecipeSchema } from './shared';

export const projectRequests = {
  /** Home's "Run the product": the project's run recipe, what can be run (main, or a milestone's work so far) and what is running. */
  'product.get': { params: z.object({ project: z.string().min(1) }), result: productViewSchema },
  /** Starts the product from a target, stopping whatever was running for the project first. A milestone runs on a copy of the owner's content. */
  'product.start': { params: z.object({ project: z.string().min(1), target: z.string().min(1) }), result: productViewSchema },
  'product.stop': { params: z.object({ project: z.string().min(1) }), result: productViewSchema },
  /** What the last start or stop printed. */
  'product.log': { params: z.object({ project: z.string().min(1) }), result: z.object({ log: z.string() }) },
  /** The product's services, each with its state and port (Docker Compose's, or the product itself as "app"). */
  'product.services': { params: z.object({ project: z.string().min(1) }), result: z.array(productServiceSchema) },
  /** A service's log, newest last: its last 300 lines. */
  'product.serviceLog': { params: z.object({ project: z.string().min(1), name: z.string().min(1) }), result: z.object({ log: z.string() }) },
  /** Restarts one service (Docker Compose), or the whole product ("app"). */
  /** Backs up the owner's data now. */
  'product.backup': { params: z.object({ project: z.string().min(1) }), result: z.object({ problem: z.string().nullable() }) },
  /** Puts the owner's data back from a backup (the data as it is now is backed up first). */
  'product.restore': { params: z.object({ project: z.string().min(1), id: z.string().min(1) }), result: z.object({ problem: z.string().nullable() }) },
  /** Saves how the product runs, checked first (`ProductRuns.saveRecipe`): the owner's Run › How it runs, and Lead's tool. */
  'product.saveRecipe': { params: z.object({ project: z.string().min(1), recipe: runRecipeSchema }), result: z.object({ problem: z.string().nullable(), field: z.enum(['start', 'stop', 'url', 'backup', 'restore', 'refresh']).optional() }) },
  /** Starts it again with a newly saved recipe; the one before is put back when that start fails. */
  'product.startNew': { params: z.object({ project: z.string().min(1) }), result: productViewSchema },
  'product.restartService': { params: z.object({ project: z.string().min(1), name: z.string().min(1) }), result: z.object({ problem: z.string().nullable() }) },
  /** The running product refreshed now by the recipe's refresh rules: all of them, or those whose "when" matches the paths (`ProductRefresh.now`). */
  'product.refresh': { params: z.object({ project: z.string().min(1), paths: z.array(z.string().min(1)).optional() }), result: z.object({ ok: z.boolean(), text: z.string() }) },
  /** The knowledge packs of a folder's project, by name, with the one line each is indexed by. */
  'knowledge.list': { params: z.object({ sessionId: z.string().optional() }), result: z.array(z.object({ name: z.string(), summary: z.string(), hash: z.string(), characters: z.number() })) },
  'worktrees.list': { params: z.object({}), result: z.array(worktreeSchema) },
  /** What a run changed: its worktree against where it started, untracked files included. */
  'worktree.changes': { params: z.object({ worktreeId: z.string().min(1) }), result: z.object({ files: z.array(fileChangeSchema) }) },
  /** Library › Git for the project a folder is in: what Relay did with git and what it left behind (tidied first). */
  'git.view': { params: z.object({ cwd: z.string().min(1) }), result: gitActivitySchema },
  /** What one commit changed, by its id. */
  'git.commit': { params: z.object({ cwd: z.string().min(1), hash: z.string().regex(/^[0-9a-f]{7,40}$/) }), result: gitCommitDetailSchema },
  /** The latest commits of the branch checked out and of every milestone's and slice's branch, newest first, each with its parents: the shape of the project's branches. */
  'git.graph': { params: z.object({ cwd: z.string().min(1) }), result: z.array(gitCommitSchema) },
  /** For each job under way, what adding its work would do to the user's uncommitted edits (a dry run; nothing is touched). */
  'git.preview': { params: z.object({ cwd: z.string().min(1) }), result: z.array(gitPreviewSchema) },
  /** One job's git for its side panel (null when its copy is gone): its copy, work, tests, a dry run of adding it, and what Relay did. */
  'slice.changes': { params: z.object({ project: z.string().min(1), specPath: z.string().min(1) }), result: sliceChangesSchema.nullable() },
  /** A slice's Activity (`activityOf`): what happened to it, in order, under the step it happened in, with the plan as the host has it. */
  'slice.activity': {
    params: z.object({ project: z.string().min(1), specPath: z.string().min(1), plan: z.object({ text: z.string(), checks: z.number(), items: z.array(z.object({ n: z.number(), text: z.string(), proof: z.string().optional() })).optional() }).optional() }),
    result: z.array(activityEntrySchema),
  },
  /** A slice's timeline (`stepsOf`): its Activity grouped by its steps, each said in a line, the step it is in open. */
  'slice.steps': {
    params: z.object({ project: z.string().min(1), specPath: z.string().min(1), plan: z.object({ text: z.string(), checks: z.number(), items: z.array(z.object({ n: z.number(), text: z.string(), proof: z.string().optional() })).optional() }).optional() }),
    result: sliceStepsSchema,
  },
  /** A file's history (`fileHistory`): every recorded change to it by an agent for a slice, newest first. */
  'file.history': { params: z.object({ project: z.string().min(1), path: z.string().min(1) }), result: z.array(fileHistoryRowSchema) },
  'git.job': { params: z.object({ runId: z.string().min(1) }), result: gitJobSchema.nullable() },
  /** Drops one stash Relay made of the user's changes, as they asked. */
  'git.drop': { params: z.object({ cwd: z.string().min(1), stash: z.string().min(1) }), result: z.object({ problem: z.string().nullable() }) },
  /** One stash Relay made of the user's changes, as a patch to read. */
  'git.patch': { params: z.object({ cwd: z.string().min(1), stash: z.string().min(1) }), result: z.object({ patch: z.string().nullable() }) },
  /** Removes a worktree. Refused while it holds unmerged work unless `discard` carries the user's confirmation. */
  'worktree.remove': { params: z.object({ worktreeId: z.string().min(1), discard: z.boolean().optional() }), result: worktreeSchema },
  /** The answers the user gave once to stand for later, for the settings screen. */
  /** Every runner's usage limits, as last heard. */
  /**
   * Asks an AI tool what it offers (models, effort levels, modes) by starting it and closing it
   * again, in a chat of Relay's own that no list shows. No message is sent, so it uses none of the
   * tool's allowance. `name` is the tool as the host starts it.
   */
  'runners.probe': {
    params: z.object({
      name: z.string().min(1),
      runnerKind: z.string().min(1),
      cwd: z.string().min(1),
      /** Try this start command instead of the tool's usual one: how a new version is tested before it is switched to. */
      launch: z.object({ command: z.string().min(1), args: z.array(z.string()), env: z.record(z.string(), z.string()).optional() }).optional(),
    }),
    result: z.object({ read: z.boolean() }),
  },
  'usage.get': { params: z.object({}), result: z.object({ limits: z.array(usageRowSchema) }) },
  /** Reads the limits again now, for one runner or for all. Costs no model call. */
  /** How a project is released: what the owner settled (with its dry run), and what Relay finds without asking. */
  'release.recipe': { params: z.object({ project: z.string().min(1) }), result: z.object({ saved: savedRecipeSchema.nullable(), suggestion: z.object({ recipe: releaseRecipeSchema, why: z.string() }).nullable() }) },
  /** Saves how a project is released, with a dry run of it: what could be proven without publishing, and what could not. */
  'release.saveRecipe': { params: z.object({ project: z.string().min(1), recipe: releaseRecipeSchema, from: z.string() }), result: z.object({ proved: dryRunSchema }) },
  /** The owner's go: releases a milestone that is ready, or tries one that failed again. Says why it could not be, or null. */
  'release.go': { params: z.object({ project: z.string().min(1), milestone: z.string().min(1) }), result: z.object({ problem: z.string().nullable() }) },
  /** "Not yet": the milestone stays ready to release, quietly. */
  'release.notYet': { params: z.object({ project: z.string().min(1), milestone: z.string().min(1) }), result: z.object({ done: z.boolean() }) },
  /** Why pull requests cannot be opened for a project (gh missing or not signed in, no remote), or null when they can. */
  'pullRequests.cannot': { params: z.object({ project: z.string().min(1) }), result: z.object({ problem: z.string().nullable() }) },
  /** Looks at every open pull request now (it is also done every few minutes). */
  'pullRequests.check': { params: z.object({}), result: z.object({}) },
  /** Carries on the chats a usage limit stopped (those of one AI tool, or all): each is told to carry on from where it stopped. */
  'usage.carryOn': { params: z.object({ runnerKind: z.string().min(1).optional() }), result: z.object({ carriedOn: z.number() }) },
  'usage.refresh': { params: z.object({ runnerKind: z.string().optional() }), result: z.object({ limits: z.array(usageRowSchema) }) },
  'answers.list': { params: z.object({}), result: z.array(z.object({ key: z.string(), label: z.string(), value: z.string(), createdAt: z.number() })) },
  'answers.remove': { params: z.object({ key: z.string().min(1) }), result: z.object({}) },
  'runs.list': {
    params: z.object({}),
    result: z.array(runSchema),
  },
  /**
   * Adds a finished job's work to the project. In the job's own copy first: the project's latest
   * state is merged in and the tests run on the result. Only then is the project touched. A clash,
   * or tests that fail on the combined work, stops it with the project as it was.
   */
  'run.land': {
    // (setAside: the user's own changes in the way are kept in git's stash, named, and the stash is returned)
    params: z.object({ runId: z.string().min(1), setAside: z.boolean().optional() }),
    result: z.object({
      state: z.enum(['added', 'nothing', 'clash', 'tests_failed', 'refused', 'blocked', 'in_the_way']),
      files: z.array(z.string()),
      text: z.string(),
      commit: z.string().optional(),
      into: z.string().optional(),
      carried: z.array(z.string()).optional(),
      setAside: z.object({ stash: z.string(), label: z.string(), files: z.array(z.string()) }).optional(),
    }),
  },
  /** One job as a graph of who was given what, with its story in plain words. */
  'job.view': { params: z.object({ runId: z.string().min(1) }), result: jobViewSchema },
  'run.get': {
    params: z.object({ runId: z.string().min(1) }),
    result: z.object({
      run: runSchema,
      tasks: z.array(taskSchema),
      dispatches: z.array(dispatchSchema),
      gates: z.array(gateSchema),
      checks: z.array(checkSchema),
      reviews: z.array(reviewSchema),
      loops: z.array(loopSchema),
      worktree: worktreeSchema.nullable(),
    }),
  },
  'inbox.list': {
    params: z.object({ to: z.string().min(1), unreadOnly: z.boolean().optional(), afterSequence: z.number().int().optional() }),
    result: z.array(messageSchema),
  },
} as const;
