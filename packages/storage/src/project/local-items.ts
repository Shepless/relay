// The built-in Local backlog: small titled items an owner can close, kept apart from milestones.
import type { SqlConnection } from '../migrations/runner';

export interface LocalItem {
  readonly id: string;
  readonly title: string;
  readonly body: string;
  readonly rev: number;
  readonly closedAt: number | null;
  readonly createdAt: number;
  readonly updatedAt: number;
}

const COLUMNS = 'id, title, body, rev, closed_at AS closedAt, created_at AS createdAt, updated_at AS updatedAt';

export function createLocalItem(conn: Pick<SqlConnection, 'prepare' | 'changed'>, item: { readonly id: string; readonly title: string; readonly body?: string }, at: number): void {
  conn.prepare('INSERT INTO local_items (id, title, body, created_at, updated_at) VALUES (?, ?, ?, ?, ?)').run(item.id, item.title, item.body ?? '', at, at);
  conn.changed('local_items', item.id);
}

export function readLocalItem(conn: Pick<SqlConnection, 'prepare'>, id: string): LocalItem | undefined {
  return conn.prepare(`SELECT ${COLUMNS} FROM local_items WHERE id = ?`).get(id) as LocalItem | undefined;
}

/** Open items oldest first, served by the partial open-list index; `after` resumes just past the last item of the previous page. */
export function listOpenLocalItems(conn: Pick<SqlConnection, 'prepare'>, limit: number, after?: { readonly createdAt: number; readonly id: string }): LocalItem[] {
  const from = after ? 'AND (created_at, id) > (?, ?)' : '';
  const args = after ? [after.createdAt, after.id, limit] : [limit];
  return conn.prepare(`SELECT ${COLUMNS} FROM local_items WHERE closed_at IS NULL ${from} ORDER BY created_at, id LIMIT ?`).all(...args) as unknown as LocalItem[];
}

/** Edits an item only if the caller saw its current revision; false means someone else changed it first. */
export function editLocalItem(
  conn: Pick<SqlConnection, 'prepare' | 'changed'>,
  id: string,
  expectedRev: number,
  edit: { readonly title: string; readonly body: string },
  at: number,
): boolean {
  const result = conn.prepare('UPDATE local_items SET title = ?, body = ?, rev = rev + 1, updated_at = ? WHERE id = ? AND rev = ?').run(edit.title, edit.body, at, id, expectedRev);
  if (result.changes === 0) return false;
  conn.changed('local_items', id);
  return true;
}

/** Closes or reopens an item; false when it is already in that state or missing. */
export function setLocalItemClosed(conn: Pick<SqlConnection, 'prepare' | 'changed'>, id: string, closed: boolean, at: number): boolean {
  const sql = closed
    ? 'UPDATE local_items SET closed_at = ?, rev = rev + 1, updated_at = ? WHERE id = ? AND closed_at IS NULL'
    : 'UPDATE local_items SET closed_at = NULL, rev = rev + 1, updated_at = ? WHERE id = ? AND closed_at IS NOT NULL';
  const result = closed ? conn.prepare(sql).run(at, at, id) : conn.prepare(sql).run(at, id);
  if (result.changes === 0) return false;
  conn.changed('local_items', id);
  return true;
}
