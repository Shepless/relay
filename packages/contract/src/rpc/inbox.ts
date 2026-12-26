import { array, nullable, object, oneOf, optional, string, type Infer } from '../schema';
import { count, name, runId, sessionId, sliceId, timestamp } from './common';

/**
 * One thing in a project's Inbox, projected from the table that owns it. `(kind, entityId)` identifies it and
 * `occurrence` its current version: what the owner read, snoozed or finished holds only for that occurrence. `kind` is
 * open on purpose, so a new source needs no contract change to be listed.
 */
const inboxItem = object({
  kind: name, entityId: name, occurrence: name,
  bucket: oneOf(['needs_you', 'ready_to_land', 'activity']),
  /** Plain words, never Markdown. */
  title: string(), subtitle: string(), occurredAt: timestamp, readAt: nullable(timestamp),
  /** Where opening it leads; each present only for an item that has one. */
  sessionId: optional(sessionId), sliceId: optional(sliceId), runId: optional(runId), releaseId: optional(name),
});

/**
 * The project's Inbox: the newest of each source, without what is snoozed or done, `needs_you` first and newest first
 * within a bucket. The counts cover the listed items only.
 */
export const projectInbox = object({
  items: array(inboxItem),
  counts: object({ needs: count, ready: count, unread: count }),
});

export type InboxItem = Infer<typeof inboxItem>;
export type ProjectInbox = Infer<typeof projectInbox>;
