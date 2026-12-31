// The project's one Inbox reader, projected live from the tables that own each item. Its sources are what waits on the owner
// (`inbox-waits.ts`) and what failed or came due (`inbox-results.ts`), each built as `inbox-source.ts` says. Only items that
// ask the owner to act are listed. Nothing here writes: state kept for an earlier occurrence of an item is simply ignored.
// `inboxStanding` answers from the same sources which occurrence of one item is current, and whether it still stops work.
import {
  compareInboxItems, INBOX_HEAD_CAP, INBOX_HEAD_HIGH_CAP, INBOX_PRIORITIES, isBlockingAlert, type InboxCursor, type InboxHead, type InboxItem,
  type ProjectInbox,
} from '@relay-v3/contract';
import { QUESTION_CARDS } from '@relay-v3/storage';
import { isDeepStrictEqual } from 'node:util';
import { RESULT_SOURCES } from './inbox-results';
import { LISTED, type Conn, type Part, type Source, type SourceName, type Totals } from './inbox-source';
import { WAIT_SOURCES } from './inbox-waits';
import type { Changes, ViewSource } from './hub';

const SOURCES: Readonly<Record<SourceName | 'baseline', Source>> = { ...WAIT_SOURCES, ...RESULT_SOURCES };
/** `question` comes first: whether it changed says whether the sources its cards stand in for must be read again. */
const NAMES = Object.keys(SOURCES) as (keyof typeof SOURCES)[];
/** A cursor may name the snoozed list, which has no source of its own. */
const isSource = (name: InboxCursor['source']): name is SourceName => Object.hasOwn(SOURCES, name);

/**
 * The occurrence item `(kind, entityId)` now stands at at `now`, hidden by the owner or not, and whether it is a live
 * blocker (it may be snoozed, never marked done); null when the Inbox would not list it.
 */
export function inboxStanding(conn: Conn, kind: string, entityId: string, now: number): { readonly occurrence: string; readonly blocker: boolean } | null {
  for (const source of Object.values(SOURCES)) {
    if (!source.kinds.includes(kind)) continue;
    const item = source.find(conn, [entityId], now).find((each) => each.kind === kind && each.entityId === entityId);
    if (item) return { occurrence: item.occurrence, blocker: isBlockingAlert(item.alertKey) };
  }
  return null;
}

/** What `parts` hold: a part's own totals where it has them, else what it lists. */
function countsOf(parts: readonly Part[]): Totals {
  const counts = { high: 0, normal: 0, low: 0 };
  for (const { items, totals } of parts) {
    if (totals === undefined) for (const item of items) counts[item.priority] += 1;
    else for (const priority of INBOX_PRIORITIES) counts[priority] += totals[priority];
  }
  return counts;
}

function combined(parts: readonly Part[]): ProjectInbox {
  return {
    items: parts.flatMap((part) => part.items).sort(compareInboxItems), counts: countsOf(parts),
    more: parts.flatMap((part) => part.more ?? []), snoozed: [],
  };
}

/** What the host keeps of the Inbox: every High item and the most important of the rest, snoozed ones included, under the engine's own count. */
function headOf(parts: readonly Part[]): InboxHead {
  const items = [
    ...parts.flatMap((part) => part.items).map((item) => ({ ...item, snoozedUntil: null })),
    ...parts.flatMap((part) => part.snoozed),
  ].sort(compareInboxItems);
  const high = items.filter((item) => item.priority === 'high');
  return { items: [...high.slice(0, INBOX_HEAD_HIGH_CAP), ...items.slice(high.length, high.length + INBOX_HEAD_CAP)], counts: { high: countsOf(parts).high } };
}

/** Count only refreshed lists with more pages. UNION ALL preserves source order without sorting or scanning a temporary table. */
function countPages(conn: Conn, now: number, parts: Map<keyof typeof SOURCES, Part>): void {
  const pending = [...parts].filter(([, part]) => part.more && !part.totals);
  if (!pending.length) return;
  const sql = pending.map(([name]) => SOURCES[name].totals).join(' UNION ALL ');
  const counts = conn.prepare(sql).all({ $now: now }) as unknown as Totals[];
  pending.forEach(([name, part], index) => parts.set(name, { ...part, totals: counts[index]! }));
}

/** Whether `changes` can alter what `source` lists; `cardsMoved`: whether the open cards that may stand for its items changed. */
const altered = ({ tables, folds }: Source, changes: Changes, cardsMoved: boolean): boolean =>
  changes.has('inbox_state') || (folds === true && cardsMoved) || tables.some((table) => changes.has(table));

// A partial question list cannot rule out a change to cards beyond the page.
const questionCardsChanged = (part: Part, before: Part | undefined): boolean =>
  part.more !== null || !isDeepStrictEqual(part.eligible, before?.eligible);

/**
 * The newest of every source, or the one page `after` names, as `draw` puts it together. It keeps what each source last
 * listed, so a commit reads again only the sources it can alter, and answers a new value only when that value differs.
 * With `counted`, it also counts what is held past what is listed.
 */
function projection<V>(
  conn: Conn, now: () => number, draw: (parts: readonly Part[]) => V, { after, counted }: { readonly after?: InboxCursor | undefined; readonly counted?: boolean | undefined } = {},
): ViewSource<V> {
  // Set-aside pages can include any source. Watch all their tables without reading their open lists.
  const names = after === undefined ? NAMES : isSource(after.source) ? [after.source] : [];
  const parts = new Map<keyof typeof SOURCES, Part>();
  const value = (): V => {
    if (counted) countPages(conn, now(), parts);
    return draw([...parts.values()]);
  };
  return {
    tables: new Set(['inbox_state', ...(names.length ? names : NAMES).flatMap((name) => [...SOURCES[name].tables, ...(SOURCES[name].folds ? [QUESTION_CARDS, 'sessions'] : [])])]),
    load() {
      for (const name of names) parts.set(name, SOURCES[name].read(conn, now(), after));
      return value();
    },
    update(current, changes: Changes) {
      // A chat that ends or is archived takes its cards with it: the questions show that, unless they were not all read.
      let cardsMoved = changes.has(QUESTION_CARDS) || (after !== undefined && changes.has('sessions'));
      let changed = false;
      for (const name of names) {
        if (!altered(SOURCES[name], changes, cardsMoved)) continue;
        const before = parts.get(name);
        const part = SOURCES[name].read(conn, now(), after);
        parts.set(name, part);
        changed ||= part.more !== null || !isDeepStrictEqual(part, before);
        if (name === 'question') cardsMoved ||= questionCardsChanged(part, before);
      }
      if (!changed) return current;
      const next = value();
      return isDeepStrictEqual(next, current) ? current : next;
    },
  };
}

/** An item the owner snoozed, until `at`. */
interface SetAside { readonly id: string; readonly kind: string; readonly entityId: string; readonly occurrence: string; readonly readAt: number | null; readonly at: number }
// The time index breaks ties by ascending rowid. Seek the remainder of a tie and the following times separately.
const SNOOZED = `SELECT CAST(rowid AS TEXT) AS id, kind, entity_id AS entityId, occurrence, read_at AS readAt, snoozed_until AS at
  FROM inbox_state INDEXED BY inbox_state_snooze WHERE snoozed_until > $now AND archived_at IS NULL`;
function snoozedPage(conn: Conn, now: number, after?: InboxCursor) {
  if (after && after.source !== 'snoozed') return { entries: [], more: [] };
  const orderBy = 'ORDER BY snoozed_until, rowid';
  const query = after === undefined ? `${SNOOZED} ${orderBy}` : `
    SELECT * FROM (${SNOOZED} AND snoozed_until = $at AND rowid > $id ORDER BY rowid)
    UNION ALL SELECT * FROM (${SNOOZED} AND snoozed_until > $at ${orderBy})`;
  const params = { $now: now, ...(after && { $at: after.at, $id: after.id }) };
  const rows = conn.prepare(`${query} LIMIT ${LISTED + 1}`).all(params) as unknown as SetAside[];
  const last = rows[LISTED - 1];
  // Advance by raw states even if every occurrence on this page has gone stale.
  const more = last && rows.length > LISTED ? [{ source: 'snoozed' as const, at: last.at, id: last.id }] : [];
  return { entries: heldAside(conn, rows.slice(0, LISTED), now), more };
}

/** The items `states` still hold for, in their order: one that changed or went since is no longer set aside. One lookup a source. */
function heldAside(conn: Conn, states: readonly SetAside[], now: number): { readonly item: InboxItem; readonly at: number }[] {
  const items = new Map(Object.values(SOURCES).flatMap((source) => {
    const ids = states.filter((state) => source.kinds.includes(state.kind)).map((state) => state.entityId);
    return ids.length === 0 ? [] : source.find(conn, ids, now).map((item) => [`${item.kind}:${item.entityId}`, item] as const);
  }));
  return states.flatMap(({ kind, entityId, occurrence, readAt, at }) => {
    const item = items.get(`${kind}:${entityId}`);
    return item?.occurrence === occurrence ? [{ item: { ...item, readAt }, at }] : [];
  });
}

function setAside(conn: Conn, now: number, listed: ProjectInbox, after?: InboxCursor): ProjectInbox {
  const snoozes = snoozedPage(conn, now, after);
  return { ...listed, more: [...listed.more, ...snoozes.more], snoozed: snoozes.entries.map(({ item, at }) => ({ item, until: at })) };
}

/** The earliest snooze still ahead at `now`: when the view must be read again though nothing is written. */
export const earliestSnooze = (conn: Conn, now: number): number | null =>
  (conn.prepare('SELECT min(snoozed_until) AS at FROM inbox_state WHERE snoozed_until > ?').get(now) as { at: number | null }).at;

/** The `inbox` view: the newest of every source and what the owner set aside, or the one page `after` names. */
export function inboxSource(conn: Conn, now: () => number, after?: InboxCursor): ViewSource<ProjectInbox> {
  // A page further on counts only what it lists.
  const open = projection(conn, now, combined, { after, counted: after === undefined });
  if (after && isSource(after.source)) return open;
  let listed: ProjectInbox;
  const value = (): ProjectInbox => setAside(conn, now(), listed, after);
  return {
    tables: open.tables,
    load() {
      listed = open.load();
      return value();
    },
    update(current, changes) {
      listed = open.update(listed, changes);
      const next = value();
      return isDeepStrictEqual(next, current) ? current : next;
    },
  };
}

/** Every open item that is not snoozed: each source read to its end, however many pages it fills. */
function openItems(conn: Conn, now: number): InboxItem[] {
  const items: InboxItem[] = [];
  for (const source of Object.values(SOURCES)) {
    let part = source.read(conn, now);
    items.push(...part.items);
    while (part.more) {
      part = source.read(conn, now, part.more);
      items.push(...part.items);
    }
  }
  return items;
}

/** The `inbox` view as Lead reads it: the owner's first page with its exact counts, and every open High item. */
export function priorityInbox(conn: Conn, now: () => number) {
  const high = openItems(conn, now()).filter((item) => item.priority === 'high').sort(compareInboxItems);
  return { inbox: inboxSource(conn, now).load(), high };
}

/**
 * Sends the newest offered value once the one before it has flushed: at most one is in flight and one waits, which a
 * newer one replaces, so a stalled host never leaves superseded values queued. `flushed` resolves once none is left.
 */
export function latestSender<T>(send: (value: T) => Promise<void>): { offer(value: T): void; flushed(): Promise<void> } {
  let pending: { readonly value: T } | undefined;
  let sending: Promise<void> | undefined;
  const pump = async (): Promise<void> => {
    while (pending) {
      const { value } = pending;
      pending = undefined;
      try {
        await send(value);
      } catch (error) {
        console.error('relay-engine: reporting the Inbox failed:', error);
      }
    }
    sending = undefined;
  };
  return {
    offer(value) {
      pending = { value };
      sending ??= pump();
    },
    flushed: () => sending ?? Promise.resolve(),
  };
}

/** The head the engine reports to the host, kept up to date the same way as the view. */
export const inboxHeadSource = (conn: Conn, now: () => number): ViewSource<InboxHead> => projection(conn, now, headOf, { counted: true });
