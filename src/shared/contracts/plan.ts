import { z } from 'zod';
import { SLICE_KINDS } from '../sliceKinds';
import { coreViewSchema } from './core';
import { failureSchema, sliceDeliveredSchema, sliceEvidenceSchema, sliceRevisionSchema, sliceViewSchema } from './slices';

/**
 * The Plan tab's picture (design, section 11): the project's roadmap as milestones and the slices
 * in each, with where every slice stands. Read from the roadmap files, the job reports and the
 * jobs that are running.
 */
export const SLICE_STATUSES = ['draft', 'agreed', 'drifted', 'building', 'verified', 'shipped'] as const;

export const planSliceSchema = z.object({
  specPath: z.string(),
  specFile: z.string(),
  title: z.string(),
  /** Its spec file is there. A slice can be listed before its spec is written. */
  hasSpec: z.boolean(),
  /** draft: not agreed yet. agreed: ready to build. drifted: changed since it was agreed. building, verified (built and checked), shipped (done). */
  status: z.enum(SLICE_STATUSES),
  /** Ticked off by hand in the milestone's list. */
  checked: z.boolean(),
  /** Its step in the milestone: step 1 needs nothing first; slices in one step do not need each other. */
  step: z.number(),
  /** The slices it needs first, and the slices that need it, by spec path. */
  needs: z.array(z.string()),
  unlocks: z.array(z.string()),
  /** The slices it needs first that are not done yet, by title. */
  blockedOn: z.array(z.string()),
  /** How many acceptance items it has. */
  acceptance: z.object({ total: z.number() }),
  /** Its last job report, when it has one. */
  report: z.object({ path: z.string(), date: z.string(), verdict: z.string(), tries: z.number() }).nullable(),
  /** Where its finished work stands on its way into the project (a project in git): waiting to be added, being added, or stopped and why. Null when there is nothing to add. */
  landing: z.object({ state: z.enum(['waiting', 'adding', 'clash', 'tests_failed', 'refused', 'blocked', 'in_the_way']), files: z.array(z.string()), text: z.string() }).nullable(),
  /** Its last job ran no tests (the project has none): reviewers and the acceptance items are what it was judged by. */
  noTests: z.boolean(),
  /** The job and the chat building it now. */
  runId: z.string().nullable(),
  /** Build when ready: the owner asked for it to be built, and it starts by itself as soon as it can. */
  queued: z.boolean().optional(),
  sessionId: z.string().nullable(),
  /**
   * How big a check it gets (small, normal, ui, risky): its record's, once its build decided it; before that, what
   * `riskOf` says from its plan's lanes (`Runtime.plannedCheck`). Null: not known (done before checks were sized).
   */
  checkSize: z.enum(['small', 'normal', 'ui', 'risky']).nullable().optional(),
  /** The engine's record of the slice: the only truth about where it is. Null: planned (never started). */
  record: sliceViewSchema.nullable().optional(),
  /** Its one status line, the same wherever it is shown ("Done · merged into main as 3f2a91c"). */
  line: z.string().optional(),
  /** What it is for, in a sentence, when its plan says. */
  outcome: z.string().nullable().optional(),
  /**
   * Its checks, written before any code: each a sentence, the kind of proof it asks for (null: none named,
   * the reviewers judge it from the code) and an id that stays the same. `status` is where it stands as last
   * ruled on the plan as it is now; null before its first review.
   */
  checks: z
    .array(z.object({ id: z.string(), text: z.string(), kind: z.enum(['product', 'tests', 'hand']).nullable(), status: z.enum(['met', 'not-met', 'unknown']).nullable(), why: z.string().nullable(), evidence: z.array(z.string()) }))
    .optional(),
  /** The evidence recorded for it, oldest first, each saying whether it is on the code as it is now; and its revisions. */
  evidence: z.array(sliceEvidenceSchema).optional(),
  revisions: z.array(sliceRevisionSchema).optional(),
  /** The tasks of its plan, each ticked by its builder as it is done. */
  tasks: z.array(z.object({ text: z.string(), done: z.boolean() })).optional(),
  /** The chat its job is, or was, run from, while that chat is still kept. */
  chatId: z.string().nullable().optional(),
  /** Done: what it does now, its proof, where it is, whether it was opened since (`Runtime.delivered`). */
  delivered: sliceDeliveredSchema.nullable().optional(),
  /** The done slice it changes (Request changes) or takes back out (Revert), by its plan's path: its plan's `follows:` and `reverts:`. */
  follows: z.string().nullable().optional(),
  reverts: z.string().nullable().optional(),
  /** The decision and the investigation it came from, by their ids ("M13/d2", "M13/i1"): its plan's `from-decision:` and `from-investigation:`. */
  fromDecision: z.string().nullable().optional(),
  fromInvestigation: z.string().nullable().optional(),
  /** What it is, from its plan's `kind:`; null for a slice planned before kinds. */
  kind: z.enum(SLICE_KINDS).nullable().optional(),
  /** The job whose own copy of the project holds its work (building it now, or built and not yet added): its git is shown from this. */
  copyRunId: z.string().nullable().optional(),
});
export type PlanSlice = z.infer<typeof planSliceSchema>;

/**
 * A milestone's release (docs/plans/relay-core.md, rule 7), prepared when its last slice is merged: its notes, the
 * version it would be, and what the project's recipe will run. `ready` waits for the owner's go (unless they said
 * "Not yet", or chose "Release by itself"); `failed` carries what an agent found and what was already done.
 */
export const milestoneReleaseSchema = z.object({
  state: z.enum(['ready', 'releasing', 'released', 'failed']),
  version: z.string().nullable(),
  /** The notes: a title, then a line for each slice from what it does now. */
  notes: z.string(),
  /** What the recipe will run, in one plain line. */
  runs: z.string(),
  notYet: z.boolean(),
  /** A release that failed: what Lead found, in plain words; whether it is safe to try again; what was already done; the end of its output. */
  found: z.string().nullable(),
  safe: z.boolean().nullable(),
  already: z.string().nullable(),
  output: z.string().nullable(),
  releasedAt: z.number().nullable(),
});
export type MilestoneRelease = z.infer<typeof milestoneReleaseSchema>;

export const planMilestoneSchema = z.object({
  id: z.string(),
  /**
   * Its short tag, as every screen shows it: "M1", "M2"…, "Side" for Side Requests. Given once by the engine and kept
   * (`MilestoneTags`); never its place in the roadmap.
   */
  tag: z.string().optional(),
  title: z.string(),
  /** Where it stands, in words (the same words the agents are given), with what that means. */
  status: z.string(),
  tone: z.enum(['done', 'working', 'waiting', 'idle']),
  hint: z.string(),
  summary: z.array(z.string()),
  roadmapPath: z.string().nullable(),
  total: z.number(),
  done: z.number(),
  /** Scoped, with no slices written yet: it can be planned. */
  canPlan: z.boolean(),
  /** The slices that can be built right now: agreed, waiting on nothing, not built or being built. */
  ready: z.array(z.string()),
  /** More than one slice could be built, but they may change the same files (or do not say which), so they go one at a time. */
  serial: z.boolean(),
  /** The slice to build next: the first that is ready, has a spec and waits on nothing. Null while one is being built. */
  next: z.string().nullable(),
  /** The chat in which it is being planned right now. */
  planning: z.string().nullable(),
  slices: z.array(planSliceSchema),
  /** Its release, once its last slice is merged and the project has a way to be released (`Releases`). */
  release: milestoneReleaseSchema.nullable().optional(),
  /** The engine's record of the milestone, once its first slice has started: its branch, and how merging it into the project went. */
  record: z
    .object({ branch: z.string(), baseBranch: z.string().nullable(), state: z.enum(['open', 'awaiting', 'merging', 'done', 'failed']), reason: z.string().nullable(), mergeCommit: z.string().nullable(), mergedAt: z.number().nullable(), failure: failureSchema.nullable().optional() })
    .nullable()
    .optional(),
});
export type PlanMilestone = z.infer<typeof planMilestoneSchema>;

export const planSchema = z.object({
  title: z.string(),
  /** Whether the project has a roadmap at all. */
  hasRoadmap: z.boolean(),
  hasProject: z.boolean(),
  /** The chat in which the roadmap itself is being written right now. */
  planning: z.string().nullable(),
  milestones: z.array(planMilestoneSchema),
  total: z.number(),
  done: z.number(),
  /** Several slices may be built at once (the project is in git, so each build has its own copy), and how many. */
  parallel: z.boolean(),
  limit: z.number(),
  /** The command Relay runs to test a build of this project, or null when it knows none (builds are then not tested by Relay). */
  check: z.string().nullable(),
  /**
   * The one-time offer to set up tests (D.8): the project has no test command Relay can find, and the owner has not yet
   * answered it (Add it makes a Side Request; Not now is never asked again).
   */
  offerTests: z.boolean().optional(),
  /** The new core, when it is on for this project: its baseline, why nothing builds when nothing can, and what was changed outside Relay. */
  core: coreViewSchema.optional(),
  /** Slices that were built and checked a short while ago, newest first, each with what can be built next. */
  news: z.array(z.object({ specPath: z.string(), title: z.string(), at: z.number(), sessionId: z.string(), reportPath: z.string().nullable(), next: z.object({ specPath: z.string(), title: z.string() }).nullable() })),
  /** The last few slices built and checked, newest first, whenever that was and whatever milestone: the Dashboard's Recently completed. */
  recent: z.array(z.object({ specPath: z.string(), title: z.string(), at: z.number(), sessionId: z.string(), reportPath: z.string().nullable() })),
  /** Things in the roadmap files that could not be read as written. */
  problems: z.array(z.string()),
});
export type Plan = z.infer<typeof planSchema>;
