// The project's one Inbox reader, projected live from the tables that own each item. Its sources are what waits on the owner
// (`inbox-waits.ts`), what ran or was said (`inbox-results.ts`) and delivered work (`inbox-delivery.ts`), each built as
// `inbox-source.ts` says. Nothing here writes: state kept for an earlier occurrence of an item is simply ignored.
// `inboxStanding` answers from the same sources which occurrence of one item is current, and whether it still stops work.
import {
  compareInboxItems, INBOX_HEAD_CAP, INBOX_HEAD_HIGH_CAP, isBlockingAlert, type InboxCursor, type InboxHead, type InboxItem, type InboxPriority,
  type ProjectInbox,
} from '@relay-v3/contract';
import { QUESTION_CARDS } from '@relay-v3/storage';
import { isDeepStrictEqual } from 'node:util';
import { DELIVERY_SOURCES } from './inbox-delivery';
import { RESULT_SOURCES } from './inbox-results';
import { card, LISTED, plain, TITLE_CHARS, type Conn, type Part, type Source, type SourceName } from './inbox-source';
import { QUESTION_COLUMNS, QUESTION_OCCURRENCE, questionItem, WAIT_SOURCES, type QuestionRow } from './inbox-waits';
import type { Changes, ViewSource } from './hub';

type AsideSource = 'archived' | 'snoozed';
const isAside = (source: InboxCursor['source']): source is AsideSource => source === 'archived' || source === 'snoozed';

const SOURCES: Readonly<Record<SourceName, Source>> = { ...WAIT_SOURCES, ...RESULT_SOURCES, ...DELIVERY_SOURCES };
/** `question` comes first: whether it changed says whether the sources its cards stand in for must be read again. */
const NAMES = Object.keys(SOURCES) as SourceName[];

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

/** Every item carries a priority, so the shared order applies. */
const order = (a: InboxItem, b: InboxItem): number =>
  compareInboxItems({ ...a, priority: a.priority ?? 'low' }, { ...b, priority: b.priority ?? 'low' });

/** What `parts` hold: a part's own totals where it has them, else what it lists. */
function countsOf(parts: readonly Part[]): InboxHead['counts'] {
  const counts = { needs: 0, ready: 0, unread: 0, high: 0 };
  for (const { items, totals } of parts) {
    counts.needs += totals?.needs ?? items.filter((item) => item.bucket === 'needs_you').length;
    counts.ready += totals?.ready ?? items.filter((item) => item.bucket === 'ready_to_land').length;
    counts.high += totals?.high ?? items.filter((item) => item.priority === 'high').length;
    counts.unread += items.filter((item) => item.bucket === 'activity' && item.readAt === null).length;
  }
  return counts;
}

function combined(parts: readonly Part[]): ProjectInbox {
  return {
    items: parts.flatMap((part) => part.items).sort(order), counts: countsOf(parts),
    more: parts.flatMap((part) => part.more ?? []), done: [], snoozed: [],
  };
}

/** What the host keeps of the Inbox: every High item and the most important of the rest, snoozed ones included, under the engine's own counts. */
function headOf(parts: readonly Part[]): InboxHead {
  const items = [
    ...parts.flatMap((part) => part.items).map((item) => ({ ...item, snoozedUntil: null })),
    ...parts.flatMap((part) => part.snoozed),
  ].sort(order);
  const high = items.filter((item) => item.priority === 'high');
  return { items: [...high.slice(0, INBOX_HEAD_HIGH_CAP), ...items.slice(high.length, high.length + INBOX_HEAD_CAP)], counts: countsOf(parts) };
}

/** The newest `source` lists, with its totals when it was not read to its end: one that was has listed all it counts. */
function readCounted(source: Source, conn: Conn, now: number): Part {
  const part = source.read(conn, now);
  return source.counted && part.more ? { ...part, totals: source.totals(conn, now) } : part;
}

/** Whether `changes` can alter what `source` lists; `cardsMoved`: whether the open cards that may stand for its items changed. */
const altered = ({ tables, folds }: Source, changes: Changes, cardsMoved: boolean): boolean =>
  changes.has('inbox_state') || (folds === true && cardsMoved) || tables.some((table) => changes.has(table));

/**
 * The newest of every source, or the one page `after` names, as `draw` puts it together. It keeps what each source last
 * listed, so a commit reads again only the sources it can alter, and answers a new value only when that value differs.
 * With `totals`, it also counts what waits on the owner, or is High, past what is listed.
 */
function projection<V>(
  conn: Conn, now: () => number, draw: (parts: readonly Part[]) => V, { after, totals = false }: { readonly after?: InboxCursor | undefined; readonly totals?: boolean } = {},
): ViewSource<V> {
  // Set-aside pages can include any source. Watch all their tables without reading their open lists.
  const names = after === undefined ? NAMES : isAside(after.source) ? [] : [after.source];
  const parts = new Map<SourceName, Part>();
  /** Reads `name` again; answers whether what it lists changed, and whether what it could list did. */
  const refresh = (name: SourceName): { readonly listed: boolean; readonly eligible: boolean } => {
    const before = parts.get(name);
    const next = totals ? readCounted(SOURCES[name], conn, now()) : SOURCES[name].read(conn, now(), after);
    parts.set(name, next);
    return {
      listed: !isDeepStrictEqual([next.items, next.snoozed, next.more, next.totals], [before?.items, before?.snoozed, before?.more, before?.totals]), eligible: !isDeepStrictEqual(next.eligible, before?.eligible),
    };
  };
  const value = (): V => draw([...parts.values()]);
  return {
    tables: new Set(['inbox_state', ...(names.length ? names : NAMES).flatMap((name) => [...SOURCES[name].tables, ...(SOURCES[name].folds ? [QUESTION_CARDS, 'sessions'] : [])])]),
    load() {
      for (const name of names) refresh(name);
      return value();
    },
    update(current, changes: Changes) {
      // A chat that ends or is archived takes its cards with it: the questions show that, unless they were not all read.
      let cardsMoved = changes.has(QUESTION_CARDS) || (after !== undefined && changes.has('sessions'));
      let changed = false;
      for (const name of names) {
        if (!altered(SOURCES[name], changes, cardsMoved)) continue;
        const moved = refresh(name);
        changed ||= moved.listed;
        if (name === 'question') cardsMoved ||= moved.eligible || parts.get(name)?.more !== null;
      }
      if (!changed) return current;
      const next = value();
      return isDeepStrictEqual(next, current) ? current : next;
    },
  };
}

/** What the owner did with an item, and when: marked it done at `at`, or snoozed it until then. */
interface SetAside { readonly id: string; readonly kind: string; readonly entityId: string; readonly occurrence: string; readonly readAt: number | null; readonly at: number }
// Both time indexes break ties by ascending rowid. Seek the remainder of a tie and the following times separately.
const SET_ASIDE = 'SELECT CAST(rowid AS TEXT) AS id, kind, entity_id AS entityId, occurrence, read_at AS readAt';
const DONE = `${SET_ASIDE}, archived_at AS at FROM inbox_state INDEXED BY inbox_state_archived
  WHERE archived_at IS NOT NULL`;
const SNOOZED = `${SET_ASIDE}, snoozed_until AS at FROM inbox_state INDEXED BY inbox_state_snooze
  WHERE snoozed_until > $now AND archived_at IS NULL`;
function asidePage(conn: Conn, source: AsideSource, now: number, after?: InboxCursor) {
  if (after && after.source !== source) return { entries: [], more: [] };
  const archived = source === 'archived';
  const base = archived ? DONE : SNOOZED;
  const time = archived ? 'archived_at' : 'snoozed_until';
  const orderBy = `ORDER BY ${time} ${archived ? 'DESC' : 'ASC'}, rowid`;
  const query = after === undefined ? `${base} ${orderBy}` : `
    SELECT * FROM (${base} AND ${time} = $at AND rowid > $id ORDER BY rowid)
    UNION ALL SELECT * FROM (${base} AND ${time} ${archived ? '<' : '>'} $at ${orderBy})`;
  const params = { ...(archived ? {} : { $now: now }), ...(after && { $at: after.at, $id: after.id }) };
  const rows = conn.prepare(`${query} LIMIT ${LISTED + 1}`).all(params) as unknown as SetAside[];
  const last = rows[LISTED - 1];
  // Advance by raw states even if every occurrence on this page has gone stale.
  const more = last && rows.length > LISTED ? [{ source, at: last.at, id: last.id }] : [];
  return { entries: heldAside(conn, rows.slice(0, LISTED), now), more };
}
const ANSWERED = `SELECT ${QUESTION_COLUMNS}, i.updated_at AS at, ${QUESTION_OCCURRENCE} AS occurrence, substr(${card('$.answer')}, 1, ${TITLE_CHARS}) AS answer
  FROM items AS i INDEXED BY items_answered_recent CROSS JOIN sessions AS c ON c.id = i.session_id
  WHERE i.kind = 'question' AND ${card('$.state')} = 'answered' AND i.updated_at >= 0 AND i.hidden = 0 ORDER BY i.updated_at DESC, i.id DESC LIMIT ${LISTED}`;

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
  const archives = asidePage(conn, 'archived', now, after);
  const snoozes = asidePage(conn, 'snoozed', now, after);
  const done = archives.entries.map((entry) => ({ ...entry, how: 'done' as const }));
  const answered = after ? [] : (conn.prepare(ANSWERED).all() as unknown as (QuestionRow & { answer: string | null })[]).map((row) => {
    const answer = plain(row.answer, '');
    return { item: { ...questionItem(row), readAt: null }, at: row.at, how: 'answered' as const, ...(answer === '' ? {} : { answer }) };
  });
  return {
    ...listed,
    more: [...listed.more, ...archives.more, ...snoozes.more],
    done: [...done, ...answered].sort((a, b) => b.at - a.at),
    snoozed: snoozes.entries.map(({ item, at }) => ({ item, until: at })),
  };
}

/** The earliest snooze still ahead at `now`: when the view must be read again though nothing is written. */
export const earliestSnooze = (conn: Conn, now: number): number | null =>
  (conn.prepare('SELECT min(snoozed_until) AS at FROM inbox_state WHERE snoozed_until > ?').get(now) as { at: number | null }).at;

/** The `inbox` view: the newest of every source and what the owner set aside, or the one page `after` names. */
export function inboxSource(conn: Conn, now: () => number, after?: InboxCursor): ViewSource<ProjectInbox> {
  const open = projection(conn, now, combined, { after });
  if (after && !isAside(after.source)) return open;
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

/**
 * The `inbox` view as Lead reads it: the owner's first page, with exact High, Normal and Low counts of what is open and
 * not snoozed. The view counts only what it lists, so each source's older pages are read to their end.
 */
export function priorityInbox(conn: Conn, now: () => number) {
  const inbox = inboxSource(conn, now).load();
  const open = [...inbox.items];
  const older = inbox.more.filter((cursor) => !isAside(cursor.source));
  // Grows while it is walked: a page not read to its source's end adds the next one.
  for (const cursor of older) {
    const page = inboxSource(conn, now, cursor).load();
    open.push(...page.items);
    older.push(...page.more);
  }
  const counts: Record<InboxPriority, number> = { high: 0, normal: 0, low: 0 };
  for (const item of open) counts[item.priority ?? 'low'] += 1;
  return { inbox: { ...inbox, counts }, high: open.filter((item) => item.priority === 'high').sort(order) };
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
export const inboxHeadSource = (conn: Conn, now: () => number): ViewSource<InboxHead> => projection(conn, now, headOf, { totals: true });
