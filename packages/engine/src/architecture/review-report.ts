// What a chat that asked for a background Architecture review is told: its live `architecture_review` card and, once the
// review ends, the report mailed to wake it.
import type { RpcOutput } from '@relay-v3/contract';
import type { BlobStore, SqlConnection } from '@relay-v3/storage';
import { saveNoticeCard } from '../pipeline/notice-card';
import { keepMail } from '../pipeline/mail';
import type { ReviewDepth } from './review';

type ArchitectureView = RpcOutput<'architecture.get'>;

export interface ReviewCardRoute {
  readonly runner: string | null;
  readonly model: string | null;
  readonly effort: string | null;
}

interface ReviewStats {
  readonly findings: number;
  readonly trouble: number;
  readonly watch: number;
  readonly patterns: number;
  readonly filesRead: number | null;
  readonly healthPct: number;
}

interface ReviewCard extends ReviewCardRoute {
  readonly runId: string;
  readonly state: 'running' | 'completed' | 'failed' | 'cancelled';
  readonly depth: ReviewDepth;
  readonly label: string;
  readonly progressPct: number;
  readonly startedAt: number;
  readonly endedAt: number | null;
  readonly stats?: ReviewStats;
  /** Why it failed, or what a finished review left out. */
  readonly error?: string;
}

/** How one review ended: with the view it left, or with why it did not. */
export type ReviewEnd =
  | { readonly state: 'completed'; readonly view: ArchitectureView }
  | { readonly state: 'failed'; readonly error: string }
  | { readonly state: 'cancelled' };

const SESSION = 'SELECT 1 AS yes FROM sessions WHERE id = ?';

function statsOf(view: ArchitectureView): ReviewStats {
  const open = view.findings.filter((finding) => !finding.keptAsIs && finding.status !== 'may_be_fixed');
  return {
    findings: open.length, trouble: open.filter((f) => f.severity === 'trouble').length, watch: open.filter((f) => f.severity === 'watch').length,
    patterns: view.patterns?.length ?? 0, filesRead: view.review?.filesRead ?? null, healthPct: view.healthPct,
  };
}

/** What a completed review did not do: its failed passes, or that nothing needed reviewing. */
function noteOf(view: ArchitectureView, startedAt: number): string | undefined {
  if (view.checking.error) return view.checking.error;
  return view.review && view.review.reviewedAt >= startedAt ? undefined : 'Nothing changed since the last review, so no AI pass ran.';
}

/** The card of a review as it ended. */
export function endedCard(card: Omit<ReviewCard, 'state' | 'endedAt'>, end: ReviewEnd, endedAt: number): ReviewCard {
  if (end.state === 'failed') return { ...card, state: 'failed', endedAt, error: end.error };
  if (end.state === 'cancelled') return { ...card, state: 'cancelled', endedAt, label: 'Cancelled' };
  const note = noteOf(end.view, card.startedAt);
  return { ...card, state: 'completed', endedAt, progressPct: 100, label: 'Finished', stats: statsOf(end.view), ...(note ? { error: note } : {}) };
}

function reportOf(card: ReviewCard): string {
  const name = `Architecture ${card.depth === 'deep' ? 'Deep audit' : 'Fast review'}`;
  if (card.state === 'cancelled') return `${name} was cancelled.`;
  if (card.state === 'failed') return `${name} failed: ${card.error}`;
  const { findings, trouble, watch, patterns, filesRead, healthPct } = card.stats!;
  return [
    `${name} finished.`,
    `${findings} open findings (${trouble} trouble, ${watch} watch), ${patterns} approaches, ${healthPct}% healthy${filesRead === null ? '' : `, ${filesRead} files read`}.`,
    ...(card.error ? [card.error] : []),
    'Read the details with architecture_read.',
  ].join('\n');
}

/** Writes the card into chat `sessionId`, inside the caller's transaction; nowhere once that chat is gone. */
export function saveReviewCard(conn: SqlConnection, sessionId: string, card: ReviewCard, at: number): boolean {
  if (!conn.prepare(SESSION).get(sessionId)) return false;
  saveNoticeCard(conn, sessionId, `architecture:${card.runId}`, { noticeKind: 'architecture_review', state: card.state, text: JSON.stringify(card) }, at);
  return true;
}

/** Settles the chat's card and mails it the report, together; answers whether there is a chat to wake. */
export function reportReview(conn: SqlConnection, sessionId: string, card: ReviewCard, at: number, blobs?: BlobStore): boolean {
  return conn.transaction(() => {
    if (!saveReviewCard(conn, sessionId, card, at)) return false;
    keepMail(conn, { runId: null, from: null, to: sessionId, kind: 'report', body: reportOf(card), at }, blobs);
    return true;
  });
}
