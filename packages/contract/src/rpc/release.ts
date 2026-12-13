import { array, boolean, discriminated, literal, nullable, object, oneOf, optional, string } from '../schema';
import { count, done, milestoneId, name, none, procedure, timestamp } from './common';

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
const releaseStep = object({ name, type: name, status: oneOf(['pending', 'running', 'succeeded', 'failed', 'waiting']) });

/** Releases: the owner's go (or dismissing a prepared release), the release settings, and pull requests. */
export const RELEASE_PROCEDURES = {
  'release.decide': procedure(object({ milestoneId, decision: oneOf(['go', 'notYet', 'dismiss']), note: optional(string()) }), done),
  /** The prepared and shipped releases, newest first; `releaseId` is not a UUID, as migrated v2 ids are like `rel-1`. */
  'release.list': procedure(
    none,
    object({
      releases: array(
        object({
          releaseId: name,
          milestoneId,
          milestoneCode: nullable(name),
          milestoneTitle: string(),
          version: nullable(name),
          state: releaseState,
          notes: string(),
          notYet: boolean(),
          notYetNote: nullable(string()),
          steps: array(releaseStep),
          /** Why the release's latest failed step failed: the reason a held release is held. */
          lastError: optional(nullable(string())),
          /** Which publish phase a registry release is in or stopped at: building the image, tagging in git, or pushing. */
          publishPhase: optional(nullable(oneOf(['build', 'git', 'push']))),
          /** The commit the release was cut from, once one is recorded. */
          commitId: nullable(string()),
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
    none,
    object({
      canOpen: boolean(),
      reason: nullable(string()),
      repo: optional(nullable(string())),
      open: array(object({ number: count, title: string(), url: name, headBranch: optional(name) })),
    }),
  ),
} as const;
