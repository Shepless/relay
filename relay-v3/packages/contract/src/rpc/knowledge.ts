import { array, boolean, discriminated, literal, object, oneOf, optional, string } from '../schema';
import { done, name, none, procedure, sliceId, timestamp } from './common';

/** Knowledge packs, their files and proposals. */
export const KNOWLEDGE_PROCEDURES = {
  'knowledge.list': procedure(
    object({ sliceId: optional(sliceId) }),
    object({ packs: array(object({ pack: name, title: string(), standing: oneOf(['fresh', 'stale', 'missing']), files: array(name) })) }),
  ),
  'knowledge.read': procedure(object({ pack: name, file: optional(name) }), object({ pack: name, text: string(), links: array(name) })),
  'knowledge.save': procedure(
    discriminated(
      'op',
      object({ op: literal('pack'), pack: name, title: string(), everyone: optional(boolean()) }),
      object({ op: literal('file'), pack: name, file: name, content: string() }),
    ),
    done,
  ),
  'knowledge.remove': procedure(object({ pack: name, file: optional(name) }), done),
  'knowledge.proposals': procedure(none, object({ proposals: array(object({ id: name, pack: name, summary: string(), at: timestamp })) })),
  'knowledge.resolveProposal': procedure(object({ id: name, accept: boolean() }), done),
  'knowledge.upkeep': procedure(
    discriminated('op', object({ op: literal('check'), pack: optional(name) }), object({ op: literal('refresh'), pack: optional(name) })),
    done,
  ),
} as const;
