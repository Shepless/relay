// The one writer of `agent_mail`: a body too large to keep inline goes to `blobs/`, its row keeping a short lead-in.
import type { BlobStore, SqlConnection } from '@relay-v3/storage';

/** A mail body over this many bytes is kept in `blobs/`, its row holding a lead-in of LEAD_IN characters. */
const [MAIL_INLINE_MAX, LEAD_IN] = [3 * 1024, 200];
const ADD_MAIL = `INSERT INTO agent_mail (run_id, sender_session_id, recipient_session_id, kind, body, body_hash, created_at, event_key)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (event_key) WHERE event_key IS NOT NULL DO NOTHING RETURNING id`;

interface Mail {
  readonly runId: string | null;
  readonly from: string | null;
  readonly to: string;
  readonly kind: string;
  readonly body: string;
  readonly at: number;
  /** Names the occurrence reported, so it is mailed once however often it is written. */
  readonly eventKey?: string;
}

/**
 * Keeps one mail in the running transaction and returns its id, or null when its `eventKey` was mailed already; waking
 * its recipient is the caller's, once that commits.
 * Every production caller gives `blobs`; without it (a bare test engine) the body stays inline.
 */
export function keepMail(conn: SqlConnection, mail: Mail, blobs?: Pick<BlobStore, 'put'>): number | null {
  const hash = blobs && Buffer.byteLength(mail.body) > MAIL_INLINE_MAX ? blobs.put(mail.body).hash : null;
  const body = hash === null ? mail.body : `${mail.body.slice(0, LEAD_IN)}…`;
  const row = conn.prepare(ADD_MAIL).get(mail.runId, mail.from, mail.to, mail.kind, body, hash, mail.at, mail.eventKey ?? null) as { id: number } | undefined;
  if (!row) return null;
  conn.changed('agent_mail', row.id);
  return row.id;
}
