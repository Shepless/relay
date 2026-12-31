// Tells Lead, in its inbox, that a release was held after its step failed: the one writer of that report.
import type { BlobStore, SqlConnection } from '@relay-v3/storage';
import { releaseMembers, type ReleaseRow } from '../release/store';
import { keepMail } from './mail';
import { LEAD_CHAT } from './playbook-runner';

/** The open chat that queued the newest slice the release ships (pinned, or a legacy release's unpinned ones): the Lead that owns the train. */
const OWNING_CHAT = `SELECT s.queued_by_session_id AS id FROM slices AS s JOIN sessions AS c ON c.id = s.queued_by_session_id AND c.ended_at IS NULL AND c.archived_at IS NULL
  WHERE s.id IN (${releaseMembers('?1')}) ORDER BY s.updated_at DESC, s.id LIMIT 1`;
const FAILED_STEP = `SELECT id, step_name AS step, last_error AS error FROM step_dispatches WHERE run_id = ? AND outcome IN ('failed', 'timed_out')
  ORDER BY ended_at DESC, rowid DESC LIMIT 1`;

/**
 * Mails the Lead chat that owns `release` (else the owner's current Lead chat) why it was held; the caller's transaction,
 * the one that holds the release, makes the mail and the hold commit or fail together. Answers that chat, to wake once
 * that committed, or null when no chat is open. A long error is kept in `blobs/` by `keepMail`.
 */
export function mailReleaseHold(conn: SqlConnection, release: ReleaseRow, at: number, blobs?: Pick<BlobStore, 'put'>): string | null {
  const to = ((conn.prepare(OWNING_CHAT).get(release.id) ?? conn.prepare(LEAD_CHAT).get()) as { id: string } | undefined)?.id;
  if (to === undefined) return null;
  const failed = release.runId === null ? undefined : conn.prepare(FAILED_STEP).get(release.runId) as { id: string; step: string; error: string | null } | undefined;
  const body = `Release "${release.version ?? release.idempotencyKey}" held at ${failed?.step ?? 'a step'}: ${failed?.error ?? 'its step failed'}`;
  keepMail(conn, { runId: release.runId, from: null, to, kind: 'report', eventKey: `release-held:${release.id}:${failed?.id ?? release.runId}`, body, at }, blobs);
  return to;
}
