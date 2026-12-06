import { array, boolean, discriminated, literal, nullable, object, oneOf, optional, string } from '../schema';
import { count, done, milestoneId, name, none, procedure } from './common';

/** How the project is released: by itself once a milestone is done, and whether through pull requests. */
const releaseSettings = object({ byItself: optional(boolean()), pullRequests: optional(boolean()) });

/** Releases: the owner's go, the release recipe and settings, and pull requests. */
export const RELEASE_PROCEDURES = {
  'release.decide': procedure(object({ milestoneId, decision: oneOf(['go', 'notYet']), note: optional(string()) }), done),
  'release.recipe': procedure(
    discriminated('op', object({ op: literal('get') }), object({ op: literal('save'), recipe: name })),
    object({ recipe: nullable(string()) }),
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
