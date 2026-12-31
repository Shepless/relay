// The one writer of `agent_mail`: a body too large to keep inline goes to `blobs/`, its row keeping a short lead-in.
import { randomUUID } from 'node:crypto';
import type { eventPolicy } from '@relay-v3/contract';
import type { BlobStore, SqlConnection } from '@relay-v3/storage';

/** A mail body over this many bytes is kept in `blobs/`, its row holding a lead-in of LEAD_IN characters. */
const [MAIL_INLINE_MAX, LEAD_IN] = [3 * 1024, 200];
const ADD_MAIL = `INSERT INTO agent_mail (run_id, sender_session_id, recipient_session_id, kind, body, body_hash, created_at, event_key)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (event_key) WHERE event_key IS NOT NULL DO NOTHING RETURNING id`;

export const LEAD_MAIL_PREFIX = 'lead:';

interface Mail {
  readonly route: NonNullable<ReturnType<typeof eventPolicy>['summary']>;
  readonly eventKey: string;
  readonly to: string;
  readonly body: string;
  readonly at: number;
}

// Until their capture slices land, direct producers can keep history and scoped reminders.
// They cannot mint the reserved key that authorizes automatic Lead reports.
interface DirectMail extends Pick<Mail, 'to' | 'body' | 'at'> {
  readonly runId: string | null;
  readonly from: null;
  readonly kind: string;
  readonly eventKey?: string;
}

export function keepMail(conn: SqlConnection, mail: Mail | DirectMail, blobs?: Pick<BlobStore, 'put'>): number | null {
  if (!conn.db.isTransaction) throw new Error('Mail requires a transaction');
  const routed = 'route' in mail;
  const kind = routed ? (mail.route === 'reminder' ? 'reminder' : 'report') : mail.kind;
  if (kind !== 'report' && kind !== 'reminder') throw new Error('Invalid mail kind');
  if (routed && !/^[a-f0-9]{64}$/.test(mail.eventKey)) throw new Error('Invalid Lead event key');
  const key = routed ? LEAD_MAIL_PREFIX + mail.eventKey : mail.eventKey ?? `direct:${randomUUID()}`;
  if (!key || (!routed && key.startsWith(LEAD_MAIL_PREFIX))) throw new Error('Invalid direct mail key');
  const hash = blobs && Buffer.byteLength(mail.body) > MAIL_INLINE_MAX ? blobs.put(mail.body).hash : null;
  const body = hash === null ? mail.body : `${mail.body.slice(0, LEAD_IN)}…`;
  const row = conn.prepare(ADD_MAIL).get(routed ? null : mail.runId, null, mail.to, kind, body, hash, mail.at, key) as { id: number } | undefined;
  if (!row) return null;
  // Direct producers still schedule their own notifications. Only routed mail announces a recipient.
  conn.changed('agent_mail', routed ? mail.to : row.id);
  return row.id;
}
