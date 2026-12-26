// The host's side of the Inbox heads: how a reported head is stored and how the stored ones are served.
import type { GlobalInbox, InboxHead } from '@relay-v3/contract';
import type { GlobalStore } from '@relay-v3/storage';

type Heads = GlobalStore['inboxHead'];
type StoredItem = Parameters<Heads['replace']>[1][number];

/** Stores the head `projectId`'s engine reported, replacing its last one and marking it fresh. */
export function storeInboxHead(heads: Heads, projectId: string, { items, counts }: InboxHead, now: number): void {
  const rows = items.map(({ sessionId, sliceId, runId, releaseId, bucket = 'activity', ...item }): StoredItem => {
    const refs = JSON.stringify({ sessionId, sliceId, runId, releaseId });
    return { ...item, bucket, metaJson: refs === '{}' ? null : refs };
  });
  heads.replace(projectId, rows, counts, now);
}

/** A stored row as the view lists it, with where it leads. */
function shownItem(row: StoredItem): GlobalInbox['projects'][number]['items'][number] {
  const { kind, entityId, occurrence, bucket, title, subtitle, occurredAt, readAt, metaJson } = row;
  const refs = metaJson === null ? {} : (JSON.parse(metaJson) as object);
  return { kind, entityId, occurrence, bucket, title, subtitle, occurredAt, readAt, ...refs };
}

/** Every stored head as the `globalInbox` view shows it at `now`. */
export function globalInbox(heads: Heads, now: number): GlobalInbox {
  return {
    projects: heads.listAll(now).map(({ items, counts, ...head }) => {
      // the engine counted none of its snoozed rows: those listed here have come due since it reported
      const due = items.filter((item) => item.snoozedUntil !== null);
      return {
        ...head,
        counts: {
          needs: counts.needs + due.filter((item) => item.bucket === 'needs_you').length,
          ready: counts.ready + due.filter((item) => item.bucket === 'ready_to_land').length,
          unread: counts.unread + due.filter((item) => item.bucket === 'activity' && item.readAt === null).length,
        },
        items: items.map(shownItem),
      };
    }),
  };
}
