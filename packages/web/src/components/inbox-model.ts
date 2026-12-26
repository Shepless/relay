import type { InboxItem } from '@relay-v3/contract';
import { projectHref } from '../layouts/nav';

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

/** `ready_to_land` waits on the owner as much as `needs_you` does. */
export const needsOf = (items: readonly InboxItem[]): InboxItem[] => items.filter((item) => item.bucket !== 'activity');
export const activityOf = (items: readonly InboxItem[]): InboxItem[] => items.filter((item) => item.bucket === 'activity');

/** A finished build of a milestone with nothing left to do: these are counted together rather than listed one by one. */
const isRoutine = (item: InboxItem): boolean =>
  item.kind === 'completion' && item.subtitle !== 'Quick task' && !item.subtitle.endsWith('Pull request open');

export type ActivityEntry =
  | { readonly type: 'item'; readonly item: InboxItem }
  | { readonly type: 'group'; readonly key: string; readonly title: string; readonly items: readonly InboxItem[]; readonly occurredAt: number };

/** `items` newest first, the routine finishes of one milestone folded into one entry where the newest of them stood. */
function grouped(items: readonly InboxItem[]): ActivityEntry[] {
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

/** Where opening an item leads. */
export function inboxHref(projectId: string, item: InboxItem): string {
  const { kind, sessionId, sliceId, releaseId, runId, entityId } = item;
  if (kind === 'trigger') return projectHref(projectId, 'triggers', { trigger: entityId, run: runId });
  if (kind === 'release' || kind === 'train') return projectHref(projectId, 'releases', { release: releaseId });
  // A card or a playbook is answered in its chat, even when it is about one build.
  if (sessionId !== undefined) return projectHref(projectId, 'lead', { chat: sessionId });
  if (sliceId !== undefined) return projectHref(projectId, 'work', { slice: sliceId });
  return projectHref(projectId, 'lead');
}

/**
 * What the owner dealt with from this screen. The `inbox` view lists neither done nor snoozed items, so this device keeps
 * them: it is what Done and Snoozed show and what takes them back.
 */
export interface Dealt {
  readonly item: InboxItem;
  readonly how: 'done' | 'snoozed' | 'answered';
  readonly at: number;
  /** When a snoozed item comes back. */
  readonly until?: number;
  /** What was answered. */
  readonly answer?: string;
}

const DEALT_CAP = 50;

export const forgetDealt = (list: readonly Dealt[], item: InboxItem): Dealt[] => list.filter((entry) => inboxKey(entry.item) !== inboxKey(item));

/** Newest first, one entry an item, bounded. */
export const rememberDealt = (list: readonly Dealt[], entry: Dealt): Dealt[] => [entry, ...forgetDealt(list, entry.item)].slice(0, DEALT_CAP);

/**
 * The entries that still hold. An item listed again at the same occurrence was taken back elsewhere, and a snooze whose
 * time has passed is over.
 */
export function standingDealt(list: readonly Dealt[], listed: readonly InboxItem[], now: number): Dealt[] {
  const back = new Set(listed.map((item) => `${inboxKey(item)}:${item.occurrence}`));
  return list.filter((entry) => !back.has(`${inboxKey(entry.item)}:${entry.item.occurrence}`) && (entry.how !== 'snoozed' || (entry.until ?? 0) > now));
}

const isDealt = (value: unknown): value is Dealt => {
  const entry = value as Partial<Dealt> | null;
  return typeof entry?.at === 'number' && typeof entry.how === 'string' && typeof entry.item?.kind === 'string'
    && typeof entry.item.entityId === 'string' && typeof entry.item.title === 'string';
};

/** What was saved, or nothing when it cannot be read. */
export function parseDealt(saved: string | null): Dealt[] {
  try {
    const value: unknown = JSON.parse(saved ?? '[]');
    return Array.isArray(value) ? value.filter(isDealt).slice(0, DEALT_CAP) : [];
  } catch {
    return [];
  }
}
