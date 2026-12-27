import { INBOX_ALERT_KEYS, INBOX_PRIORITIES, isBlockingAlert, type InboxAlertKey } from '../inbox-policy';
import { isRecordPath } from '../records';
import { array, boolean, discriminated, literal, nullable, object, oneOf, optional, refine, string, type Infer } from '../schema';
import { count, done, milestoneId, name, procedure, runId, sessionId, sliceId, timestamp } from './common';

/**
 * One button of a card, run on the item's own refs, so no screen needs to know which kind of item it draws. `cardId`
 * and `choices` are set for a button that answers a question card where it is listed.
 */
const inboxAction = object({
  verb: oneOf([
    'open', 'answer', 'approve', 'request_changes', 'retry', 'start_release', 'restart_preview', 'update', 'sign_in', 'fix_checks', 'ask_checks',
  ]),
  label: name,
  cardId: optional(count),
  choices: optional(array(name)),
});

const recordPath = refine(string(1), (path) => (isRecordPath(path) ? null : 'expected a project record path'));
const recordAttachment = <const K extends 'design' | 'report' | 'doc'>(kind: K) => object({ kind: literal(kind), label: name, path: recordPath });

/** What the card can open over the screen: the code of a build or milestone, or a saved record. */
const inboxAttachment = discriminated(
  'kind',
  object({ kind: literal('code'), label: name, sliceId: optional(sliceId), milestoneId: optional(milestoneId) }),
  recordAttachment('design'), recordAttachment('report'), recordAttachment('doc'),
);

/**
 * One thing in a project's Inbox, projected from the table that owns it. `(kind, entityId)` identifies it and
 * `occurrence` its current version: what the owner read, snoozed or finished holds only for that occurrence. `kind` is
 * open on purpose, so a new source needs no contract change to be listed.
 */
const itemFields = {
  kind: name, entityId: name, occurrence: name,
  /** Superseded by `priority`; to be removed once every reader is moved over. */
  bucket: optional(oneOf(['needs_you', 'ready_to_land', 'activity'])),
  /** Plain words, never Markdown. */
  title: string(), subtitle: string(), occurredAt: timestamp, readAt: nullable(timestamp),
  /** Where opening it leads; each present only for an item that has one. */
  sessionId: optional(sessionId), sliceId: optional(sliceId), runId: optional(runId), releaseId: optional(name),
  /** Where a question or approval card sits in its chat, so opening the item can scroll to it. */
  ordinal: optional(count),
  /**
   * What the card shows and allows. An item declares all of these but `attachment`, or (until every source is moved
   * over, when `bucket` goes) none of them.
   */
  priority: optional(oneOf(INBOX_PRIORITIES)), badge: optional(name), canDismiss: optional(boolean()), canSnooze: optional(boolean()),
  actions: optional(refine(array(inboxAction), (actions) => (actions.length >= 1 && actions.length <= 2 ? null : 'one or two actions'))),
  alertKey: optional(oneOf(INBOX_ALERT_KEYS)),
  attachment: optional(inboxAttachment),
};

const REQUIRED_CAPABILITIES = ['priority', 'badge', 'canDismiss', 'canSnooze', 'actions', 'alertKey'] as const;

function capabilityProblem(item: Partial<Record<(typeof REQUIRED_CAPABILITIES)[number] | 'attachment', unknown>>): string | null {
  const missing = REQUIRED_CAPABILITIES.filter((field) => item[field] === undefined);
  if (missing.length === REQUIRED_CAPABILITIES.length && item.attachment === undefined) return null;
  if (missing.length > 0) return `missing ${missing.join(', ')}`;
  return item.canDismiss === true && isBlockingAlert(item.alertKey as InboxAlertKey) ? 'a live blocker cannot be dismissed' : null;
}

const inboxItem = refine(object(itemFields), capabilityProblem);
/** `high` counts every unsnoozed High item, exactly; optional until the engine reports it. */
const inboxCounts = object({ needs: count, ready: count, unread: count, high: optional(count) });

const asideDone = object({ item: inboxItem, at: timestamp, how: oneOf(['done', 'answered']), answer: optional(string()) });
const asideSnoozed = object({ item: inboxItem, until: timestamp });

/** Where the read of one source stopped: the place its next page starts after. */
export const inboxCursor = object({
  source: oneOf([
    'question', 'slice', 'parkedPlaybook', 'release', 'failedPlaybook', 'finishedPlaybook', 'comparison', 'urgentChat', 'chat', 'trigger',
    'mainCheck', 'checks', 'completion', 'shipped', 'archived', 'snoozed',
  ]),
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
  done: array(asideDone),
  snoozed: array(asideSnoozed),
});

/** The most High items, shown or snoozed, one project's head carries to the host. */
export const INBOX_HEAD_HIGH_CAP = 200;
/** The most other items it carries beside them. */
export const INBOX_HEAD_CAP = 50;

/**
 * The short Inbox an engine reports to the host: its most important items, snoozed ones among them with the time they
 * come due, and the engine's totals of what is not snoozed (which may count more than the items carried).
 */
export const inboxHead = object({
  items: refine(array(refine(object({ ...itemFields, snoozedUntil: nullable(timestamp) }), capabilityProblem)), (items) => {
    const high = items.filter((item) => item.priority === 'high').length;
    if (high > INBOX_HEAD_HIGH_CAP) return `at most ${INBOX_HEAD_HIGH_CAP} high items`;
    return items.length - high > INBOX_HEAD_CAP ? `at most ${INBOX_HEAD_CAP} other items` : null;
  }),
  counts: inboxCounts,
});

/**
 * Every project's last reported Inbox, without what is still snoozed. `syncedAt` is null until a first report; `stale`
 * marks one that may be out of date. A project absent here has not reported yet, which is not an empty Inbox.
 */
export const globalInbox = object({
  /**
   * What belongs to no project's engine: host-wide alerts, and a crashed preview (naming its project). Absent until the
   * server reports them.
   */
  host: optional(object({
    items: array(object({ projectId: optional(name), item: inboxItem })),
    snoozed: array(object({ projectId: optional(name), item: inboxItem, until: timestamp })),
    done: array(object({ projectId: optional(name), item: inboxItem, at: timestamp })),
  })),
  projects: array(object({ projectId: name, syncedAt: nullable(timestamp), stale: boolean(), counts: inboxCounts, items: array(inboxItem) })),
});

export type InboxHead = Infer<typeof inboxHead>;
export type GlobalInbox = Infer<typeof globalInbox>;
export type InboxItem = Infer<typeof inboxItem>;
export type InboxCursor = Infer<typeof inboxCursor>;
export type ProjectInbox = Infer<typeof projectInbox>;

/** Which host or preview item, and which version of it, `global.inbox.triage` acts on. */
const triageRef = { kind: name, entityId: name, occurrence: name };

export const INBOX_PROCEDURES = {
  /**
   * The owner's triage of one host or preview item on Home, named as the `globalInbox` view listed it and refused once
   * it has changed: `snooze` until a time within the next year, `archive` (Done, refused for a live blocker), and
   * `unsnooze` or `unarchive` to take either back.
   */
  'global.inbox.triage': procedure(
    discriminated(
      'op',
      object({ op: literal('snooze'), ...triageRef, until: timestamp }),
      object({ op: literal('unsnooze'), ...triageRef }),
      object({ op: literal('archive'), ...triageRef }),
      object({ op: literal('unarchive'), ...triageRef }),
    ),
    done,
  ),
} as const;
