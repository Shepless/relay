import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { eventPolicy, type DomainEvent } from '@relay-v3/contract';
import { BlobStore, DomainEventsStore, type SqlConnection } from '@relay-v3/storage';

const [MAIL_INLINE_MAX, LEAD_IN] = [3 * 1024, 200];
const ADD_MAIL = `INSERT INTO agent_mail (run_id, recipient_session_id, kind, body, body_hash, created_at, event_key)
  VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT (event_key) WHERE event_key IS NOT NULL DO NOTHING RETURNING id`;

export const LEAD_MAIL_PREFIX = 'lead:';
export const leadTarget = { listener: 'lead', destination: 'primary', configRevision: 1 } as const;

interface Mail {
  readonly eventKey: string;
  readonly to: string;
  readonly body: string;
  readonly at: number;
}

type Summary = NonNullable<ReturnType<typeof eventPolicy>['summary']>;
type Routed = Mail & { route: Summary | 'conversation' };
type Pending = Pick<Mail, 'eventKey' | 'to'> & { route: Summary; pending: string };
type History = Mail & { kind: 'report'; runId: string | null; from: null };
type Blobs = Pick<BlobStore, 'put'> | undefined;

const pendingKey = (eventId: string, digest: string) => `pending:${eventId}:${digest}`;

function insert(conn: SqlConnection, mail: Mail, key: string, kind: 'report' | 'reminder', runId: string | null, blobs: Blobs): number | null {
  const hash = blobs && Buffer.byteLength(mail.body) > MAIL_INLINE_MAX ? blobs.put(mail.body).hash : null;
  const body = hash === null ? mail.body : `${mail.body.slice(0, LEAD_IN)}…`;
  const row = conn.prepare(ADD_MAIL).get(runId, mail.to, kind, body, hash, mail.at, key);
  return row ? Number(row.id) : null;
}

function promotePending(conn: SqlConnection, mail: Pending, key: string, kind: 'report' | 'reminder'): number {
  const row = conn.prepare(`UPDATE agent_mail SET recipient_session_id = ?, event_key = ?
    WHERE event_key = ? AND kind = ? AND read_at IS NULL AND wake_turn_id IS NULL RETURNING id`)
    .get(mail.to, key, pendingKey(mail.eventKey, mail.pending), kind);
  if (!row) throw new Error('Missing pending Lead mail');
  conn.changed('agent_mail', mail.to);
  return Number(row.id);
}

/** History has no wake authority. Only the Lead consumer can promote a pending occurrence. */
export function keepMail(conn: SqlConnection, mail: Routed | Pending | History, blobs?: Blobs): number | null {
  if (!conn.db.isTransaction) throw new Error('Mail requires a transaction');
  if (!mail.eventKey.trim()) throw new Error('Missing mail event key');
  if (!('route' in mail)) {
    const id = insert(conn, mail, `history:${mail.eventKey}`, 'report', mail.runId, blobs);
    if (id !== null) conn.changed('agent_mail', id);
    return id;
  }
  const scoped = mail.route === 'conversation';
  if (!scoped && !/^[a-f0-9]{64}$/.test(mail.eventKey)) throw new Error('Invalid Lead event key');
  const kind = scoped || mail.route === 'reminder' ? 'reminder' : 'report';
  const key = (scoped ? 'conversation:' : LEAD_MAIL_PREFIX) + mail.eventKey;
  if ('pending' in mail) return promotePending(conn, mail, key, kind);
  const id = insert(conn, mail, key, kind, null, blobs);
  if (id !== null) conn.changed('agent_mail', mail.to);
  return id;
}

/** Keep the immutable body (including its sweep-protected blob) once, alongside the source change.
 * The pending key cannot wake anyone. Settlement addresses the row and grants its final key atomically. */
export function captureMail(conn: SqlConnection, event: DomainEvent, subject: string, mail: Mail, blobs: Blobs): number | null {
  if (!mail.eventKey.trim()) throw new Error('Missing mail event key');
  const route = eventPolicy(event).summary;
  if (!route) throw new Error('Event has no Lead route');
  // record() only uses inline metadata, even for callers without a file store.
  const store = new DomainEventsStore(conn, blobs instanceof BlobStore ? blobs : new BlobStore(tmpdir(), 0));
  const pendingMail = createHash('sha256').update(mail.body).digest('hex');
  const eventId = store.record({
    ...event, subject, occurrence: mail.eventKey, occurredAt: mail.at, schemaVersion: 1, payload: { pendingMail },
  }, [leadTarget]);
  if (conn.prepare('SELECT 1 FROM agent_mail WHERE event_key = ?').get(LEAD_MAIL_PREFIX + eventId)) return null;
  const id = insert(conn, mail, pendingKey(eventId, pendingMail), route === 'reminder' ? 'reminder' : 'report', null, blobs);
  if (id !== null) conn.changed('agent_mail', id);
  return id;
}
