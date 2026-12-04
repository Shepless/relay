import { z } from 'zod';

/**
 * Where a roadmap slice is. A slice with no record is planned. "done" means its work is merged, and
 * nothing else; "failed" always comes with one reason.
 */
/** building → checking (Relay runs the tests) → reviewing (the reviewers read the code) → merging → done; any of them → failed. */
/** `awaiting`: approved by the reviewers, and waiting for the owner's own review of the outcome (only when the owner asked to be asked). */
/** `stopped`: the owner stopped its build; its work is kept in its copy, and building it again carries on from there. */
export const SLICE_STATES = ['building', 'checking', 'reviewing', 'awaiting', 'merging', 'done', 'failed', 'stopped'] as const;
export const sliceStateSchema = z.enum(SLICE_STATES);
export type SliceState = z.infer<typeof sliceStateSchema>;

/** The engine's one record of a slice: the only truth about where it is. */
export const sliceRecordSchema = z.object({
  id: z.string(),
  /** The project folder its roadmap is in. */
  project: z.string(),
  specPath: z.string(),
  state: sliceStateSchema,
  /** Why it failed, in a line. Null in every other state. */
  reason: z.string().nullable(),
  /** The job building it now, or the last one that did. */
  runId: z.string().nullable(),
  mergeCommit: z.string().nullable(),
  mergedInto: z.string().nullable(),
  mergedAt: z.number().nullable(),
  createdAt: z.number(),
  updatedAt: z.number(),
  /** The code it is at now: a fingerprint of its files as they were last built, tested or reviewed. */
  stamp: z.string().nullable().optional(),
  /** How big a check its build gets, as `riskOf` (src/runtime/review/risk.ts) decided it: null until it is decided. */
  tier: z.enum(['small', 'normal', 'ui', 'risky']).nullable().optional(),
  /** What it does now, in one sentence, as its builder said in its last report (`doesNow`): the done card's "Does now". */
  doesNow: z.string().nullable().optional(),
});
export type SliceRecord = z.infer<typeof sliceRecordSchema>;

/**
 * How a slice at work is going (`sliceProgress`, src/runtime/board/progress.ts): the stage it is in, what is being
 * done in it this minute, and when its build began. Null when it is not at work.
 */
export const sliceProgressSchema = z.object({
  stage: z.enum(['building', 'checking', 'reviewing', 'merging']),
  doing: z.string().nullable(),
  since: z.number(),
});
export type SliceProgress = z.infer<typeof sliceProgressSchema>;

/**
 * A done slice as the owner is shown it (Part E, the done card; `Runtime.delivered`): what it does now, its proof in
 * a line, where it is, whether the owner has opened it since, and the backup of their data made just before it was
 * added (what Revert offers to put back).
 */
export const sliceDeliveredSchema = z.object({
  doesNow: z.string().nullable(),
  proof: z.string(),
  where: z.string(),
  seen: z.boolean(),
  restore: z.object({ id: z.string(), at: z.number() }).nullable(),
});
export type SliceDelivered = z.infer<typeof sliceDeliveredSchema>;

/** The size of a slice's check, in the one word every screen says it in (the badge, the Activity's Check step). */
export const CHECK_WORD = { small: 'Small', normal: 'Normal', ui: 'UI', risky: 'Risky' } as const;
export type CheckSize = keyof typeof CHECK_WORD;

/**
 * What a failure carries for the owner, beyond its one line: who can settle it, what an agent already tried, the
 * output of what failed, and what trying again would run. A failure is never shown as a line and a Retry alone.
 */
export const failureSchema = z.object({
  /**
   * What only the owner can do about it, when it is theirs to settle: switch back to a branch, commit their own
   * changes, allow the tests, have it built again, settle what its check and its builder could not after two
   * rounds (let Lead re-plan the slice, or stop it), or choose what becomes of a slice whose pull request was closed
   * without being merged (build it again, or drop it), or have a slice of the new core whose check was still not
   * satisfied after its rounds and a re-plan built again from a new plan (`replan`). Null when an agent can look into it.
   */
  owner: z.enum(['switch', 'commit', 'allow', 'rebuild', 'settle', 'closed', 'replan', 'declined']).nullable(),
  /** The branch to switch back to, for 'switch'. */
  branch: z.string().nullable(),
  /** What trying again runs, in a sentence. */
  again: z.string(),
  /** The end of the output of what failed, when something was run. */
  output: z.string().nullable(),
  /** What Relay had an agent try before the owner was asked, each in the agent's own words (the cause first). */
  tried: z.array(z.object({ agent: z.string(), said: z.string() })),
  /** For 'settle': where they stand, each point still open with what its reviewer wants and what its builder says (null: it said nothing against it). */
  sides: z.array(z.object({ reviewer: z.string(), wants: z.string(), builder: z.string(), says: z.string().nullable() })).optional(),
});
export type Failure = z.infer<typeof failureSchema>;

/**
 * One time a slice went back to its builder instead of forward: its tests failed, or a reviewer asked for changes.
 * A slice's tries are these, plus the one that got through.
 */
export const sentBackSchema = z.object({
  /** The try this ended (1 for the first build). */
  n: z.number(),
  at: z.number(),
  why: z.enum(['review', 'tests']),
  /** The reviewers that asked for changes, each with what it said (null when its words were not kept). Empty for the tests. */
  by: z.array(z.object({ agent: z.string(), said: z.string().nullable() })),
  /** The tests' command, when they are what sent it back. */
  command: z.string().nullable(),
  /** Being fixed now, fixed since (a later try got further), or left as it was (the build ended without it). */
  state: z.enum(['fixing', 'fixed', 'left']),
});
export type SentBack = z.infer<typeof sentBackSchema>;

/**
 * Where a slice is now, in one line (`nowSaid` in src/runtime/core/sliceLog.ts, the one rule): the step's word, what is
 * happening in it, and since when; or, once merged, how long it took. Read by its card in a chat, its drawer and
 * Home's Working row; a Board card has it as its hover only.
 */
export const sliceNowSchema = z.object({
  step: z.enum(['plan', 'build', 'test', 'check', 'merge']),
  /** The step's word: Build, Test, Check, Merging, Merged. */
  word: z.string(),
  /** What is happening, with files by the last part of their path ("Coder is settling a clash in test_worker_runtime.py"). */
  text: z.string(),
  /** The same with whole paths: the hover. */
  whole: z.string(),
  /** When the part it is in began: its time counts from here. Null once merged. */
  since: z.number().nullable(),
  /** Something went wrong in it, and is being put right. */
  bad: z.boolean(),
  done: z.boolean(),
  /** Times the step has gone round: "Merging ·2". */
  count: z.number(),
});
export type SliceNow = z.infer<typeof sliceNowSchema>;

/** Tokens spent, summed over replies: the input, the part of it read from cache, the output, and all three together. */
export const tokenSumSchema = z.object({ input: z.number(), cacheRead: z.number(), output: z.number(), total: z.number() });
export type TokenSum = z.infer<typeof tokenSumSchema>;

/** What a slice's job spent in tokens, over every recorded reply of its agents, and of that its build and its check. */
export const sliceTokensSchema = tokenSumSchema.extend({
  byRole: z.object({ build: tokenSumSchema.optional(), review: tokenSumSchema.optional() }).optional(),
});
export type SliceTokens = z.infer<typeof sliceTokensSchema>;

/** A slice as a screen shows it: its record, with the one line that says where it is now. */
export const sliceViewSchema = sliceRecordSchema.extend({
  /** What its job spent in tokens so far (`SliceRecords.tokens`): left out until a reply of its job recorded any. */
  tokens: sliceTokensSchema.optional(),
  /** What is happening inside its state ("tests passed, being reviewed"), without the state's own word. Empty when there is nothing to add. */
  detail: z.string(),
  /** Which try of how many, once it is being built. */
  tries: z.object({ n: z.number(), of: z.number() }).nullable(),
  /** What its agent at work is doing this minute ("Coder: Edit notes/app.js"): `liveStep`, the one rule. Null when none is at work. */
  live: z.string().nullable().optional(),
  /** How it is going while it is at work: its stage, what is being done, since when (`sliceProgress`, the one rule). */
  progress: sliceProgressSchema.nullable().optional(),
  /**
   * The chat to show for it ("Open its work"): whoever is working on it now, else the one that last wrote something
   * the owner can see (`workChat`, the one rule). Null: no chat of its job holds anything to see.
   */
  workChat: z.object({ sessionId: z.string(), agent: z.string() }).nullable().optional(),
  /** What Retry would do: merge what is already approved again, or build it again. Null when it has not failed. */
  retry: z.enum(['merge', 'build']).nullable(),
  /** Each time its tests or its code review sent it back to its builder, oldest first. */
  sentBack: z.array(sentBackSchema).optional(),
  /** What its failure carries, when it has failed. */
  failure: failureSchema.nullable().optional(),
  /** Its pull request, in a project that opens pull requests instead of merging: while it is open the slice says "Pull request open", and waits on nobody. */
  pullRequest: z.object({ number: z.number().nullable(), url: z.string().nullable(), state: z.enum(['open', 'merged', 'closed']) }).optional(),
  /** Built in a project with no tests Relay can run: it is not proven by tests (D.8), and its check is at least normal. */
  notProven: z.boolean().optional(),
  /**
   * For a slice of a project on the new core (docs/plans/relay-core.md, rule 3): what its event list says of it, each
   * by its one rule in src/runtime/core/sliceLog.ts. Its state is one of six; failed and stopped are not states: it is
   * where it is, and `held` says what holds it and what Relay will do or needs.
   */
  core: z
    .object({
      state: z.enum(['planned', 'building', 'testing', 'checking', 'merged', 'released']),
      held: z.object({ kind: z.enum(['baseline', 'retrying', 'owner', 'stopped', 'usage']), text: z.string(), will: z.string(), tried: z.array(z.string()), again: z.enum(['replan']).optional(), declined: z.literal(true).optional(), since: z.number() }).nullable(),
      /** How it is going, in one short line. */
      line: z.string(),
      tries: z.object({ noChange: z.number(), testsFailed: z.number(), round: z.number(), replans: z.number(), builds: z.number() }),
      /** Its proof, in one line: the tests, the check, the commit. */
      proof: z.string(),
      /** How its check stands, for every acceptance check at once (`reviewOf`): the reviewers rule on the whole slice. */
      review: z.object({ stage: z.enum(['none', 'checking', 'approved', 'unreviewed']), by: z.array(z.string()), findings: z.array(z.string()) }),
      times: z.object({ startedAt: z.number().nullable(), mergedAt: z.number().nullable(), building: z.number(), testing: z.number(), checking: z.number(), merging: z.number().optional(), held: z.number(), /** Of those, how long it waited for the merge lock and for a test slot. */ waitingMerge: z.number().optional(), waitingTests: z.number().optional() }),
      /** Where it is now, in one line (`nowSaid`): the card's, the drawer's and Home's "Now:" line. */
      now: sliceNowSchema.nullable().optional(),
    })
    .optional(),
});
export type SliceView = z.infer<typeof sliceViewSchema>;

/**
 * One thing that happened to a slice: it moved ('state', with where it moved to), a clash with work merged
 * before it was settled or could not be ('clash'), the owner asked for it to be tried again ('retry'), or an agent
 * in a chat asked Relay for something to be done with it ('asked', with who and what).
 */
export const sliceEventSchema = z.object({
  seq: z.number(),
  sliceId: z.string(),
  runId: z.string().nullable(),
  at: z.number(),
  kind: z.enum(['state', 'clash', 'retry', 'review', 'asked', 'knowledge']),
  /** Where it moved to, for 'state'. */
  state: sliceStateSchema.nullable(),
  /** What there is to add, in a line: why it failed, what it was merged into, which files clashed. */
  text: z.string(),
  /** Who did it: an agent's name, 'relay' or 'owner'. */
  actor: z.string().optional(),
});
export type SliceEvent = z.infer<typeof sliceEventSchema>;

/**
 * One file an agent changed in one of its turns for a job (stage 3, full visibility), as Relay measured it after the
 * turn, with the reason the agent gave in its report (null: none given). What a slice's Activity and a file's history
 * read; kept when the chat is deleted.
 */
export const fileChangeRowSchema = z.object({
  id: z.number(),
  project: z.string(),
  sliceId: z.string().nullable(),
  runId: z.string(),
  taskId: z.string().nullable(),
  turnId: z.string(),
  sessionId: z.string(),
  agent: z.string(),
  path: z.string(),
  added: z.number(),
  removed: z.number(),
  why: z.string().nullable(),
  at: z.number(),
});
export type FileChangeRow = z.infer<typeof fileChangeRowSchema>;

/** What an entry of a slice's Activity says it was: its mark on the timeline. */
export const ACTIVITY_KINDS = ['plan', 'handover', 'built', 'covers', 'passed', 'failed', 'asked', 'sentback', 'withfixes', 'ruled', 'approved', 'yours', 'youapproved', 'youchanges', 'added', 'note', 'step', 'clash', 'working'] as const;
export type ActivityKind = (typeof ACTIVITY_KINDS)[number];

/** A piece of an Activity line: words, an agent's name, code, a commit, or lines added and removed. */
export const activityPartSchema = z.union([
  z.object({ words: z.string() }),
  z.object({ name: z.string() }),
  z.object({ code: z.string() }),
  z.object({ commit: z.string() }),
  z.object({ added: z.number(), removed: z.number() }),
]);
export type ActivityPart = z.infer<typeof activityPartSchema>;

/**
 * One entry of a slice's Activity (`activityOf` in src/runtime/board/activity.ts, the one rule): when, under which of
 * the slice's steps and which try, what it was, who did it, what it says, and what unfolds from it. An entry with
 * kind 'step' is one of the steps behind the others (a file read, a command run), shown only with "Show every step".
 */
export const activityEntrySchema = z.object({
  at: z.number(),
  /** The step it is under, as the slice's steps are named (Plan, Build, Test, Check, Your Review, Merging, Done); a check's with its size ("Check: Small", "Check: Normal · round 2"). */
  step: z.string(),
  /** The try it belongs to: 1 for the first build. */
  try: z.number(),
  kind: z.enum(ACTIVITY_KINDS),
  /** Who did it: agents (with their chat in the job while it is kept), Relay, or You. */
  actors: z.array(z.object({ name: z.string(), sessionId: z.string().nullable() })),
  /** What it says after the names, in pieces. */
  parts: z.array(activityPartSchema),
  /** The same, as plain words. */
  text: z.string(),
  /** What unfolds from it: a brief or a plan (markdown), what reviewers said, the files with their reasons. */
  detail: z
    .object({
      text: z.string().optional(),
      said: z.array(z.object({ agent: z.string(), text: z.string() })).optional(),
      files: z.array(z.object({ path: z.string(), added: z.number(), removed: z.number(), why: z.string().nullable() })).optional(),
      /** The plan's checks proved by tests, each with the tests its builder named for it (none: no test covers it). */
      covers: z.array(z.object({ n: z.number(), text: z.string(), tests: z.array(z.object({ test: z.string(), reused: z.boolean() })) })).optional(),
      /** Points a check raised, each with the builder's answer and the reviewer's ruling when there are any. */
      findings: z
        .array(
          z.object({
            severity: z.enum(['must', 'small']),
            where: z.string().nullable(),
            text: z.string(),
            state: z.enum(['open', 'fixed', 'disputed', 'dropped']),
            answer: z.object({ state: z.enum(['fixed', 'disputed']), why: z.string().nullable(), by: z.string() }).nullable(),
            ruling: z.object({ state: z.enum(['fixed', 'dropped', 'kept']), why: z.string().nullable() }).nullable(),
          }),
        )
        .optional(),
    })
    .nullable(),
  /** What it points at: a file (a step that read one), a commit, a job. */
  links: z.object({ path: z.string().optional(), commit: z.string().optional(), runId: z.string().optional() }),
  /** Which of the slice's steps it belongs to in its timeline (`stepsOf`), and which go at that step: the try, the round, the merge's round. */
  stage: z.enum(['plan', 'build', 'test', 'check', 'merge']).optional(),
  go: z.number().optional(),
  /** How long what it says took (milliseconds), when that was measured. */
  took: z.number().nullable().optional(),
  /** Under way now: its time counts from `at`. */
  live: z.boolean().optional(),
  /** What comes next in its step, not done yet ("then: added to main"). */
  ahead: z.boolean().optional(),
});
export type ActivityEntry = z.infer<typeof activityEntrySchema>;

/**
 * A slice's timeline (the Steps tab, docs/design/mockups/slice-timeline.html): its Activity grouped by its steps, Plan,
 * Build, Test, Check and Merging, each with one line that says it whole ("44 min · 3 tries"), and inside each the
 * goes at it, each with its own head ("Try 2", when, how long, why). Decided by `stepsOf` in src/runtime/core/sliceLog.ts.
 */
export const sliceStepSchema = z.object({
  step: z.enum(['plan', 'build', 'test', 'check', 'merge']),
  /** As the strip names it: Plan, Build, Test, Check, Merging (Merged once in). */
  name: z.string(),
  /** Times it has gone round, shown as "·2" on the step it is in. */
  count: z.number(),
  /** The step in one line: "44 min · 3 tries", "18 min · 3 runs, 1 failed", "13 min · a clash and one failed test run". */
  sum: z.string(),
  /** When it began. */
  at: z.number().nullable(),
  /** The step it is in now: open, the others folded. */
  now: z.boolean(),
  goes: z.array(z.object({ head: z.string().nullable(), at: z.number().nullable(), took: z.number().nullable(), why: z.string().nullable(), entries: z.array(activityEntrySchema) })),
});
export type SliceStep = z.infer<typeof sliceStepSchema>;
export const sliceStepsSchema = z.array(sliceStepSchema);


/** One change to a file, for its history: which slice and job, which agent, which try, its lines, and why. */
export const fileHistoryRowSchema = z.object({
  specPath: z.string().nullable(),
  runId: z.string(),
  agent: z.string(),
  try: z.number(),
  added: z.number(),
  removed: z.number(),
  why: z.string().nullable(),
  at: z.number(),
});
export type FileHistoryRow = z.infer<typeof fileHistoryRowSchema>;

/** Where one check of a slice stands, as last ruled: by its id, with the files that show it. */
export const sliceCheckSchema = z.object({
  checkId: z.string(),
  n: z.number(),
  status: z.enum(['met', 'not-met', 'unknown']),
  /** Why it is not met, in the engine's own short words ("claimed-not-met", "no-evidence"). Null when met. */
  reason: z.string().nullable(),
  evidence: z.array(z.string()),
  /** The fingerprint of the plan it was ruled against. */
  spec: z.string(),
  ruledBy: z.string(),
  ruledAt: z.number(),
  /** The code it was ruled on. */
  stamp: z.string().nullable().optional(),
});
export type SliceCheck = z.infer<typeof sliceCheckSchema>;

/**
 * One piece of evidence for a slice: a run of the tests by Relay ('tests', for the slice as a whole), what a
 * reviewer ruled of one check ('review'), or what an agent showed for one check ('shown'). It names the code
 * it was recorded on; `current` says whether that is the code the slice is at now.
 */
export const sliceEvidenceSchema = z.object({
  id: z.number(),
  /** The check it is for; null for the slice as a whole. */
  checkId: z.string().nullable(),
  kind: z.enum(['tests', 'review', 'shown']),
  result: z.enum(['passed', 'failed', 'unknown']),
  /** What was shown, in a line; for a ruling, the engine's short reason when it is not met. */
  text: z.string(),
  files: z.array(z.string()),
  stamp: z.string().nullable(),
  by: z.string(),
  at: z.number(),
  current: z.boolean(),
});
export type SliceEvidence = z.infer<typeof sliceEvidenceSchema>;

/** The code of a slice put up at one commit, each time its build was approved: R1, R2… */
export const sliceRevisionSchema = z.object({
  n: z.number(),
  commit: z.string().nullable(),
  at: z.number(),
  /** How its checks stood when it was put up. */
  met: z.number(),
  total: z.number(),
  /** The latest, on the code the slice is at now. */
  current: z.boolean(),
  /** The owner's own review of this revision's outcome: approved, changes asked for (with their words), or none. */
  outcome: z.enum(['approved', 'changes']).nullable().optional(),
  outcomeAt: z.number().nullable().optional(),
  outcomeText: z.string().nullable().optional(),
});
export type SliceRevision = z.infer<typeof sliceRevisionSchema>;

/**
 * The standing milestone for changes asked for in a chat that belong to no planned one (stage 2 decision 2): made
 * the first time it is needed, first on the roadmap. Shown with the tag "Side".
 */
export const SIDE_REQUESTS = { id: 'side-requests', title: 'Side Requests', tag: 'Side' } as const;

/**
 * When the owner reviews an outcome before it goes into the project: 'never' (auto, the default) or 'slice' (each
 * slice). 'milestone' is an older value, read as 'slice': since stage 2 a milestone is a group of slices, with no
 * merge of its own to review (decision 7).
 */
export const OUTCOME_REVIEWS = ['never', 'slice', 'milestone'] as const;
export type OutcomeReview = (typeof OUTCOME_REVIEWS)[number];

/** The phases of a slice, and the only words for where it is. A slice with no record is in Plan. */
export const PHASE_WORD: Record<SliceState | 'planned', string> = { planned: 'Plan', building: 'Build', checking: 'Test', reviewing: 'Check', awaiting: 'Your Review', merging: 'Merging', done: 'Done', failed: 'Failed', stopped: 'Stopped' };

/** The one status line of a slice, the same wherever it is shown: "Failed · the tests still fail after 3 tries". */
export function sliceLine(view: Pick<SliceView, 'state' | 'detail' | 'reason'> | null | undefined): string {
  if (!view) {
    return PHASE_WORD.planned;
  }
  const more = view.state === 'failed' ? (view.reason ?? '') : view.detail;
  return more ? `${PHASE_WORD[view.state]} · ${more}` : PHASE_WORD[view.state];
}

/**
 * One knowledge topic given to one agent that worked on a slice: who (and what it was doing), which topic, whether
 * in full or only its contents page, when, and how large. From the engine's record of what was delivered.
 */
export const sliceKnowledgeSchema = z.object({
  sessionId: z.string(),
  agent: z.string(),
  /** What the agent was doing: in charge of the build (its chat), or given a task to build, check, review or help. */
  role: z.enum(['lead', 'build', 'check', 'review', 'other']),
  /** The task it was given, by title. Null for the agent in charge. */
  task: z.string().nullable(),
  runId: z.string(),
  /** Given during the build the slice is at now (false: an earlier build of it). */
  current: z.boolean(),
  topic: z.string(),
  /** The whole topic; false when only its contents page was given, for the agent to read what it needs. */
  full: z.boolean(),
  hash: z.string(),
  at: z.number(),
  characters: z.number(),
  /** Times the agent asked for it again unchanged and was not sent it a second time. */
  notResent: z.number(),
  /** The topic's title, and whether it is still in the project's knowledge (so it can be opened). Added by the host. */
  title: z.string().optional(),
  known: z.boolean().optional(),
});
export type SliceKnowledge = z.infer<typeof sliceKnowledgeSchema>;
