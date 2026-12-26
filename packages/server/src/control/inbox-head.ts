// The host's side of the Inbox heads: how a reported head is stored, how the stored ones are served, and the one timer
// that brings a sleeping project's snoozed item back when it comes due.
import type { GlobalInbox, InboxHead } from '@relay-v3/contract';
import type { GlobalStore } from '@relay-v3/storage';

type Heads = GlobalStore['inboxHead'];
type StoredItem = Parameters<Heads['replace']>[1][number];

/** The longest delay `setTimeout` takes; a later wake time is re-armed when this runs out. */
const MAX_DELAY_MS = 2 ** 31 - 1;

/** Stores the head `projectId`'s engine reported, replacing its last one and marking it fresh. */
export function storeInboxHead(heads: Heads, projectId: string, { items, counts }: InboxHead, now: number): void {
  const rows = items.map(({ sessionId, sliceId, runId, releaseId, ...item }): StoredItem => {
    const refs = JSON.stringify({ sessionId, sliceId, runId, releaseId });
    return { ...item, metaJson: refs === '{}' ? null : refs };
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

/**
 * One timer for the earliest snooze still ahead, so `onDue` runs when it comes due with every engine asleep. `arm` after
 * any head changes; `close` stops it for good, so heads stored during shutdown arm nothing.
 */
export function snoozeTimer(heads: Pick<Heads, 'earliestSnooze'>, onDue: () => void, now: () => number = Date.now): { arm(): void; close(): void } {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let closed = false;
  const arm = (): void => {
    clearTimeout(timer);
    if (closed) return;
    const at = heads.earliestSnooze(now());
    if (at === null) return;
    timer = setTimeout(() => {
      onDue();
      arm();
    }, Math.min(at - now(), MAX_DELAY_MS));
    timer.unref();
  };
  const close = (): void => {
    closed = true;
    clearTimeout(timer);
  };
  return { arm, close };
}
