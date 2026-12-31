// Relay Local: the built-in backlog over `local_items`. An item stores no status of its own; its progress is read from the
// plans, quick tasks and pairing chats attached to it through `work_links`, so there is nothing to drift out of step.
import type { Brief, Detail, Fault, Key, Row, WorkPage, WorkResult, WorkSourceAdapter } from '@relay-v3/contract';
import { randomUUID } from 'node:crypto';
import { createLocalItem, editLocalItem, listOpenLocalItems, readLocalItem, type LocalItem, type SqlConnection } from '@relay-v3/storage';
import { attachedProgress } from './handlers';

const LOCAL_SOURCE = 'relay-local';

const fail = (code: Fault['code'], message: string): WorkResult<never> => ({ ok: false, fault: { code, message } });
const ok = <T>(value: T): WorkResult<T> => ({ ok: true, value });

const keyOf = (item: LocalItem): Key => ({ source: LOCAL_SOURCE, namespace: '', remoteId: item.id });
const rowOf = (item: LocalItem, progress: Row['progress']): Row => ({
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
    const progress = attachedProgress(this.conn, LOCAL_SOURCE, '', items.map((item) => item.id));
    const last = items.at(-1);
    return ok({ rows: items.map((item) => rowOf(item, progress(item.id))), next: found.length > limit && last ? cursorOf(last) : null });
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
    return { row: rowOf(item, attachedProgress(this.conn, LOCAL_SOURCE, '', [item.id])(item.id)), body: item.body, rev: String(item.rev) };
  }
}
