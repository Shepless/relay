import type { AuditProgress } from '@relay-v3/contract';
import type { BlobStore, SqlConnection } from '@relay-v3/storage';
import { liveLeadChatSql } from '../acp/usage-sync';
import { captureMail } from '../pipeline/mail';
import { saveNoticeCard } from '../pipeline/notice-card';
import { BACKGROUND_OWNER } from '../views/chat-reads';

const ENSURE_BACKGROUND_OWNER = `INSERT INTO sessions (id, agent_name, runner_kind, state, created_at, updated_at, ended_at)
  VALUES (?, 'Background', 'internal', 'closed', ?, ?, ?) ON CONFLICT (id) DO NOTHING`;

/** Makes sure the closed session exists that owns Architecture's background turns, and its mail while there is no Lead chat. */
export function ensureBackgroundOwner(conn: SqlConnection, at: number): void {
  conn.prepare(ENSURE_BACKGROUND_OWNER).run(BACKGROUND_OWNER, at, at, at);
}

interface AuditReviewCard {
  readonly runId: string;
  readonly state: 'running' | 'completed' | 'paused' | 'failed' | 'cancelled';
  readonly label: string;
  readonly checkedAreas: number;
  readonly totalAreas: number | null;
  readonly checkedFiles: number;
  readonly totalFiles: number | null;
  readonly startedAt: number;
  readonly endedAt: number | null;
  readonly runner: string | null;
  readonly model: string | null;
  readonly reason: AuditProgress['reason'];
  readonly error?: string;
  readonly issues: number | null;
  readonly boundaryBreaks: number | null;
  readonly uncoveredFolders: number | null;
}

const OPEN_CHATS = 'FROM sessions AS s INDEXED BY sessions_open';
const REVIEW_CARDS = "i.session_id = s.id AND i.item_key >= 'architecture:' AND i.item_key < 'architecture;'";
const RUNNING_CARDS = `SELECT s.id AS sessionId, json_extract(i.payload_json, '$.text') AS card
  ${OPEN_CHATS} CROSS JOIN items AS i ON ${REVIEW_CARDS}
  WHERE s.ended_at IS NULL AND s.archived_at IS NULL AND json_extract(i.payload_json, '$.state') = 'running'`;

type Counts = Pick<AuditReviewCard, 'issues' | 'boundaryBreaks' | 'uncoveredFolders'>;

const CARD_STATES: Partial<Record<AuditProgress['state'], AuditReviewCard['state']>> = {
  complete: 'completed', paused: 'paused', pausing: 'paused', failed: 'failed', superseded: 'cancelled',
};
const CARD_LABELS = { completed: 'Finished', paused: 'Paused', failed: 'Failed', cancelled: 'Stopped' } as const;

function cardFromProgress(
  progress: AuditProgress,
  counts: Counts,
  endedAt: number | null,
): AuditReviewCard {
  const state = CARD_STATES[progress.state] ?? 'running';
  const label = state !== 'running' ? CARD_LABELS[state]
    : progress.totalAreas === null ? 'Finding areas…' : `Checking ${progress.checkedAreas} of ${progress.totalAreas} areas`;
  return {
    runId: progress.runId,
    state,
    label,
    checkedAreas: progress.checkedAreas,
    totalAreas: progress.totalAreas,
    checkedFiles: progress.checkedFiles,
    totalFiles: progress.totalFiles,
    startedAt: progress.startedAt,
    endedAt,
    runner: progress.route?.runner ?? null,
    reason: progress.reason,
    model: progress.model ?? progress.route?.model ?? null,
    ...(progress.message ? { error: progress.message } : {}),
    issues: counts.issues,
    boundaryBreaks: counts.boundaryBreaks,
    uncoveredFolders: counts.uncoveredFolders,
  };
}

function reportOf(card: AuditReviewCard): string {
  const counts = [
    card.issues === null ? null : `${card.issues} open issues`,
    card.boundaryBreaks === null ? null : `${card.boundaryBreaks} boundary breaks`,
    card.uncoveredFolders === null ? null : `${card.uncoveredFolders} uncovered folders`,
  ].filter((part) => part !== null);
  return [
    'System Architecture review finished.',
    ...(counts.length > 0 ? [`${counts.join(', ')}.`] : []),
    'Read the details with architecture_read.',
  ].join('\n');
}

const OPEN_REVIEW = `INSERT INTO lead_background (kind, work_key, started_at, detail) VALUES ('review', ?, ?, '{}')
  ON CONFLICT (kind, work_key) DO NOTHING`;
const WATCH_REVIEW = "INSERT INTO lead_watch (kind, work_key, session_id) VALUES ('review', ?, ?) ON CONFLICT DO NOTHING";
const WATCHERS = `SELECT s.id FROM lead_watch AS w JOIN sessions AS s ON s.id = w.session_id
  WHERE w.kind = 'review' AND w.work_key = ? AND s.ended_at IS NULL AND s.archived_at IS NULL`;
const CLOSE_REVIEW = "DELETE FROM lead_background WHERE kind = 'review' AND work_key = ?"; // Its watchers go with it.

function saveReviewCard(conn: SqlConnection, sessionId: string, card: AuditReviewCard, at: number): void {
  saveNoticeCard(conn, sessionId, `architecture:${card.runId}`, { noticeKind: 'architecture_review', state: card.state, text: JSON.stringify(card) }, at);
}

const leadChat = (conn: SqlConnection) => conn.prepare(liveLeadChatSql).get()?.id as string | undefined;

/** Keep a started review on record until it ends. The Lead chat follows the ones the owner starts. */
export function openReview(conn: SqlConnection, runId: string, watched: boolean, at: number): void {
  conn.prepare(OPEN_REVIEW).run(runId, at);
  const lead = watched ? leadChat(conn) : undefined;
  if (lead) conn.prepare(WATCH_REVIEW).run(runId, lead);
}

/** Show how a review stands in the chats that follow it. When it ends, stop following it and, if it finished, report it once.
 *  Runs in the transaction that saved the progress, so neither can exist without the other. */
export function showReview(conn: SqlConnection, progress: AuditProgress, counts: () => Counts, at: number, blobs?: BlobStore): void {
  const ended = ['paused', 'complete', 'failed', 'superseded'].includes(progress.state);
  const watchers = conn.prepare(WATCHERS).all(progress.runId) as { id: string }[];
  if (!watchers.length && progress.state !== 'complete') {
    if (ended) conn.prepare(CLOSE_REVIEW).run(progress.runId);
    return;
  }
  const card = cardFromProgress(progress, counts(), ended ? at : null);
  for (const { id } of watchers) saveReviewCard(conn, id, card, at);
  if (!ended) return;
  conn.prepare(CLOSE_REVIEW).run(progress.runId);
  if (card.state !== 'completed') return;
  report(conn, card, at, blobs);
}

function report(conn: SqlConnection, card: AuditReviewCard, at: number, blobs?: BlobStore): void {
  const lead = leadChat(conn);
  if (!lead) ensureBackgroundOwner(conn, at);
  captureMail(conn, { kind: 'architecture.audit_ready' }, card.runId,
    { body: reportOf(card), at, eventKey: `audit:${card.runId}`, to: lead ?? BACKGROUND_OWNER }, blobs);
}

/** Close the cards and records a stopped engine left open. A review that continues by itself keeps its own. */
export function settleInterruptedReviews(conn: SqlConnection, continues: string | null, at: number): void {
  conn.transaction(() => {
    for (const { sessionId, card: text } of conn.prepare(RUNNING_CARDS).all() as { sessionId: string; card: string }[]) {
      const card = JSON.parse(text) as AuditReviewCard;
      if (card.runId === continues) continue;
      saveReviewCard(conn, sessionId, { ...card, state: 'paused', reason: 'interrupted', label: 'Interrupted', endedAt: at,
        error: 'The engine restarted while this review ran. Resume to continue.' }, at);
    }
    conn.prepare("DELETE FROM lead_background WHERE kind = 'review' AND work_key IS NOT ?").run(continues);
  });
}
