import { array, boolean, discriminated, literal, object, string } from '../schema';
import { count, done, holdKind, lifecycleState, milestoneId, name, none, procedure, sliceId, sliceOrMilestone, timestamp } from './common';

/** The roadmap as a plan: milestones, slices, their plans and set-up. */
export const ROADMAP_PROCEDURES = {
  'roadmap.get': procedure(
    none,
    object({
      milestones: array(
        object({ milestoneId, title: string(), slices: array(object({ sliceId, title: string(), state: lifecycleState, holdKind })) }),
      ),
    }),
  ),
  'roadmap.item': procedure(sliceOrMilestone, object({ title: string(), plan: string() })),
  'roadmap.remove': procedure(sliceOrMilestone, done),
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
  'roadmap.sliceFollowUp': procedure(object({ sliceId, note: name }), object({ sliceId })),
  'roadmap.tick': procedure(object({ sliceId, task: count, done: boolean() }), done),
} as const;
