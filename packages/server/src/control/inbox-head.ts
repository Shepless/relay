// The host's side of the Inbox heads: how a reported head is stored, which of its items are new enough to alert, and how
// the stored ones are served beside the host's own items.
import { compareInboxItems, INBOX_HEAD_CAP, INBOX_HEAD_HIGH_CAP, type GlobalInbox, type InboxHead, type InboxItem } from '@relay-v3/contract';
import type { GlobalStore } from '@relay-v3/storage';

type Heads = GlobalStore['inboxHead'];
type StoredItem = Parameters<Heads['replace']>[1][number];
type Row = ReturnType<Heads['itemsOf']>['items'][number];
type Project = GlobalInbox['projects'][number];

/** What tells one version of an item from another. */
export const inboxKey = ({ kind, entityId, occurrence }: Pick<InboxItem, 'kind' | 'entityId' | 'occurrence'>): string => JSON.stringify([kind, entityId, occurrence]);

/**
 * Whether `item` is new to the owner: the last head did not carry this version, and could have (a full head cuts what
 * ranks below every row it kept, so such a row surfacing later is old news).
 */
function isNew(item: Row, before: readonly Row[], known: ReadonlySet<string>): boolean {
  if (known.has(inboxKey(item))) return false;
  const high = item.priority === 'high';
  const peers = before.filter((row) => (row.priority === 'high') === high);
  return peers.length < (high ? INBOX_HEAD_HIGH_CAP : INBOX_HEAD_CAP) || peers.some((row) => compareInboxItems(item, row) < 0);
}

/**
 * Stores the head `projectId`'s engine reported, replacing its last one and marking it fresh. Answers the items that
 * are new with it and may alert; the project's first ever head is only the starting point, so none of it does.
 */
export function storeInboxHead(heads: Heads, projectId: string, { items, counts }: InboxHead, now: number): InboxItem[] {
  const rows = items.map(({ sessionId, sliceId, runId, releaseId, ordinal, paired, ...item }): StoredItem => {
    const refs = JSON.stringify({ sessionId, sliceId, runId, releaseId, ordinal, paired });
    return { ...item, metaJson: refs === '{}' ? null : refs };
  });
  const before = heads.itemsOf(projectId);
  if (!heads.replace(projectId, rows, counts, now) || !before.synced) return [];
  const known = new Set(before.items.map(inboxKey));
  return heads
    .itemsOf(projectId)
    .items.filter((item) => item.snoozedUntil === null && item.readAt === null && isNew(item, before.items, known))
    .map(shownItem);
}

/** A stored row as the view lists it, with where it leads. */
export function shownItem(row: Omit<Row, 'projectId'>): InboxItem {
  const { kind, entityId, occurrence, title, subtitle, occurredAt, readAt, metaJson } = row;
  const { priority, badge, canDismiss, canSnooze, actions, alertKey, attachment } = row;
  const refs = metaJson === null ? {} : (JSON.parse(metaJson) as object);
  const card = { priority, badge, canDismiss, canSnooze, actions, alertKey, ...(attachment === undefined ? {} : { attachment }) };
  return { kind, entityId, occurrence, title, subtitle, occurredAt, readAt, ...card, ...refs };
}

/** How many High host items each project owns: a crashed preview is its project's, though no engine knows of it. */
function hostedHigh(host: GlobalInbox['host']): Map<string, number> {
  const hosted = new Map<string, number>();
  for (const { projectId, item } of host?.items ?? []) {
    if (projectId !== undefined && item.priority === 'high') hosted.set(projectId, (hosted.get(projectId) ?? 0) + 1);
  }
  return hosted;
}

/** Every stored head as the `globalInbox` view shows it at `now`, beside the host's own items. */
export function globalInbox(heads: Heads, now: number, host?: GlobalInbox['host']): GlobalInbox {
  const hosted = hostedHigh(host);
  const projects = heads.listAll(now).map(({ items, counts, ...head }): Project => {
    // the engine counted none of its snoozed rows: those listed here have come due since it reported
    const due = items.filter((item) => item.snoozedUntil !== null && item.priority === 'high').length;
    const extra = hosted.get(head.projectId) ?? 0;
    hosted.delete(head.projectId);
    return { ...head, counts: { high: counts.high + due + extra }, items: items.map(shownItem) };
  });
  // a project that never reported still owns its crashed preview
  for (const [projectId, high] of hosted) projects.push({ projectId, syncedAt: null, stale: false, counts: { high }, items: [] });
  return { ...(host === undefined ? {} : { host }), projects };
}
