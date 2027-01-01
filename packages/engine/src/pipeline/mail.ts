import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { eventPolicy, type DomainEvent } from '@relay-v3/contract';
import { BlobStore, DomainEventsStore, pairingLockedSql, type SqlConnection } from '@relay-v3/storage';
import { saveNoticeCard } from './notice-card';
import type { Subscription } from '../events/subscription';

const [MAIL_INLINE_MAX, LEAD_IN] = [3 * 1024, 200];
const ADD_MAIL = `INSERT INTO agent_mail (run_id, recipient_session_id, kind, body, body_hash, created_at, event_key)
  VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT (event_key) WHERE event_key IS NOT NULL DO NOTHING RETURNING id`;

export const REMINDER_NOTICE_PREFIX = 'reminder:';
export const LEAD_MAIL_PREFIX = 'lead:';
export const CONVERSATION_MAIL_PREFIX = 'conversation:';
export const leadTarget = { listener: 'lead', destination: 'primary', configRevision: 1 } as const;

interface Mail {
  readonly eventKey: string;
  readonly to: string;
  readonly body: string;
  readonly at: number;
}

type Summary = NonNullable<ReturnType<typeof eventPolicy>['summary']>;
type MailKind = 'report' | 'reminder';
/** A conversation's mail says what it is; Lead's follows from its summary route. */
type Route = { route: Summary } | { route: 'conversation'; kind: MailKind };
type Routed = Mail & { route: Summary };
type Pending = Pick<Mail, 'eventKey' | 'to'> & Route & { pending: string };
type History = Mail & { kind: 'report'; runId: string | null; from: null };
type Blobs = Pick<BlobStore, 'put'> | undefined;

const conversationRevision = 1;
const conversationKind = (event: string): MailKind => event === 'reminder.due' ? 'reminder' : 'report';
const deliveryKey = (eventId: string, scoped: boolean) => (scoped ? CONVERSATION_MAIL_PREFIX : LEAD_MAIL_PREFIX) + eventId;
const pendingKey = (eventId: string, digest: string) => `pending:${eventId}:${digest}`;

function insert(conn: SqlConnection, mail: Mail, key: string, kind: 'report' | 'reminder', runId: string | null, blobs: Blobs): number | null {
  const hash = blobs && Buffer.byteLength(mail.body) > MAIL_INLINE_MAX ? blobs.put(mail.body).hash : null;
  const body = hash === null ? mail.body : `${mail.body.slice(0, LEAD_IN)}…`;
  const row = conn.prepare(ADD_MAIL).get(runId, mail.to, kind, body, hash, mail.at, key);
  return row ? Number(row.id) : null;
}

function promotePending(conn: SqlConnection, mail: Pending, key: string, kind: 'report' | 'reminder'): number {
  const row = conn.prepare(`UPDATE agent_mail SET recipient_session_id = ?1, event_key = ?2
    WHERE event_key = ?3 AND kind = ?4 AND (?5 = 0 OR recipient_session_id = ?1)
      AND read_at IS NULL AND wake_turn_id IS NULL RETURNING id`)
    .get(mail.to, key, pendingKey(mail.eventKey, mail.pending), kind,
      Number(mail.route === 'conversation'));
  if (!row) throw new Error('Missing pending mail');
  conn.changed('agent_mail', mail.to);
  return Number(row.id);
}

/** History has no wake authority. Only a receipt consumer can promote a pending occurrence. */
export function keepMail(conn: SqlConnection, mail: Routed | Pending | History, blobs?: Blobs): number | null {
  if (!conn.db.isTransaction) throw new Error('Mail requires a transaction');
  if (!mail.eventKey.trim()) throw new Error('Missing mail event key');
  if (!('route' in mail)) {
    const id = insert(conn, mail, `history:${mail.eventKey}`, 'report', mail.runId, blobs);
    if (id !== null) conn.changed('agent_mail', id);
    return id;
  }
  const scoped = mail.route === 'conversation';
  if (!/^[a-f0-9]{64}$/.test(mail.eventKey)) throw new Error('Invalid mail event key');
  const kind = mail.route === 'conversation' ? mail.kind : mail.route === 'reminder' ? 'reminder' : 'report';
  const key = deliveryKey(mail.eventKey, scoped);
  if ('pending' in mail) return promotePending(conn, mail, key, kind);
  const id = insert(conn, mail, key, kind, null, blobs);
  if (id !== null) conn.changed('agent_mail', mail.to);
  return id;
}

/** Keep the immutable body (including its sweep-protected blob) once, alongside the source change.
 * The pending key cannot wake anyone. Settlement addresses the row and grants its final key atomically. */
export function captureMail(conn: SqlConnection, event: DomainEvent, subject: string, mail: Mail, blobs: Blobs): number | null {
  if (!mail.eventKey.trim()) throw new Error('Missing mail event key');
  const policy = eventPolicy(event);
  const route = policy.subscribers.includes('conversation') ? 'conversation' : policy.summary;
  if (!route) throw new Error('Event has no mail route');
  const scoped = route === 'conversation';
  const target = scoped ? { listener: 'conversation', destination: mail.to, configRevision: conversationRevision } as const : leadTarget;
  // record() only uses inline metadata, even for callers without a file store.
  const store = new DomainEventsStore(conn, blobs instanceof BlobStore ? blobs : new BlobStore(tmpdir(), 0));
  const kind = scoped ? conversationKind(event.kind) : route === 'reminder' ? 'reminder' : 'report';
  const pendingMail = createHash('sha256').update(mail.body).digest('hex');
  const eventId = store.record({
    ...event, subject, occurrence: mail.eventKey, occurredAt: mail.at, schemaVersion: 1, payload: { pendingMail },
  }, [target]);
  if (conn.prepare('SELECT 1 FROM agent_mail WHERE event_key = ?').get(deliveryKey(eventId, scoped))) return null;
  const id = insert(conn, mail, pendingKey(eventId, pendingMail), kind, null, blobs);
  if (id !== null) {
    if (event.kind === 'reminder.due') announceReminder(conn, mail, id);
    conn.changed('agent_mail', id);
  }
  return id;
}

/** Give the owner a real read position before a wake can run. The mail id survives receipt settlement. */
function announceReminder(conn: SqlConnection, mail: Omit<Mail, 'eventKey'>, id: number): void {
  const key = REMINDER_NOTICE_PREFIX + id;
  const text = mail.body.length > LEAD_IN ? `${mail.body.slice(0, LEAD_IN)}…` : mail.body;
  saveNoticeCard(conn, mail.to, key, { noticeKind: 'reminder', state: 'due', text }, mail.at);
  conn.prepare(`UPDATE sessions SET last_notify_ordinal = i.ordinal, last_urgent_ordinal = i.ordinal,
      last_reply_preview = ?, updated_at = max(sessions.updated_at, ?)
    FROM items AS i WHERE sessions.id = ? AND i.session_id = sessions.id AND i.item_key = ?`)
    .run(text, mail.at, mail.to, key);
  conn.changed('sessions', mail.to);
}

/** Older pending mail, including mail moved to the primary, predates notice capture.
 * Restore its read position without claiming it or waking the recipient. */
export function restoreReminderNotices(conn: SqlConnection): void {
  const page = conn.prepare(`SELECT m.id, m.recipient_session_id AS recipient, m.body, m.created_at AS at
    FROM agent_mail AS m INDEXED BY agent_mail_unread
    WHERE (m.recipient_session_id, m.id) > (?, ?) AND m.read_at IS NULL AND m.wake_turn_id IS NULL
      AND m.kind = 'reminder' AND NOT EXISTS (SELECT 1 FROM items AS i
        WHERE i.session_id = m.recipient_session_id AND i.item_key = ? || m.id)
    ORDER BY m.recipient_session_id, m.id LIMIT 100`);
  let recipient = '';
  let id = 0;
  for (;;) {
    const rows = page.all(recipient, id, REMINDER_NOTICE_PREFIX) as { id: number; recipient: string; body: string; at: number }[];
    if (!rows.length) return;
    conn.transaction(() => {
      for (const row of rows) {
        announceReminder(conn, { to: row.recipient, body: row.body, at: row.at }, row.id);
        recipient = row.recipient;
        id = row.id;
      }
    });
    if (rows.length < 100) return;
  }
}

export function conversationListener(conn: SqlConnection): Subscription {
  const eligible = conn.prepare(`SELECT 1 FROM sessions WHERE id = ? AND is_primary_lead = 0
    AND parent_session_id IS NULL AND dispatch_id IS NULL AND ended_at IS NULL AND state <> 'closed'
    AND NOT ${pairingLockedSql('sessions.id')}`);
  return {
    revision: id => eligible.get(id) ? conversationRevision : null,
    async prepare({ eventId, destination, fact, signal }) {
      const pending = fact.payload.pendingMail;
      if (!['reminder.due', 'playbook.completed', 'playbook.failed'].includes(fact.kind) || !('scope' in fact) || fact.scope !== 'conversation' ||
        typeof pending !== 'string' || !/^[a-f0-9]{64}$/.test(pending)) return 'dead';
      return () => {
        if (signal.aborted) return 'skipped';
        keepMail(conn, { route: 'conversation', kind: conversationKind(fact.kind), eventKey: eventId, to: destination, pending });
        return 'delivered';
      };
    },
  };
}
