// What every Inbox source is made of. A source is one statement that seeks an index newest first, joins the owner's sparse
// `inbox_state` by primary key and reads only inline columns (never `blobs/`). Rows not to be listed (snoozed, done, or
// ineligible in a way no index can tell) are passed over a page at a time, up to a bound; a source that stops there or
// fills its share says where, so the next read carries on from that place. Finished and failed work leaves the Inbox
// after `WINDOW_MS`; what still stops work never does. For the host's totals, SQL alone counts what a source holds past
// what it lists.
import {
  cleanPlainText, INBOX_TYPES, isRecordPath, type InboxCursor, type InboxHead, type InboxItem,
} from '@relay-v3/contract';
import type { SqlConnection } from '@relay-v3/storage';

export type Conn = Pick<SqlConnection, 'prepare'>;
type Capability = 'priority' | 'badge' | 'canDismiss' | 'canSnooze' | 'actions' | 'alertKey';
/** An item as a source draws it: with its capabilities, and the legacy bucket the current screens still group by. */
export type Candidate = Omit<InboxItem, 'readAt' | 'bucket' | Capability>
  & Required<Pick<InboxItem, 'bucket' | Capability>>;
export type SessionRef = NonNullable<Candidate['sessionId']>;
export type SliceRef = NonNullable<Candidate['sliceId']>;
export type RunRef = NonNullable<Candidate['runId']>;
export type MilestoneRef = NonNullable<Extract<NonNullable<InboxItem['attachment']>, { kind: 'code' }>['milestoneId']>;
export type InboxActions = Candidate['actions'];
export type SourceName = Exclude<InboxCursor['source'], 'archived' | 'snoozed'>;

/** The most items one source lists at a time. */
export const LISTED = 50;
/** Rows one statement reads, and how many statements one read of a source may take to pass over what is not listed. */
const PAGE = 100;
const PAGES = 5;
export const TITLE_CHARS = 200;
/** How long finished and failed work stays listed. */
const WINDOW_MS = 30 * 24 * 60 * 60 * 1000;
/** Before every row: a first page starts here. */
const NEWEST = { at: Number.MAX_SAFE_INTEGER, id: '' };

export const card = (path: string): string => `CASE WHEN json_valid(i.payload_json) THEN json_extract(i.payload_json, '${path}') END`;
export const CHAT_TITLE = "coalesce(nullif(c.title, ''), c.agent_name)";
export const plain = (text: string | null, fallback: string): string => cleanPlainText(text ?? '').slice(0, TITLE_CHARS) || fallback;

/** What an item of `type` shows and allows; a blocker is never dismissed, everything may be snoozed. */
export function capabilities(type: keyof typeof INBOX_TYPES, actions: InboxActions, badge?: string): Pick<Candidate, Capability> {
  const rule = INBOX_TYPES[type];
  return { priority: rule.priority, badge: badge ?? rule.badge, canDismiss: !rule.blocker, canSnooze: true, actions, alertKey: rule.alertKey };
}

export const openAction = (label: string): InboxActions => [{ verb: 'open', label }];

/**
 * The summary of the newest step of run `runId` (an SQL expression) that kept a design or a report, as the playbook
 * runner names each (`Kept <type> "<title>": <path>`).
 */
export const keptBy = (runId: string): string => `(SELECT k.summary FROM step_dispatches AS k WHERE k.rowid = (SELECT max(d.rowid) FROM step_dispatches AS d
    WHERE d.run_id = ${runId} AND d.outcome = 'succeeded' AND (instr(d.summary, 'Kept design ') > 0 OR instr(d.summary, 'Kept report ') > 0)))`;

const KEPT_LINE = /^Kept (design|report) ".*": ((?:designs|reports)\/.+)$/gm;

/** The record `summary` (from `keptBy`) names last, to open over the screen; none when it names no real record path. */
export function keptAttachment(summary: string | null): Pick<Candidate, 'attachment'> {
  const last = [...(summary ?? '').matchAll(KEPT_LINE)].at(-1);
  const [, kind, path] = last ?? [];
  if ((kind !== 'design' && kind !== 'report') || !path || !isRecordPath(path)) return {};
  return { attachment: { kind, label: kind === 'design' ? 'View design' : 'View report', path } };
}

/** One source's rows as SQL: a seek of one index, newest first by `at` then `id`. */
interface Read {
  readonly columns: string;
  readonly table: string;
  /** The index a page seeks; left out when the rows are found by their primary key. */
  readonly index?: string;
  readonly joins?: string;
  /** What the index holds: a row it excludes is never visited. */
  readonly where: string;
  readonly at: string;
  readonly id: string;
  /** The item's kind and entity id, as `inbox_state` keys it. */
  readonly kind: string;
  readonly entityId: string;
  /** Which version of the item the row is, as `inbox_state` keeps it: what the owner did with another one no longer holds. */
  readonly occurrence: string;
  /** What the index cannot tell: a row for which this is not true is visited, counted against the page and passed over. */
  readonly eligible?: string;
  /** How rows are found for entity ids `?` (one JSON array); by `id` when left out. */
  readonly match?: string;
  /** Whether it is finished or failed work, which leaves after `WINDOW_MS`. */
  readonly window?: true;
  /** Of the listed rows, which count as needing the owner, as ready to land, and as High. */
  readonly needs?: string;
  readonly ready?: string;
  readonly high?: string;
}

export interface Statements {
  readonly page: string;
  readonly rows: string;
  /** How many rows are listed in all: the page's own conditions, with no row read out. */
  readonly totals: string;
}

export function statementsOf(read: Read): Statements {
  const { columns, table, index, joins = '', at, id, kind, entityId, occurrence, eligible = '1', needs = '1', high = '0' } = read;
  const { ready = `NOT (${needs})`, match = `${id} IN (SELECT value FROM json_each(?))` } = read;
  const where = read.window ? `${read.where} AND ${at} >= $since` : read.where;
  const select = `SELECT ${columns}, ${at} AS at, ${id} AS cursorId, ${occurrence} AS occurrence, coalesce(${eligible}, 0) AS eligible`;
  const from = `FROM ${table}${index ? ` INDEXED BY ${index}` : ''} ${joins} LEFT JOIN inbox_state AS x ON x.kind = ${kind} AND x.entity_id = ${entityId}`;
  const same = `x.occurrence = ${occurrence}`;
  const hidden = `coalesce(${same} AND (x.archived_at IS NOT NULL OR x.snoozed_until > $now), 0)`;
  return {
    page: `${select}, ${hidden} AS hidden, CASE WHEN ${same} THEN x.read_at END AS readAt, x.snoozed_until AS snoozedUntil, x.archived_at AS archivedAt
  ${from}
  WHERE ${where} AND (${at}, ${id}) < (?, ?) ORDER BY ${at} DESC, ${id} DESC LIMIT ${PAGE}`,
    rows: `${select} FROM ${table} ${joins} WHERE ${where} AND ${match}`,
    totals: `SELECT count(*) FILTER (WHERE ${needs}) AS needs, count(*) FILTER (WHERE ${ready}) AS ready, count(*) FILTER (WHERE ${high}) AS high
  ${from} WHERE ${where} AND ${at} < ${NEWEST.at} AND (${eligible}) AND NOT ${hidden}`,
  };
}

/** The named values `sql` asks for, and no other: SQLite refuses one it does not name. */
const named = (sql: string, now: number): Record<string, number> => ({
  ...(sql.includes('$now') ? { $now: now } : {}),
  ...(sql.includes('$since') ? { $since: now - WINDOW_MS } : {}),
});

interface PageRow {
  readonly at: number;
  readonly cursorId: string | number;
  readonly eligible: number;
  /** Whether the owner marked this occurrence done or snoozed it past now. */
  readonly hidden: number;
  readonly readAt: number | null;
  readonly snoozedUntil: number | null;
  readonly archivedAt: number | null;
}

type SnoozedItem = InboxItem & { readonly snoozedUntil: number };

/** What a source holds in all, however few are listed. */
type Totals = Pick<InboxHead['counts'], 'needs' | 'ready'> & { readonly high: number };

/** What one source lists, and where its next page starts when it was not read to its end. */
export interface Part {
  readonly items: readonly InboxItem[];
  /** The rows passed over as still snoozed, for the host's head. */
  readonly snoozed: readonly SnoozedItem[];
  readonly more: InboxCursor | null;
  /** The rows it could have listed, hidden by the owner or not: for the questions, the cards that can stand for another item. */
  readonly eligible: readonly (string | number)[];
  /** What it holds in all, when that was asked for and is more than it lists. */
  readonly totals?: Totals;
}

export interface Source {
  /** The tables whose changes can alter what it lists. */
  readonly tables: readonly string[];
  /** Whether an open card can stand for one of its items, so a change to the open cards alters it too. */
  readonly folds?: true;
  /** Whether what it holds past its page is worth counting: it waits on the owner, or is High. */
  readonly counted?: true;
  read(conn: Conn, now: number, after?: InboxCursor): Part;
  totals(conn: Conn, now: number): Totals;
  /** The kinds of the items it lists. */
  readonly kinds: readonly string[];
  /** Its items among `entityIds` as they now stand, hidden by the owner or not, without those it would not list. */
  find(conn: Conn, entityIds: readonly string[], now: number): Candidate[];
}

/** A hidden row that is not done is snoozed: the host's head carries it, to bring it back while the engine sleeps. */
const snoozedOf = (row: PageRow, item: Candidate): SnoozedItem[] =>
  (row.archivedAt === null && row.snoozedUntil !== null ? [{ ...item, readAt: row.readAt, snoozedUntil: row.snoozedUntil }] : []);

/** The source `name` whose rows are `sql`'s pages, each drawn by `itemOf`. */
export function sourceOf<Row extends object>(
  name: SourceName, sql: Statements, itemOf: (row: Row) => Candidate, listens: Pick<Source, 'tables' | 'folds' | 'counted' | 'kinds'>,
): Source {
  const read = (conn: Conn, now: number, after: Pick<InboxCursor, 'at' | 'id'> = NEWEST): Part => {
    const items: InboxItem[] = [];
    const snoozed: SnoozedItem[] = [];
    const eligible: (string | number)[] = [];
    let last = after;
    for (let page = 0; page < PAGES; page += 1) {
      const rows = conn.prepare(sql.page).all(named(sql.page, now), last.at, last.id) as unknown as (Row & PageRow)[];
      for (const row of rows) {
        const cursor = { at: row.at, id: String(row.cursorId) };
        if (!row.eligible) {
          last = cursor;
          continue;
        }
        if (!row.hidden && items.length === LISTED) return { items, snoozed, eligible, more: { source: name, ...last } };
        const candidate = itemOf(row);
        if (!row.hidden) items.push({ ...candidate, readAt: row.readAt });
        else if (snoozed.length < LISTED) snoozed.push(...snoozedOf(row, candidate));
        eligible.push(row.cursorId);
        last = cursor;
      }
      if (rows.length < PAGE) return { items, snoozed, eligible, more: null };
    }
    return { items, snoozed, eligible, more: { source: name, ...last } };
  };
  const find = (conn: Conn, entityIds: readonly string[], now: number): Candidate[] =>
    (conn.prepare(sql.rows).all(named(sql.rows, now), JSON.stringify(entityIds)) as unknown as (Row & PageRow)[]).filter((row) => row.eligible).map(itemOf);
  const totals = (conn: Conn, now: number): Totals => conn.prepare(sql.totals).get(named(sql.totals, now)) as unknown as Totals;
  return { ...listens, read, find, totals };
}
