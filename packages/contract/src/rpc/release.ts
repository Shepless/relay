import { array, boolean, discriminated, literal, nullable, number, object, oneOf, optional, record, string } from '../schema';
import { count, done, lifecycleState, milestoneId, name, none, procedure, sessionId, sliceId, timestamp } from './common';

const deliveryMode = oneOf(['direct', 'pull_request', 'milestone_branch']);
const prMergeMode = oneOf(['manual', 'auto']);
const milestoneMergeMode = oneOf(['direct', 'pull_request']);
const releasePolicy = oneOf(['manual', 'auto_on_milestone']);

/**
 * How the project delivers and releases: the branch work lands on, how it gets there (straight onto it, one pull request
 * per slice, or a branch per milestone), whether GitHub merges pull requests itself, how a milestone branch lands, and
 * whether a release is cut once a milestone is done. `byItself` and `pullRequests` are the older names of the release
 * policy being `auto_on_milestone` and the delivery mode being `pull_request`; both are always answered.
 */
const releaseSettings = object({
  targetBranch: optional(name),
  deliveryMode: optional(deliveryMode),
  prMergeMode: optional(prMergeMode),
  milestoneMergeMode: optional(milestoneMergeMode),
  releasePolicy: optional(releasePolicy),
  /** Push work to `origin` as soon as it lands locally; on unless turned off. */
  autoPush: optional(boolean()),
  byItself: optional(boolean()),
  pullRequests: optional(boolean()),
});

/** Where the repository stands against the settings: its checked-out branch, and whether the GitHub CLI can open pull requests. */
const deliveryStatus = object({
  checkoutBranch: nullable(string()),
  checkoutMatchesTarget: boolean(),
  github: object({ connected: boolean(), repo: nullable(string()), reason: nullable(string()) }),
});

/** Where a release stands: being prepared, shipping, waiting for the owner's go, held back, or out. */
const releaseState = oneOf(['pending', 'running', 'awaiting_gate', 'held', 'released']);
const releaseStep = object({
  name, type: name, status: oneOf(['pending', 'running', 'succeeded', 'failed', 'waiting']),
  /** When the step's latest attempt began. */
  startedAt: optional(nullable(timestamp)),
});

/** Who wrote a release's notes: the release-notes model, Relay's own fallback text, or the owner (whose edit is kept). */
const notesSource = oneOf(['agent', 'deterministic', 'owner']);

/** Why an image is, or is not, in a release's publish: its policy's verdict, a probe that failed, or the owner's own toggle. */
const PUBLISH_PLAN_REASONS = ['primary', 'always', 'watch_paths_changed', 'no_prior_release', 'missing_on_registry', 'unchanged', 'already_published', 'manual', 'probe_failed'] as const;
const publishPlanReason = oneOf([...PUBLISH_PLAN_REASONS, 'owner_override']);

/** What the gate shows of one image a release may push: the primary one (locked in) or a companion (the owner may toggle it). */
const publishPlanItem = object({
  /** `primary`, or the companion's id. */
  id: name,
  label: name,
  image: name,
  tags: array(name),
  included: boolean(),
  defaultIncluded: boolean(),
  reason: publishPlanReason,
  /** The reason the policy gave, which an owner toggle back to the default restores. */
  defaultReason: oneOf(PUBLISH_PLAN_REASONS),
  locked: boolean(),
  hasVerify: boolean(),
  verifyCommand: optional(name),
  unwatchedSources: optional(array(string(1))),
  /** Per-companion baseline commit (last shipped release where this companion was pushed, or pre-companion release). */
  baseCommitId: optional(nullable(string())),
  /** True when the companion's source changed since its last push and its target tag already exists on the registry. */
  overwritesExistingTag: optional(boolean()),
  probeStatus: oneOf(['exists', 'missing', 'error', 'skipped']),
  probeError: nullable(string()),
});

/** Which images a release will push, as the gate computed them (`computedAt`) over the commits since the last shipped release. */
const publishPlan = object({ computedAt: timestamp, baseCommitId: nullable(string()), headCommitId: name, items: array(publishPlanItem) });

/** An image a release pushed, or left out, as it shipped. */
const publishedImage = object({
  id: name,
  label: name,
  image: name,
  tags: array(name),
  status: oneOf(['pushed', 'skipped']),
  reason: publishPlanReason,
  digest: nullable(string()),
  verified: boolean(),
});

/** A milestone a release carries slices of; `released` once all its slices are out. */
const releaseMilestone = object({ milestoneId, code: nullable(name), title: string(), sliceCount: count, released: boolean() });

/** The slices ready for the next train (completed, on no release), and their milestones; a standalone quick task has a null milestone. */
const releaseTrain = object({
  targetBranch: nullable(name),
  slices: array(object({ sliceId, milestoneId: nullable(milestoneId), milestoneCode: nullable(name), milestoneTitle: nullable(string()), title: string(), commitId: nullable(string()) })),
  milestones: array(object({ milestoneId, code: nullable(name), title: string(), readyCount: count, totalCount: count, complete: boolean() })),
});

/** Releases: cutting a train, the owner's go (or dismissing, aborting or retrying a release), release notes, the release settings, and pull requests. */
export const RELEASE_PROCEDURES = {
  /** Answers release `releaseId` (or, for older callers, the open release of `milestoneId`); one of the two is needed. `abort` waits until the release's work has stopped.
   * `set_images` toggles companion images in the release's publish plan (`imageOverrides`: companion id to include or not; the primary image stays in) and `reprobe` asks the registry again what it holds; both run at once and, like `go` with `imageOverrides`, only while the release has not reached git. */
  'release.decide': procedure(
    object({ releaseId: optional(name), milestoneId: optional(milestoneId), decision: oneOf(['go', 'notYet', 'dismiss', 'abort', 'retry', 'set_images', 'reprobe']), note: optional(string()),
      imageOverrides: optional(record(boolean())) }),
    done,
  ),
  /** Cuts a train: a release of every slice ready now, whichever its milestone. */
  'release.cut': procedure(object({ title: optional(name), version: optional(name) }), object({ releaseId: name })),
  /** The owner's own release notes, kept over what later steps write. */
  'release.editNotes': procedure(object({ releaseId: name, notes: string() }), done),
  /** The owner's choice of version (`1.0.0` or `v1.0.0`) for an open release not yet publishing; later steps keep it. Refused when another release or tag has it. */
  'release.setVersion': procedure(object({ releaseId: name, version: name }), done),
  /** Lands a milestone's own branch on the target branch (directly, or as one combined pull request); `mode` defaults to the project's setting. */
  'release.landMilestone': procedure(
    object({ milestoneId, mode: optional(milestoneMergeMode), async: optional(boolean()), leadSessionId: optional(sessionId) }),
    object({ mode: milestoneMergeMode, prUrl: nullable(name), prNumber: nullable(count), started: optional(boolean()), alreadyMerged: optional(boolean()),
      /** Set when the landing is done locally but could not be pushed to `origin`. */
      warning: optional(string()) }),
  ),
  /** The prepared and shipped releases, newest first; `releaseId` is not a UUID, as migrated v2 ids are like `rel-1`. */
  'release.list': procedure(
    none,
    object({
      /** What the next train would carry; absent where the view has none to say. */
      train: optional(releaseTrain),
      releases: array(
        object({
          releaseId: name,
          /** Null for a train, which may span several milestones (see `milestones`). */
          milestoneId: nullable(milestoneId),
          milestoneCode: nullable(name),
          milestoneTitle: string(),
          version: nullable(name),
          /** The latest tagged or shipped version when the release was prepared (`v0.0.0` with none): what a patch, minor or major bump raises. */
          baseVersion: optional(nullable(name)),
          /** The version the notes were drafted for, which they may name; absent on older releases. */
          notesVersion: optional(name),
          state: releaseState,
          notes: string(),
          notYet: boolean(),
          notYetNote: nullable(string()),
          steps: array(releaseStep),
          /** Why the release's latest failed step failed: the reason a held release is held. */
          lastError: optional(nullable(string())),
          /** Which publish phase a registry release is in or stopped at: building the images, verifying them, tagging in git, or pushing. */
          publishPhase: optional(nullable(oneOf(['build', 'verify', 'git', 'push']))),
          /** What exactly the publish is doing now, e.g. which image is being pushed. */
          publishDetail: optional(nullable(string())),
          /** Which images the release will push, while it waits at its gate: absent for a release with no companion images. */
          publishPlan: optional(nullable(publishPlan)),
          /** Present (true) while a release at its gate or held may push companion images that no plan covers: a recipe saved or reset since dropped it, and a probe brings it back. */
          imagesUnchecked: optional(boolean()),
          /** The images the release pushed or left out, once it ships. */
          publishedImages: optional(nullable(array(publishedImage))),
          /** The commit the release was cut from, once one is recorded. */
          commitId: nullable(string()),
          notesSource: optional(nullable(notesSource)),
          notesModel: optional(nullable(string())),
          sliceCount: optional(count),
          milestones: optional(array(releaseMilestone)),
          /** The standalone quick tasks the release carries, which belong to no milestone. */
          quickTasks: optional(array(object({ sliceId, title: string(), state: lifecycleState, workflowSlug: name }))),
          releasedAt: nullable(timestamp),
          updatedAt: timestamp,
        }),
      ),
    }),
  ),
  'release.settings': procedure(
    discriminated('op', object({ op: literal('get') }), object({ op: literal('set'), changes: releaseSettings })),
    object({ settings: releaseSettings, status: optional(deliveryStatus) }),
  ),
  'release.pullRequests': procedure(
    /** `limit`: how many open pull requests to list, newest first; a full answer may have more behind it. */
    object({ limit: optional(number({ integer: true, min: 1 })) }),
    object({
      canOpen: boolean(),
      reason: nullable(string()),
      repo: optional(nullable(string())),
      open: array(object({ number: count, title: string(), url: name, headBranch: optional(name) })),
    }),
  ),
} as const;
