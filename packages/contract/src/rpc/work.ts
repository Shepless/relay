import { anyOf, array, boolean, discriminated, literal, nullable, number, object, oneOf, optional, record, string } from '../schema';
import { name, procedure, sessionId } from './common';

const key = object({ source: name, namespace: string(), remoteId: name });
const row = object({
  key, title: string(), open: boolean(), progress: oneOf(['not_started', 'in_progress', 'done']), updatedAt: nullable(string()),
});
const detail = object({ row, body: string(), rev: string() });
/** Why a source could not answer: only the failures a screen shows differently. */
const fault = object({ code: oneOf(['offline', 'signed_out', 'not_found', 'conflict', 'unsupported']), message: string() });
/** What a start made: the link from the backlog item to the work, and whether this request had already been served. */
const started = object({ linkId: string(), kind: string(), sliceId: nullable(string()), sessionId: nullable(string()), milestoneId: nullable(string()), repeated: boolean() });
const request = { key, requestId: name, previewDigest: optional(string()) };
/** A plan's slices as `slice save_batch` takes them; the engine checks each one in full. */
const sliceDraft = record(anyOf(nullable(string()), array(string())));

export const WORK_PROCEDURES = {
  /** The backlog the project's Work source serves: one page of its open items (`list`, with what the source can do), or one item in full (`read`). Browsing never writes. */
  'work.get': procedure(
    discriminated(
      'op',
      object({ op: literal('list'), cursor: optional(nullable(string())), limit: optional(number({ integer: true, min: 1, max: 100 })) }),
      object({ op: literal('read'), key }),
    ),
    discriminated(
      'op',
      object({ op: literal('list'), canEdit: boolean(), rows: array(row), next: nullable(string()) }),
      object({ op: literal('read'), detail }),
      object({ op: literal('fault'), fault }),
    ),
  ),
  /**
   * Changes the backlog or starts work from an item. `create` and `edit` need a source that can edit (`edit` is refused with
   * a `conflict` if the item changed since `rev` was read). `quick`, `plan` and `pair` start a Quick task, a Build Plan or a
   * pairing chat in its own workspace from the item; one `requestId` is one start, so a repeat answers the work already made.
   */
  'work.act': procedure(
    discriminated(
      'op',
      object({ op: literal('create'), title: name, body: optional(string()) }),
      object({ op: literal('edit'), key, title: name, body: string(), rev: string() }),
      object({ op: literal('quick'), ...request, intent: name, title: optional(name), fileHints: optional(array(name)) }),
      object({ op: literal('plan'), ...request, milestoneTitle: name, goal: optional(string()), slices: array(sliceDraft) }),
      object({ op: literal('pair'), ...request, sessionId }),
    ),
    discriminated(
      'op',
      object({ op: literal('saved'), detail }),
      object({ op: literal('started'), started }),
      object({ op: literal('fault'), fault }),
    ),
  ),
} as const;
