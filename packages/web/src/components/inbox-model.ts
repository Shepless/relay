import { compareInboxItems, inboxDestination, type InboxCursor, type InboxItem, type InboxPriority } from '@relay-v3/contract';
import { homeHref, parseHash, projectHref, settingsOverlayHref, type SettingsSection } from '../layouts/nav';

/** 9:00 AM on the next calendar day in the owner's own time zone; `Date` settles month ends and clock changes. */
export function tomorrow9am(now: number): number {
  const day = new Date(now);
  return new Date(day.getFullYear(), day.getMonth(), day.getDate() + 1, 9).getTime();
}

export const inboxKey = (item: Pick<InboxItem, 'kind' | 'entityId'>): string => `${item.kind}:${item.entityId}`;

/** What `chat.inbox` names an item by: it is refused once the item has moved on from this occurrence. */
export const inboxRefOf = ({ kind, entityId, occurrence }: InboxItem) => ({ kind, entityId, occurrence });

/** The kinds that are one of Lead's messages: each one's occurrence is its message's place in the chat. */
const MESSAGE_KINDS: ReadonlySet<string> = new Set(['chat', 'reply', 'reminder', 'report']);

/** The chat message a reply, reminder, report or question card is about (`questions`: where each open one is, by item id); null for any other item. */
export function messageTargetOf({ kind, entityId, sessionId, occurrence }: InboxItem, questions: ReadonlyMap<number, number>) {
  const asks = kind === 'question' || kind === 'approval';
  const ordinal = asks ? questions.get(Number(entityId)) : MESSAGE_KINDS.has(kind) ? Number(occurrence) : undefined;
  return sessionId !== undefined && Number.isInteger(ordinal) ? { sessionId, ordinal: ordinal! } : null;
}

/** A source not yet moved over to priorities files only a bucket: what waited on the owner is High, the rest Low. */
export const priorityOf = ({ priority, bucket }: InboxItem): InboxPriority => priority ?? (bucket === 'activity' ? 'low' : 'high');

export type PriorityGroups<T> = Readonly<Record<InboxPriority, readonly T[]>>;

/** `rows` under High, Normal and Low, each in the Inbox's one order. */
export function byPriority<T>(rows: readonly T[], itemOf: (row: T) => InboxItem): PriorityGroups<T> {
  const ordered = rows
    .map((row) => ({ row, order: { ...itemOf(row), priority: priorityOf(itemOf(row)) } }))
    .sort((a, b) => compareInboxItems(a.order, b.order));
  const of = (priority: InboxPriority) => ordered.filter(({ order }) => order.priority === priority).map(({ row }) => row);
  return { high: of('high'), normal: of('normal'), low: of('low') };
}

/** Where opening an item leads. A host item (no project) opens over the page the owner is on, or Home. */
export function inboxHref(projectId: string | null, item: InboxItem): string {
  const to = inboxDestination(item);
  if (to.to === 'settings') {
    const [section, tab] = to.section.split('.') as [SettingsSection, string?];
    return settingsOverlayHref(parseHash(window.location.hash), section, tab ?? null);
  }
  if (projectId === null) return homeHref();
  switch (to.to) {
    case 'triggers': return projectHref(projectId, 'triggers', { trigger: to.triggerId, run: to.runId });
    case 'releases': return projectHref(projectId, 'releases', { release: to.releaseId });
    case 'chat': return projectHref(projectId, 'lead', { chat: to.sessionId });
    case 'slice': return projectHref(projectId, 'work', { slice: to.sliceId });
    case 'run': return projectHref(projectId, 'lead');
    default: return projectHref(projectId, to.to === 'efficiency' || to.to === 'preview' ? to.to : 'lead');
  }
}

/** When a snoozed item comes back, as a date rather than "tomorrow", so it stays true however long the page is open. */
export const backAt = (until: number): string =>
  `Back ${new Date(until).toLocaleString(undefined, { weekday: 'short', day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' })}`;

/** What each source's items are called when older ones are offered. */
const SOURCE_LABEL: Readonly<Record<InboxCursor['source'], string>> = {
  question: 'questions',
  slice: 'builds on hold',
  parkedPlaybook: 'playbook approvals',
  release: 'releases',
  failedPlaybook: 'failed playbooks',
  completion: 'finished work',
  shipped: 'shipped releases',
  finishedPlaybook: 'finished playbooks',
  comparison: 'model comparisons',
  urgentChat: 'urgent replies',
  mainCheck: 'main check failures',
  chat: 'replies',
  archived: 'items marked done',
  snoozed: 'snoozed items',
  trigger: 'triggered runs',
  checks: 'check alerts',
};
export const olderLabel = (source: InboxCursor['source']): string => `Show ${source === 'snoozed' ? 'more' : 'older'} ${SOURCE_LABEL[source]}`;
