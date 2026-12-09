import { array, boolean, discriminated, literal, nullable, object, oneOf, optional, string } from '../schema';
import { count, done, lifecycleState, milestoneId, name, procedure, sliceHold, sliceId, sliceOrMilestone, timestamp } from './common';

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
          slices: array(
            object({
              sliceId,
              title: string(),
              state: lifecycleState,
              hold: nullable(sliceHold),
              nextRetryAt: nullable(timestamp),
              currentStep: nullable(name),
              workflowSlug: name,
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
  'roadmap.item': procedure(sliceOrMilestone, object({ title: string(), plan: string() })),
  'roadmap.remove': procedure(sliceOrMilestone, done),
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
