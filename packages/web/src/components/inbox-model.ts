import {
  compareInboxItems, INBOX_GROUPS, inboxDestination, inboxGroupOf, type InboxCursor, type InboxGroup, type InboxItem,
} from '@relay-v3/contract';
import { homeHref, parseHash, projectHref, settingsOverlayHref, type SettingsSection } from '../layouts/nav';

/** 9:00 AM on the next calendar day in the owner's own time zone; `Date` settles month ends and clock changes. */
export function tomorrow9am(now: number): number {
  const day = new Date(now);
  return new Date(day.getFullYear(), day.getMonth(), day.getDate() + 1, 9).getTime();
}

export const inboxKey = (item: Pick<InboxItem, 'kind' | 'entityId'>): string => `${item.kind}:${item.entityId}`;

/** What `chat.inbox` names an item by: it is refused once the item has moved on from this occurrence. */
export const inboxRefOf = ({ kind, entityId, occurrence }: InboxItem) => ({ kind, entityId, occurrence });

/** The chat message a reminder or question card is about (a reminder's occurrence is its message's place); null for any other item. */
export function messageTargetOf({ kind, sessionId, occurrence, ordinal: asked }: InboxItem) {
  const asks = kind === 'question' || kind === 'approval';
  const ordinal = asks ? asked : kind === 'chat' ? Number(occurrence) : undefined;
  return sessionId !== undefined && Number.isInteger(ordinal) ? { sessionId, ordinal: ordinal! } : null;
}

/** `rows` under the Inbox's type groups, in the order they are shown, each in the Inbox's one order; empty groups are left out. */
export function byGroup<T>(rows: readonly T[], itemOf: (row: T) => InboxItem): readonly { readonly group: InboxGroup; readonly rows: readonly T[] }[] {
  const ordered = [...rows].sort((a, b) => compareInboxItems(itemOf(a), itemOf(b)));
  return INBOX_GROUPS.flatMap((group) => {
    const listed = ordered.filter((row) => inboxGroupOf(itemOf(row).alertKey) === group);
    return listed.length === 0 ? [] : [{ group, rows: listed }];
  });
}

/** Where opening an item leads. A host item (no project) opens over the page the owner is on, or Home. */
export function inboxHref(projectId: string | null, item: Parameters<typeof inboxDestination>[0]): string {
  const to = inboxDestination(item);
  if (to.to === 'settings') {
    const [section, tab] = to.section.split('.') as [SettingsSection, string?];
    return settingsOverlayHref(parseHash(window.location.hash), section, tab ?? null);
  }
  if (projectId === null) return homeHref();
  switch (to.to) {
    case 'work': return projectHref(projectId, to.to, { panel: to.panel });
    case 'releases': return projectHref(projectId, 'releases', { release: to.releaseId });
    case 'chat': return projectHref(projectId, 'lead', { chat: to.sessionId });
    case 'worktree': return projectHref(projectId, 'work', { view: 'worktrees', worktree: to.sessionId });
    case 'slice': return projectHref(projectId, 'work', { slice: to.sliceId });
    case 'run': return projectHref(projectId, 'lead');
    default: return projectHref(projectId, to.to);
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
  urgentChat: 'urgent replies',
  snoozed: 'snoozed items',
};
export const olderLabel = (source: InboxCursor['source']): string => `Show ${source === 'snoozed' ? 'more' : 'older'} ${SOURCE_LABEL[source]}`;
