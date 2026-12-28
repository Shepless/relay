// Relay Local: the built-in backlog over `local_items`. An item stores no status of its own; its progress is read from the
// plans, quick tasks and pairing chats attached to it through `work_links`, so there is nothing to drift out of step.
import type { Brief, Detail, Fault, Key, Row, WorkPage, WorkResult, WorkSourceAdapter } from '@relay-v3/contract';
import { randomUUID } from 'node:crypto';
import { createLocalItem, editLocalItem, listOpenLocalItems, readLocalItem, type LocalItem, type SqlConnection } from '@relay-v3/storage';

const LOCAL_SOURCE = 'relay-local';
const DONE_STATES = new Set(['completed', 'released']);

const fail = (code: Fault['code'], message: string): WorkResult<never> => ({ ok: false, fault: { code, message } });
const ok = <T>(value: T): WorkResult<T> => ({ ok: true, value });

type Progress = Row['progress'];

/**
 * The state of every slice behind each attached link, one query for a whole page. A link to a quick task or plan names its
 * slice, a pairing chat reaches its slice once handed off, a milestone link covers all of the milestone's slices.
 */
function slicesByItem(conn: SqlConnection, ids: readonly string[]): Map<string, Map<string, (string | null)[]>> {
  const rows = conn
    .prepare(
      `SELECT l.remote_id AS itemId, l.id AS linkId, COALESCE(s.state, ps.state, ms.state) AS state
       FROM work_links l
       LEFT JOIN slices s ON s.id = l.slice_id
       LEFT JOIN worktree_sessions ws ON ws.session_id = l.session_id
       LEFT JOIN slices ps ON ps.id = ws.slice_id
       LEFT JOIN slices ms ON ms.milestone_id = l.milestone_id
       WHERE l.source = ? AND l.namespace = '' AND l.ended_at IS NULL AND l.remote_id IN (${ids.map(() => '?').join(',')})`,
    )
    .all(LOCAL_SOURCE, ...ids) as { itemId: string; linkId: string; state: string | null }[];
  const byItem = new Map<string, Map<string, (string | null)[]>>();
  for (const { itemId, linkId, state } of rows) {
    const links = byItem.get(itemId) ?? new Map<string, (string | null)[]>();
    links.set(linkId, [...(links.get(linkId) ?? []), state]);
    byItem.set(itemId, links);
  }
  return byItem;
}

function progressOf(links: Map<string, (string | null)[]> | undefined): Progress {
  if (!links || links.size === 0) return 'not_started';
  const finished = [...links.values()].every((states) => states.every((state) => state !== null && DONE_STATES.has(state)));
  return finished ? 'done' : 'in_progress';
}

const keyOf = (item: LocalItem): Key => ({ source: LOCAL_SOURCE, namespace: '', remoteId: item.id });
const rowOf = (item: LocalItem, progress: Progress): Row => ({
  key: keyOf(item), title: item.title, open: item.closedAt === null, progress, updatedAt: new Date(item.updatedAt).toISOString(),
});

/** Opaque to callers; the item's creation time and id, so the next page starts just past it. */
const cursorOf = (item: LocalItem): string => `${item.createdAt}:${item.id}`;
function afterOf(cursor: string | null): { createdAt: number; id: string } | undefined {
  if (cursor === null) return undefined;
  const at = cursor.indexOf(':');
  const createdAt = Number(cursor.slice(0, at));
  return at > 0 && Number.isFinite(createdAt) ? { createdAt, id: cursor.slice(at + 1) } : undefined;
}

const isLocal = (key: Key): boolean => key.source === LOCAL_SOURCE && key.namespace === '';

export class LocalWorkSource implements WorkSourceAdapter {
  readonly capabilities = { edit: true } as const;

  constructor(private readonly conn: SqlConnection, private readonly now: () => number = Date.now) {}

  async list({ cursor, limit }: { readonly cursor: string | null; readonly limit: number }): Promise<WorkResult<WorkPage>> {
    if (cursor !== null && afterOf(cursor) === undefined) return fail('not_found', 'That page of the backlog is no longer there.');
    const found = listOpenLocalItems(this.conn, limit + 1, afterOf(cursor));
    const items = found.slice(0, limit);
    const progress = items.length > 0 ? slicesByItem(this.conn, items.map((item) => item.id)) : new Map();
    const last = items.at(-1);
    return ok({ rows: items.map((item) => rowOf(item, progressOf(progress.get(item.id)))), next: found.length > limit && last ? cursorOf(last) : null });
  }

  async read(key: Key): Promise<WorkResult<Detail>> {
    const item = this.find(key);
    return item ? ok(this.detail(item)) : fail('not_found', 'That backlog item is gone.');
  }

  async create({ title, body }: { readonly title: string; readonly body: string }): Promise<WorkResult<Detail>> {
    const id = randomUUID();
    this.conn.transaction(() => createLocalItem(this.conn, { id, title, body }, this.now()));
    return ok(this.detail(readLocalItem(this.conn, id) as LocalItem));
  }

  async edit(key: Key, brief: Brief): Promise<WorkResult<Detail>> {
    // Guard ownership before writing: a foreign key whose remoteId matches a local row must never touch it.
    if (!isLocal(key)) return fail('not_found', 'That backlog item is gone.');
    const rev = Number(brief.rev);
    const saved = Number.isInteger(rev) && this.conn.transaction(() => editLocalItem(this.conn, key.remoteId, rev, brief, this.now()));
    const item = this.find(key);
    if (!item) return fail('not_found', 'That backlog item is gone.');
    return saved ? ok(this.detail(item)) : fail('conflict', 'This item changed since you opened it. Reload to see the latest.');
  }

  private find(key: Key): LocalItem | undefined {
    return isLocal(key) ? readLocalItem(this.conn, key.remoteId) : undefined;
  }

  private detail(item: LocalItem): Detail {
    return { row: rowOf(item, progressOf(slicesByItem(this.conn, [item.id]).get(item.id))), body: item.body, rev: String(item.rev) };
  }
}
