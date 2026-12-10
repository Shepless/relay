import { array, boolean, discriminated, literal, nullable, object, oneOf, optional, string } from '../schema';
import { attachmentNote, count, done, lifecycleState, limit, milestoneId, name, procedure, recordAttachment, recordPath, sliceHold, sliceId, sliceOrMilestone, timestamp, toMilestone, toSlice } from './common';

/**
 * A live milestone or slice named exactly: its id, its code (a milestone's own, a slice's `<milestone code>/<NN>` by its
 * place in the milestone; null under a milestone without one) and title. What the `@` picker offers and a message keeps.
 */
export const mentionCandidate = discriminated(
  'kind',
  object({ kind: literal('milestone'), milestoneId, code: nullable(name), title: string() }),
  object({ kind: literal('slice'), sliceId, milestoneId, code: nullable(name), title: string() }),
);

/** The roadmap as a plan: milestones, slices, their plans and set-up. */
export const ROADMAP_PROCEDURES = {
  /**
   * The plan: unarchived milestones in roadmap order (`active`, the default), archived ones only, newest archived first
   * (`only`), or both, the archived after the rest (`all`).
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
          slices: array(
            object({
              sliceId,
              title: string(),
              state: lifecycleState,
              hold: nullable(sliceHold),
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
              /** Its place in the build queue while it is queued. */
              queuedSeq: optional(nullable(count)),
            }),
          ),
        }),
      ),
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
  'roadmap.answers': procedure(
    discriminated('op', object({ op: literal('list') }), object({ op: literal('remove'), id: name })),
    object({ answers: array(object({ id: name, question: string(), answer: string(), at: timestamp })) }),
  ),
  'roadmap.setup': procedure(
    discriminated(
      'op',
      object({ op: literal('get') }),
      object({ op: literal('fix'), item: name }),
      object({ op: literal('hide'), item: name }),
      object({ op: literal('setCheck'), command: name }),
      object({ op: literal('setUpTests') }),
      object({ op: literal('note'), noteId: name, action: name }),
    ),
    object({ items: array(object({ id: name, title: string(), done: boolean(), hidden: boolean() })) }),
  ),
  /** The project's house rules; `set` with `""` clears them. `importedFromV2At`: when they were last imported from v2, if ever. */
  'roadmap.rules': procedure(
    discriminated('op', object({ op: literal('get') }), object({ op: literal('set'), content: string() })),
    object({ content: string(), importedFromV2At: optional(nullable(timestamp)) }),
  ),
  'roadmap.sliceFollowUp': procedure(object({ sliceId, note: name }), object({ sliceId })),
  'roadmap.tick': procedure(object({ sliceId, task: count, done: boolean() }), done),
} as const;
