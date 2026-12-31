import { GLOBAL_PROCEDURES } from './global';
import { ENGINEERING_LIMITS, engineeringStandards, subsystemOwners } from '../engineering';
import { limited } from '../environment';
import { anyOf, array, boolean, discriminated, literal, nullable, number, object, oneOf, optional, refine, string, type Schema } from '../schema';
import { attachmentNote, count, done, lifecycleState, limit, milestoneId, name, procedure, recordAttachment, recordPath, signOffDetail, sliceHold, sliceId, sliceOrMilestone, timestamp, toMilestone, toSlice, workKey } from './common';

const ownerCursor = refine(name, value => /^[a-f0-9]{64}:[1-9]\d{0,14}$/.test(value) ? null : 'Invalid owner cursor');

const ownerProposal = {
  expectedRev: count, rows: subsystemOwners,
  base: refine(name, value => /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(value) ? null : 'Expected a full target commit'),
};
const ownerPage = { cursor: optional(ownerCursor), limit: optional(number({ integer: true, min: 1, max: 200 })) };
const ownerSite = { path: name, pattern: name, line: limit, column: limit };
const siteTotals = { total: count, snapshot: name, nextCursor: nullable(ownerCursor) };
const missingPaths = limited(object({ job: name, path: name }),
  ENGINEERING_LIMITS.owners * (ENGINEERING_LIMITS.paths + ENGINEERING_LIMITS.pureRoots));
const observation = { pattern: name, current: count };

// Validate the saved definitions with the same limits as drafts, excluding server observations.
function countedOwners<T extends { pattern: string }>(rule: Schema<T>) {
  return refine(limited(object({
    id: name, job: name, paths: array(name), protectedPatterns: array(name),
    pureRoots: array(object({ path: name, forbiddenPatterns: array(name) })),
    counts: limited(rule, ENGINEERING_LIMITS.patterns),
  }), ENGINEERING_LIMITS.owners), rows => {
    const owners = [];
    for (const { counts, ...row } of rows) {
      if (counts.length !== row.protectedPatterns.length || counts.some(({ pattern }, i) => pattern !== row.protectedPatterns[i])) {
        return 'Expected one count per protected pattern in order';
      }
      owners.push(row);
    }
    const definitions = subsystemOwners.safeParse(owners);
    return definitions.ok ? null : definitions.issues[0]!.message;
  });
}

/**
 * A live milestone or slice named exactly: its id, its code (a milestone's own, a slice's `<milestone code>/<NN>` by its
 * place in the milestone; null under a milestone without one) and title. What the `@` picker offers and a message keeps.
 */
export const mentionCandidate = discriminated(
  'kind',
  object({ kind: literal('milestone'), milestoneId, code: nullable(name), title: string() }),
  /** `milestoneId` and `code` are null for a standalone quick task. */
  object({ kind: literal('slice'), sliceId, milestoneId: nullable(milestoneId), code: nullable(name), title: string() }),
);

/** Where a pull request Relay raised stands. */
export const prState = oneOf(['open', 'merged', 'closed']);

export const savedPullRequest = {
  prNumber: optional(nullable(count)),
  prUrl: optional(nullable(name)),
  prState: optional(nullable(prState)),
};
export const slicePullRequest = {
  ...savedPullRequest,
  /** The target of a fix, even before the slice pushes to it. */
  relatedPrNumber: optional(count),
};

/** A slice as the plan shows it. */
const planSlice = object({
  sliceId,
  title: string(),
  state: lifecycleState,
  hold: nullable(sliceHold), holdDetail: optional(signOffDetail),
  nextRetryAt: nullable(timestamp),
  currentStep: nullable(name),
  workflowSlug: name,
  /** The release that shipped it; null until one has. */
  releaseId: nullable(name),
  deps: array(sliceId),
  /** The plan's outcome as one line (`readPlan`'s `outcomeLine`). */
  outcome: optional(string()),
  checks: optional(object({ met: count, total: count })),
  tasks: optional(object({ done: count, total: count })),
  updatedAt: optional(timestamp),
  /** When the slice was archived: set only on an archived one. */
  archivedAt: optional(timestamp),
  /** Its place in the build queue while it is queued. */
  queuedSeq: optional(nullable(count)),
  /** The branch and pull request it was delivered by, and the branch it landed on, once it has. */
  deliveryBranch: optional(nullable(name)),
  ...slicePullRequest,
  landedBranch: optional(nullable(name)),
});

/** The roadmap as a plan: milestones, slices, their plans and set-up. */
export const ROADMAP_PROCEDURES = {
  /**
   * The plan: unarchived milestones in roadmap order (`active`, the default), archived ones only, newest archived first
   * (`only`), or both, the archived after the rest (`all`).
   * An archived read also answers the archived slices of live milestones and archived quick tasks, each in its own list.
   */
  'roadmap.get': procedure(
    object({ archived: optional(oneOf(['active', 'only', 'all'])) }),
    object({
      milestones: array(
        object({
          milestoneId,
          code: nullable(name),
          title: string(),
          purpose: string(),
          /** Derived from its slices: none started is `scoped`, all released is `shipped`, anything between is `active`. */
          status: oneOf(['scoped', 'active', 'shipped']),
          /** When the milestone was archived: set only on an archived one, which only an `only` or `all` read answers. */
          archivedAt: optional(timestamp),
          /** Records attached to the milestone (each reaches all its slices), in path order; absent when it has none. */
          attachments: optional(array(recordAttachment)),
          /** The milestone's own branch and the combined pull request that lands it, in a milestone-branch delivery. */
          branchName: optional(nullable(name)),
          ...savedPullRequest,
          landingResult: optional(object({
            status: oneOf(['succeeded', 'failed', 'interrupted']),
            message: string(1),
            finishedAt: timestamp,
          })),
          /** The backlog item this Build Plan was started from; absent when it was planned directly. */
          ticket: optional(workKey),
          slices: array(planSlice),
        }),
      ),
      /** Archived slices of live milestones (an archived milestone keeps its own), newest archived first: answered only by an `only` or `all` read. */
      archivedSlices: optional(array(object({ ...planSlice.shape, milestoneId }))),
      /** Archived standalone quick tasks, newest archived first: answered only by an `only` or `all` read. */
      archivedQuickTasks: optional(array(planSlice)),
    }),
  ),
  /**
   * Live (unarchived) milestones and slices whose code starts with `query` or whose title holds it, code matches first,
   * then roadmap order; at most `limit` (20 by default and at most) of them. Plans are never read.
   */
  'roadmap.search': procedure(object({ query: string(), limit: optional(limit) }), object({ candidates: array(mentionCandidate) })),
  'roadmap.item': procedure(sliceOrMilestone, object({ title: string(), plan: string() })),
  'roadmap.remove': procedure(sliceOrMilestone, done),
  /**
   * Promotes a standalone quick task into a new milestone (`milestoneTitle`, else the task's title) as its first slice, keeping
   * its id, history and attachments; it stays out of "Build ready" until planned. A queued, active or held task is refused
   * unless `stopIfActive`, which stops it and removes its worktree first. `revision` is the slice's.
   */
  'roadmap.promote': procedure(
    object({ sliceId, revision: count, milestoneTitle: optional(name), stopIfActive: optional(boolean()) }),
    object({ milestoneId, sliceId, revision: count }),
  ),
  /**
   * Attaches kept record `path` (one that exists in the project's `records/`) to a slice or milestone with `note`, or
   * replaces the note of the one already attached there. A milestone's attachments reach each of its slices.
   */
  'roadmap.attach': procedure(
    discriminated(
      'target',
      object({ ...toSlice.shape, path: recordPath, note: optional(attachmentNote) }),
      object({ ...toMilestone.shape, path: recordPath, note: optional(attachmentNote) }),
    ),
    done,
  ),
  /** Detaches record `path` from a slice or milestone; its file need no longer exist. */
  'roadmap.detach': procedure(discriminated('target', object({ ...toSlice.shape, path: recordPath }), object({ ...toMilestone.shape, path: recordPath })), done),
  /** Archives a milestone (refused while a slice of it is queued or active or a release of it is open), or brings it back. */
  'roadmap.archiveMilestone': procedure(object({ milestoneId, archived: boolean() }), done),
  /**
   * Archives a slice or standalone quick task (refused while it is queued or active or in an open release; a queued or
   * active one is stopped first with `stopIfActive`), or brings it back. Its history stays; its dependencies are dropped.
   */
  'roadmap.archiveSlice': procedure(object({ sliceId, archived: boolean(), stopIfActive: optional(boolean()) }), done),
  'roadmap.rules': procedure(
    discriminated('op',
      object({ op: literal('standards') }),
      object({ op: literal('saveStandards'), expectedRev: count, rows: engineeringStandards }),
      object({ op: literal('owners') }),
      object({ op: literal('draftOwners') }),
      object({ op: literal('saveOwners'), ...ownerProposal }),
      object({ op: literal('previewOwners'), ...ownerProposal, ...ownerPage }),
      object({ op: literal('lookupOwner'), id: refine(name, id => id.length <= 64 ? null : 'Invalid owner ID'), ...ownerPage }),
    ),
    anyOf(
      GLOBAL_PROCEDURES['global.rules'].output,
      object({
        paths: limited(name, ENGINEERING_LIMITS.paths),
        sites: limited(object(ownerSite), 200), ...siteTotals,
      }),
      object({ configured: boolean(), rev: count, base: nullable(name),
        rows: countedOwners(object({ ...observation, ceiling: count })), missing: optional(missingPaths) }),
      object({ ...ownerProposal, rows: countedOwners(object(observation)), missing: missingPaths,
        impacted: object({ sites: limited(object({ id: name, ...ownerSite }), 200), ...siteTotals }) }),
      refine(object({ hasCode: nullable(boolean()), rows: subsystemOwners, error: optional(name) }), draft =>
        (draft.hasCode === null) === (draft.error !== undefined) && (draft.hasCode || !draft.rows.length)
          ? null : 'Only successful scans can propose owners and only failed scans carry errors'),
    ),
  ),
  'roadmap.tick': procedure(object({ sliceId, task: count, done: boolean() }), done),
} as const;
