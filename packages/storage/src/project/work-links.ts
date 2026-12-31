// The single link between a backlog item (by its source key) and the plan, quick task or pairing chat started from it.
import type { SqlConnection } from '../migrations/runner';

export interface WorkItemKey {
  readonly source: string;
  readonly namespace: string;
  readonly remoteId: string;
}

export interface WorkLink extends WorkItemKey {
  readonly id: string;
  readonly kind: string;
  readonly requestId: string;
  readonly requestDigest: string;
  readonly sliceId: string | null;
  readonly sessionId: string | null;
  readonly milestoneId: string | null;
  readonly snapshotHash: string | null;
  readonly remoteRev: string;
  readonly targetJson: string | null;
  readonly createdAt: number;
  readonly endedAt: number | null;
}

/** Exactly one of the three owners; the table's CHECK refuses zero or several. */
export type WorkLinkOwner = { readonly sliceId: string } | { readonly sessionId: string } | { readonly milestoneId: string };

const COLUMNS = `id, kind, source, namespace, remote_id AS remoteId, request_id AS requestId, request_digest AS requestDigest,
  slice_id AS sliceId, session_id AS sessionId, milestone_id AS milestoneId, snapshot_hash AS snapshotHash,
  remote_rev AS remoteRev, target_json AS targetJson, created_at AS createdAt, ended_at AS endedAt`;

/**
 * A view's column holding its owner's live link as a JSON item key (null when unlinked): `owner` is the link's owner
 * column and `outer` the view's column it must equal, so each row is one lookup on that owner's index.
 */
export const linkedKeyColumn = (owner: 'milestone_id' | 'slice_id' | 'session_id', outer: string): string =>
  `(SELECT json_object('source', source, 'namespace', namespace, 'remoteId', remote_id) FROM work_links WHERE ${owner} = ${outer} AND ended_at IS NULL LIMIT 1)`;

/** The item key `linkedKeyColumn` read; undefined when the owner has no live link. */
export const linkedKeyOf = (json: string | null): WorkItemKey | undefined => (json === null ? undefined : (JSON.parse(json) as WorkItemKey));

export function insertWorkLink(
  conn: Pick<SqlConnection, 'prepare' | 'changed'>,
  link: WorkItemKey & { readonly id: string; readonly kind: string; readonly requestId: string; readonly requestDigest: string; readonly owner: WorkLinkOwner; readonly snapshotHash?: string; readonly remoteRev?: string; readonly targetJson?: string },
  at: number,
): void {
  const o = link.owner as { sliceId?: string; sessionId?: string; milestoneId?: string };
  conn
    .prepare(
      `INSERT INTO work_links (id, kind, source, namespace, remote_id, request_id, request_digest, slice_id, session_id, milestone_id, snapshot_hash, remote_rev, target_json, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(link.id, link.kind, link.source, link.namespace, link.remoteId, link.requestId, link.requestDigest, o.sliceId ?? null, o.sessionId ?? null, o.milestoneId ?? null, link.snapshotHash ?? null, link.remoteRev ?? '', link.targetJson ?? null, at);
  conn.changed('work_links', link.id);
}

/** Every link started from one backlog item, newest first. */
export function linksForItem(conn: Pick<SqlConnection, 'prepare'>, key: WorkItemKey): WorkLink[] {
  return conn.prepare(`SELECT ${COLUMNS} FROM work_links WHERE source = ? AND namespace = ? AND remote_id = ? ORDER BY created_at DESC, id`).all(key.source, key.namespace, key.remoteId) as unknown as WorkLink[];
}

/** The live link for the plan, quick task, pairing chat or milestone, if any. */
export function linkForOwner(conn: Pick<SqlConnection, 'prepare'>, owner: WorkLinkOwner): WorkLink | undefined {
  const [column, value] = 'sliceId' in owner ? ['slice_id', owner.sliceId] : 'sessionId' in owner ? ['session_id', owner.sessionId] : ['milestone_id', owner.milestoneId];
  return conn.prepare(`SELECT ${COLUMNS} FROM work_links WHERE ${column} = ? AND ended_at IS NULL`).get(value) as WorkLink | undefined;
}

/** The link a start request made, if that request was served before. */
export function linkForRequest(conn: Pick<SqlConnection, 'prepare'>, requestId: string): WorkLink | undefined {
  return conn.prepare(`SELECT ${COLUMNS} FROM work_links WHERE request_id = ?`).get(requestId) as WorkLink | undefined;
}

/** A quick task promoted into a plan: its link now belongs to the plan's milestone, keeping its item key and request. */
export function moveLinkToPlan(conn: Pick<SqlConnection, 'prepare' | 'changed'>, sliceId: string, milestoneId: string): void {
  const moved = conn.prepare("UPDATE work_links SET slice_id = NULL, milestone_id = ?, kind = 'plan' WHERE slice_id = ? AND ended_at IS NULL RETURNING id").all(milestoneId, sliceId) as { id: string }[];
  for (const { id } of moved) conn.changed('work_links', id);
}
