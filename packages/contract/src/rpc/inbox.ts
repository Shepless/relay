import { array, boolean, nullable, object, oneOf, optional, refine, string, type Infer } from '../schema';
import { count, name, runId, sessionId, sliceId, timestamp } from './common';

/**
 * One thing in a project's Inbox, projected from the table that owns it. `(kind, entityId)` identifies it and
 * `occurrence` its current version: what the owner read, snoozed or finished holds only for that occurrence. `kind` is
 * open on purpose, so a new source needs no contract change to be listed.
 */
const itemFields = {
  kind: name, entityId: name, occurrence: name,
  bucket: oneOf(['needs_you', 'ready_to_land', 'activity']),
  /** Plain words, never Markdown. */
  title: string(), subtitle: string(), occurredAt: timestamp, readAt: nullable(timestamp),
  /** Where opening it leads; each present only for an item that has one. */
  sessionId: optional(sessionId), sliceId: optional(sliceId), runId: optional(runId), releaseId: optional(name),
};
const inboxItem = object(itemFields);
const inboxCounts = object({ needs: count, ready: count, unread: count });

/** Where the read of one source stopped: the place its next page starts after. */
export const inboxCursor = object({
  source: oneOf(['question', 'slice', 'parkedPlaybook', 'failedPlaybook', 'release', 'train', 'completion', 'chat', 'trigger', 'checks', 'archived', 'snoozed']),
  at: timestamp, id: name,
});

/**
 * The project's Inbox: the newest of each source, without what is snoozed or done, `needs_you` first and newest first
 * within a bucket. An approval card asking about a held build, a parked playbook or a waiting release stands for it, so
 * the two are one item. `more` names each source not read to its end: it may hold older items, which the `inbox` view
 * lists given that entry as `after`. The counts cover the listed items only, so they are a minimum while `more` has any.
 * `done` (newest first) is what the owner marked done, which can be brought back, and the cards they answered; `snoozed`
 * (soonest first) comes back at `until`. Archives and snoozes page independently of the latest answers.
 */
export const projectInbox = object({
  items: array(inboxItem),
  counts: inboxCounts,
  more: array(inboxCursor),
  done: array(object({ item: inboxItem, at: timestamp, how: oneOf(['done', 'answered']), answer: optional(string()) })),
  snoozed: array(object({ item: inboxItem, until: timestamp })),
});

/** The most items one project's head carries to the host. */
export const INBOX_HEAD_CAP = 50;

/**
 * The short Inbox an engine reports to the host: its most important items, snoozed ones among them with the time they
 * come due, and the engine's totals of what is not snoozed (which may count more than the items carried).
 */
export const inboxHead = object({
  items: refine(array(object({ ...itemFields, snoozedUntil: nullable(timestamp) })), (items) => (items.length <= INBOX_HEAD_CAP ? null : `at most ${INBOX_HEAD_CAP} items`)),
  counts: inboxCounts,
});

/**
 * Every project's last reported Inbox, without what is still snoozed. `syncedAt` is null until a first report; `stale`
 * marks one that may be out of date. A project absent here has not reported yet, which is not an empty Inbox.
 */
export const globalInbox = object({
  projects: array(object({ projectId: name, syncedAt: nullable(timestamp), stale: boolean(), counts: inboxCounts, items: array(inboxItem) })),
});

export type InboxHead = Infer<typeof inboxHead>;
export type GlobalInbox = Infer<typeof globalInbox>;
export type InboxItem = Infer<typeof inboxItem>;
export type InboxCursor = Infer<typeof inboxCursor>;
export type ProjectInbox = Infer<typeof projectInbox>;
