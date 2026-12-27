import { compareInboxItems, inboxDestination, type InboxCursor, type InboxItem, type InboxPriority } from '@relay-v3/contract';
import { homeHref, parseHash, projectHref, settingsOverlayHref, type SettingsSection } from '../layouts/nav';

export type InboxTab = 'needs' | 'activity' | 'done';

export const inboxTab = (value: string | null): InboxTab => (value === 'activity' || value === 'done' ? value : 'needs');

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

/** `ready_to_land` waits on the owner as much as `needs_you` does. */
export const needsOf = (items: readonly InboxItem[]): InboxItem[] => items.filter((item) => item.bucket !== 'activity');
export const activityOf = (items: readonly InboxItem[]): InboxItem[] => items.filter((item) => item.bucket === 'activity');

/** A finished build of a milestone with nothing left to do: these are counted together rather than listed one by one. */
const isRoutine = (item: InboxItem): boolean =>
  item.kind === 'completion' && !item.subtitle.startsWith('Quick task') && !item.subtitle.endsWith('Pull request open');

export type ActivityEntry =
  | { readonly type: 'item'; readonly item: InboxItem }
  | { readonly type: 'group'; readonly key: string; readonly title: string; readonly items: readonly InboxItem[]; readonly occurredAt: number };

/** `items` newest first, the routine finishes of one milestone folded into one entry where the newest of them stood. */
export function grouped(items: readonly InboxItem[]): ActivityEntry[] {
  const newest = [...items].sort((a, b) => b.occurredAt - a.occurredAt);
  const places = new Map<string, InboxItem[]>();
  for (const item of newest.filter(isRoutine)) places.set(item.subtitle, [...(places.get(item.subtitle) ?? []), item]);
  return newest.flatMap((item): ActivityEntry[] => {
    const together = isRoutine(item) ? places.get(item.subtitle)! : [item];
    if (together.length === 1) return [{ type: 'item', item }];
    if (together[0] !== item) return [];
    return [{ type: 'group', key: item.subtitle, title: `${item.subtitle}: ${together.length} builds finished`, items: together, occurredAt: item.occurredAt }];
  });
}

/** Activity under Today and Earlier, without a heading that has nothing under it. */
export function activitySections(items: readonly InboxItem[], now: number): { readonly label: string; readonly entries: readonly ActivityEntry[] }[] {
  const midnight = new Date(now).setHours(0, 0, 0, 0);
  const activity = activityOf(items);
  return [
    { label: 'Today', entries: grouped(activity.filter((item) => item.occurredAt >= midnight)) },
    { label: 'Earlier', entries: grouped(activity.filter((item) => item.occurredAt < midnight)) },
  ].filter((section) => section.entries.length > 0);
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

type Source = InboxCursor['source'];
/** The tab each source's items are listed under, and what they are called when older ones are offered. */
const SOURCES: Readonly<Record<Source, { readonly tab: InboxTab; readonly label: string }>> = {
  question: { tab: 'needs', label: 'questions' },
  slice: { tab: 'needs', label: 'builds on hold' },
  parkedPlaybook: { tab: 'needs', label: 'playbook approvals' },
  release: { tab: 'needs', label: 'releases' },
  failedPlaybook: { tab: 'activity', label: 'failed playbooks' },
  completion: { tab: 'activity', label: 'finished work' },
  shipped: { tab: 'activity', label: 'shipped releases' },
  finishedPlaybook: { tab: 'activity', label: 'finished playbooks' },
  comparison: { tab: 'activity', label: 'model comparisons' },
  urgentChat: { tab: 'activity', label: 'urgent replies' },
  mainCheck: { tab: 'activity', label: 'main check failures' },
  chat: { tab: 'activity', label: 'replies' },
  archived: { tab: 'done', label: 'items marked done' },
  snoozed: { tab: 'needs', label: 'snoozed items' },
  trigger: { tab: 'activity', label: 'triggered runs' },
  checks: { tab: 'needs', label: 'check alerts' },
};
export const olderLabel = (source: Source): string => `Show ${source === 'snoozed' ? 'more' : 'older'} ${SOURCES[source].label}`;

/** Where `tab`'s own sources carry on: another tab's say nothing about this one. */
export const olderOf = (more: readonly InboxCursor[], tab: InboxTab): InboxCursor[] => more.filter(({ source }) => SOURCES[source].tab === tab);
