import { sanitizeGithubText } from '../github-external';
import { GITHUB_ALERT_KINDS, INBOX_ALERT_KEYS, INBOX_PRIORITIES, INBOX_WIRE_RULES, type InboxAlertKey } from '../inbox-policy';
import { isRecordPath } from '../records';
import { array, boolean, discriminated, literal, nullable, number, object, oneOf, optional, refine, string, type Infer } from '../schema';
import { count, done, milestoneId, name, procedure, runId, sessionId, sliceId, timestamp } from './common';

/**
 * One button of a card, run on the item's own refs, so no screen needs to know which kind of item it draws. `cardId`
 * and `choices` are set for a button that answers a question card where it is listed.
 */
const inboxAction = object({
  verb: oneOf([
    'open', 'answer', 'approve', 'deny', 'request_changes', 'retry', 'restart_preview', 'sign_in', 'ask_lead', 'open_settings',
  ]),
  label: name,
  cardId: optional(count),
  section: optional(oneOf(['subscriptions', 'workflows'])),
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
 * `occurrence` its current version: what the owner read, snoozed or finished holds only for that occurrence.
 */
const itemFields = {
  kind: name, entityId: name, occurrence: name,
  /** Plain words, never Markdown. */
  title: string(), subtitle: string(), occurredAt: timestamp, readAt: nullable(timestamp),
  /** Where opening it leads; each present only for an item that has one. */
  sessionId: optional(sessionId), sliceId: optional(sliceId), runId: optional(runId), releaseId: optional(name),
  /** Set when `sessionId` is a pairing workspace's conversation, which opens in its workspace and never in Lead. */
  paired: optional(literal(true)),
  /** Where a question or approval card sits in its chat, so opening the item can scroll to it. */
  ordinal: optional(count),
  /** What the card shows and allows. */
  priority: oneOf(INBOX_PRIORITIES), badge: name, canDismiss: boolean(), canSnooze: boolean(),
  actions: refine(array(inboxAction), (actions) => (actions.length >= 1 && actions.length <= 2 ? null : 'one or two actions')),
  alertKey: oneOf(INBOX_ALERT_KEYS),
  attachment: optional(inboxAttachment),
};

const capabilityProblem = (item: { readonly kind: string; readonly canDismiss: boolean; readonly canSnooze: boolean; readonly alertKey: InboxAlertKey }): string | null => {
  const rule = INBOX_WIRE_RULES.get(item.kind)?.find(({ alertKey }) => alertKey === item.alertKey);
  if (!rule) return 'unexpected alert for this Inbox kind';
  if (item.canDismiss !== !rule.blocker) return 'dismissal must match the Inbox policy';
  return item.canSnooze === rule.snoozable ? null : 'snoozing must match the Inbox policy';
};

const inboxItem = refine(object(itemFields), capabilityProblem);
/** `high` counts every unsnoozed High item, exactly. */
const inboxCounts = object({ high: count });
/** Every open item of a project at each priority, exactly. The head a host keeps carries only High (`inboxCounts`). */
const projectInboxCounts = object({ high: count, normal: count, low: count });

const asideSnoozed = object({ item: inboxItem, until: timestamp });

/** Where the read of one source stopped: the place its next page starts after. */
export const inboxCursor = object({
  source: oneOf(['question', 'slice', 'parkedPlaybook', 'release', 'failedPlaybook', 'urgentChat', 'snoozed']),
  at: timestamp, id: name,
});

/**
 * The project's Inbox: the newest of each source, without what is snoozed or dismissed, High first and newest first
 * within a priority, and `counts` every open item at each, listed or not. An approval card asking about a held build, a parked playbook or a waiting release stands for it, so
 * the two are one item. `more` names each source not read to its end: it may hold older items, which the `inbox` view
 * lists given that entry as `after`; the counts of such a page cover only what it lists.
 * `snoozed` (soonest first) comes back at `until`, and pages independently of the open items.
 */
export const projectInbox = object({
  items: array(inboxItem),
  counts: projectInboxCounts,
  more: array(inboxCursor),
  snoozed: array(asideSnoozed),
});

/** The most High items, shown or snoozed, one project's head carries to the host. */
export const INBOX_HEAD_HIGH_CAP = 200;
/** The most other items it carries beside them. */
export const INBOX_HEAD_CAP = 50;

/**
 * The short Inbox an engine reports to the host: its most important items, snoozed ones among them with the time they
 * come due, and the engine's High total of what is not snoozed (which may count more than the items carried).
 */
export const inboxHead = object({
  items: refine(array(refine(object({ ...itemFields, snoozedUntil: nullable(timestamp) }), capabilityProblem)), (items) => {
    const high = items.filter((item) => item.priority === 'high').length;
    if (high > INBOX_HEAD_HIGH_CAP) return `at most ${INBOX_HEAD_HIGH_CAP} high items`;
    return items.length - high > INBOX_HEAD_CAP ? `at most ${INBOX_HEAD_CAP} other items` : null;
  }),
  counts: inboxCounts,
});

const positive = number({ integer: true, min: 1 });
const flag = optional(literal(true));
const text = refine(string(), value => sanitizeGithubText(value) === value.trimEnd() ? null : 'unsafe GitHub text');
const location = { path: optional(text), line: optional(positive) };
const reviewGroup = object({
  kind: oneOf(['thread', 'review', 'comment']), threadId: optional(text), ...location, startLine: optional(positive),
  outdated: flag, totalMessages: optional(count), partial: flag,
});
const reviewMessage = object({
  id: text, g: count, at: text, editedAt: optional(text), body: text, verdict: optional(text), excerpted: flag,
  author: object({ login: text, role: optional(oneOf(['team', 'bot', 'outsider'])) }),
});
const failedCheck = object({
  name: text, checkId: optional(positive), url: optional(name), totalAnnotations: optional(count), truncated: flag,
  annotations: array(object({ ...location, level: text, message: text, excerpted: flag })),
});
const pullEvidence = discriminated(
  'kind',
  object({
    kind: literal('github_review'), groups: array(reviewGroup), items: array(reviewMessage), focusId: optional(text),
    partial: flag, activityPartial: flag, totalGroups: optional(count), totalItems: optional(count),
  }),
  object({ kind: literal('github_ci'), failedChecks: array(failedCheck), partial: flag, checksPartial: flag, totalFailedChecks: optional(count) }),
  object({ kind: literal('github_conflict'), conflictCertain: boolean() }),
);

function reviewProblem({ groups, items, focusId }: Extract<Infer<typeof pullEvidence>, { kind: 'github_review' }>) {
  if (groups.length > 3 || items.length > 5 || items.some(m => m.g >= groups.length)
    || (focusId !== undefined && !items.some(m => m.id === focusId))) return 'invalid review groups';
  return null;
}

function failedChecksProblem(checks: readonly Infer<typeof failedCheck>[], repo: string) {
  const prefix = 'https://github.com/' + repo.toLowerCase() + '/actions/runs/';
  if (checks.length > 3) return 'too many failed checks';
  for (const check of checks) {
    if (check.annotations.length > 2) return 'too many annotations';
    if (check.url && (!check.url.startsWith(prefix) || !/^[1-9]\d*(?:\/job\/[1-9]\d*)?$/.test(check.url.slice(prefix.length)))) return 'invalid Actions link';
  }
  return null;
}

const hostEntry = { projectId: optional(name), item: inboxItem };
const openEntry = refine(object({
  ...hostEntry, url: optional(string()), prNumber: optional(positive), fingerprint: optional(name), evidence: optional(pullEvidence),
}), ({ item, evidence, url, prNumber }) => {
  if (!url && !evidence) return null;
  const repo = /^https:\/\/github\.com\/([a-z0-9_.-]+\/[a-z0-9_.-]+)\/pull\/([1-9]\d*)$/i.exec(url ?? '');
  if (!repo || Number(repo[2]) !== prNumber || repo[1]!.split('/').some(part => part === '.' || part === '..')) return 'invalid pull request link';
  if (!evidence) return null;
  if (item.kind !== evidence.kind) return 'unexpected evidence for this alert';
  if (evidence.kind === 'github_review') return reviewProblem(evidence);
  if (evidence.kind === 'github_ci') return failedChecksProblem(evidence.failedChecks, repo[1]!);
  return null;
});

export const hostInboxSection = object({
  items: array(openEntry),
  snoozed: array(object({ ...hostEntry, until: timestamp })),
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
  host: optional(hostInboxSection),
  projects: array(object({ projectId: name, syncedAt: nullable(timestamp), stale: boolean(), counts: inboxCounts, items: array(inboxItem) })),
});

export type InboxHead = Infer<typeof inboxHead>;
export type GlobalInbox = Infer<typeof globalInbox>;
export type InboxItem = Infer<typeof inboxItem>;
export type InboxCursor = Infer<typeof inboxCursor>;
export type ProjectInbox = Infer<typeof projectInbox>;

/** Which host or preview item, and which version of it, `global.inbox.triage` acts on. */
const triageRef = { kind: name, entityId: name, occurrence: name };
/** A snooze or its undoing names a kind that may be snoozed. */
const snoozableKind = refine(name, (kind) => (INBOX_WIRE_RULES.get(kind)?.some((rule) => rule.snoozable) ? null : 'this alert cannot be snoozed'));

export const INBOX_PROCEDURES = {
  /**
   * The owner's triage of one host or preview item on Home, named as the `globalInbox` view listed it and refused once
   * it has changed: `snooze` until a time within the next year, and `unsnooze` to take that back. Each still stops
   * work, so none can be dismissed; only a GitHub pull-request alert (never snoozed) is put away with `dismiss` and
   * brought back with `undismiss`.
   */
  'global.inbox.triage': procedure(
    discriminated(
      'op',
      object({ op: literal('snooze'), ...triageRef, kind: snoozableKind, until: timestamp }),
      object({ op: literal('unsnooze'), ...triageRef, kind: snoozableKind }),
      object({ op: literal('dismiss'), ...triageRef, kind: oneOf(GITHUB_ALERT_KINDS) }),
      object({ op: literal('undismiss'), ...triageRef, kind: oneOf(GITHUB_ALERT_KINDS) }),
    ),
    done,
  ),
} as const;
