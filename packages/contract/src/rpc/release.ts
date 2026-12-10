import { array, boolean, discriminated, literal, nullable, object, oneOf, optional, string } from '../schema';
import { count, done, milestoneId, name, none, procedure, timestamp } from './common';

/** How the project is released: by itself once a milestone is done, and whether through pull requests. */
const releaseSettings = object({ byItself: optional(boolean()), pullRequests: optional(boolean()) });

/**
 * How a milestone is shipped: nothing beyond the merge, a git tag, a command, or an image pushed to a registry. Each
 * kind carries exactly the fields it needs, so a recipe missing one is refused at the boundary.
 */
const releaseRecipe = discriminated(
  'kind',
  object({ kind: literal('none') }),
  object({ kind: literal('tag') }),
  object({ kind: literal('command'), command: name }),
  object({ kind: literal('registry'), registry: name, image: name, dockerfile: optional(name), context: optional(name) }),
);

/** Where a release stands: being prepared, shipping, waiting for the owner's go, held back, or out. */
const releaseState = oneOf(['pending', 'running', 'awaiting_gate', 'held', 'released']);
const releaseStep = object({ name, type: name, status: oneOf(['pending', 'running', 'succeeded', 'failed', 'waiting']) });

/** Releases: the owner's go (or dismissing a prepared release), the release recipe and settings, and pull requests. */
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
  'release.recipe': procedure(
    discriminated('op', object({ op: literal('get') }), object({ op: literal('save'), recipe: releaseRecipe })),
    object({
      recipe: releaseRecipe,
      /** Whether `recipe` is the owner's saved one or what the repository suggests while none is saved. */
      source: optional(oneOf(['saved', 'detected'])),
      /** Why `recipe` cannot ship as it stands (unreadable stored recipe, a missing Dockerfile or build context); null when nothing is wrong. */
      problem: optional(nullable(string())),
    }),
  ),
  'release.settings': procedure(
    discriminated('op', object({ op: literal('get') }), object({ op: literal('set'), changes: releaseSettings })),
    object({ settings: releaseSettings }),
  ),
  'release.pullRequests': procedure(
    none,
    object({ canOpen: boolean(), reason: nullable(string()), open: array(object({ number: count, title: string(), url: name })) }),
  ),
} as const;
