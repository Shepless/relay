// What a chat that asked for a background Architecture review is told: its live `architecture_review` card and, once the
// review ends, the report mailed to wake it.
import {
  ARCHITECTURE_EXCEPTIONS_LABEL, ARCHITECTURE_SEVERITY_LABELS, ARCHITECTURE_STATUS_LABELS, architectureKindLabel, type RpcOutput,
} from '@relay-v3/contract';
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
  readonly bugs: number;
  readonly structure: number;
  readonly patterns: number;
  readonly filesRead: number | null;
  readonly healthPct: number;
  /** The open findings by type and the approaches by verdict, in the owner's words. */
  readonly breakdown: readonly string[];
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
  /** Set when some passes failed, with how far the audit got. */
  readonly incomplete?: boolean;
  readonly reached?: string;
}

/** How one review ended: with the view it left, or with why it did not. */
export type ReviewEnd =
  | { readonly state: 'completed'; readonly view: ArchitectureView }
  | { readonly state: 'failed'; readonly error: string }
  | { readonly state: 'cancelled' };

const RESTARTED = 'The engine restarted while this review ran.';
/** The open chats, and the range of `items (session_id, item_key)` holding a chat's review cards: neither reads other items. */
const OPEN_CHATS = 'FROM sessions AS s INDEXED BY sessions_open';
const REVIEW_CARDS = "i.session_id = s.id AND i.item_key >= 'architecture:' AND i.item_key < 'architecture;'";
const RUNNING_CARDS = `SELECT s.id AS sessionId, json_extract(i.payload_json, '$.text') AS card
  ${OPEN_CHATS} CROSS JOIN items AS i ON ${REVIEW_CARDS}
  WHERE s.ended_at IS NULL AND json_extract(i.payload_json, '$.state') = 'running'`;
const UNREAD_REPORTS = `SELECT s.id ${OPEN_CHATS} WHERE s.ended_at IS NULL
  AND EXISTS (SELECT 1 FROM agent_mail AS m WHERE m.recipient_session_id = s.id AND m.read_at IS NULL)
  AND EXISTS (SELECT 1 FROM items AS i WHERE ${REVIEW_CARDS})`;
const SESSION = 'SELECT 1 AS yes FROM sessions WHERE id = ?';

/** `Bug risk: 2, Duplicate code: 1`: how often each label occurs, in first-seen order. */
function tally(labels: readonly string[]): string {
  const counts = new Map<string, number>();
  for (const label of labels) counts.set(label, (counts.get(label) ?? 0) + 1);
  return [...counts].map(([label, n]) => `${label}: ${n}`).join(', ');
}

function breakdownOf(open: ArchitectureView['findings'], patterns: NonNullable<ArchitectureView['patterns']>): string[] {
  const exceptions = patterns.reduce((sum, pattern) => sum + pattern.driftCount, 0);
  return [
    ...(open.length > 0 ? [`Findings by type — ${tally(open.map((finding) => architectureKindLabel(finding.kind)))}.`] : []),
    ...(patterns.length > 0 ? [`Approaches — ${tally(patterns.map((pattern) => ARCHITECTURE_STATUS_LABELS[pattern.status]))}.`] : []),
    ...(exceptions > 0 ? [`${ARCHITECTURE_EXCEPTIONS_LABEL}: ${exceptions}.`] : []),
  ];
}

function statsOf(view: ArchitectureView): ReviewStats {
  const open = view.findings.filter((finding) => !finding.keptAsIs && finding.status !== 'may_be_fixed');
  return {
    findings: open.length, trouble: open.filter((f) => f.severity === 'trouble').length, watch: open.filter((f) => f.severity === 'watch').length,
    bugs: view.bugCount ?? 0, structure: view.structureCount ?? 0, patterns: view.patterns?.length ?? 0, filesRead: view.review?.filesRead ?? null, healthPct: view.healthPct,
    breakdown: breakdownOf(open, view.patterns ?? []),
  };
}

/** What a completed review did not do: its failed passes, or that nothing needed reviewing. */
function noteOf(view: ArchitectureView, startedAt: number): string | undefined {
  if (view.checking.error) return view.checking.error;
  return view.review && view.review.reviewedAt >= startedAt ? undefined : 'Nothing changed since the last review, so no AI pass ran.';
}

type AuditRoute = NonNullable<ArchitectureView['review']>['deepAudit'];

const routeName = (route: { readonly runner: string; readonly model: string } | null): string =>
  (route ? `${route.runner}/${route.model}` : 'not run');

/** How far a partly finished audit got, from what it saved itself; nothing when it saved no record, as an earlier audit's
 *  record (and its models) says nothing about this run. */
function reachedOf(view: ArchitectureView, startedAt: number): string | undefined {
  const review = view.review;
  const audit: AuditRoute = review && review.reviewedAt >= startedAt ? review.deepAudit : undefined;
  if (audit?.state !== 'partial') return undefined;
  return `Read ${audit.covered} of ${audit.files} files (${audit.completedChunks} of ${audit.chunks} folder groups). `
    + `Architect: ${routeName(audit.architect)}. Code Reader: ${routeName(audit.reader)}.`;
}

/** The card of a review as it ended. */
export function endedCard(card: Omit<ReviewCard, 'state' | 'endedAt'>, end: ReviewEnd, endedAt: number): ReviewCard {
  if (end.state === 'failed') return { ...card, state: 'failed', endedAt, error: end.error };
  if (end.state === 'cancelled') return { ...card, state: 'cancelled', endedAt, label: 'Cancelled' };
  const note = noteOf(end.view, card.startedAt);
  // A partly failed audit keeps the share it got through, and is never called finished.
  const incomplete = end.view.checking.error !== null;
  const reached = incomplete ? reachedOf(end.view, card.startedAt) : undefined;
  return {
    ...card, state: 'completed', endedAt, progressPct: incomplete ? card.progressPct : 100, label: incomplete ? 'Incomplete' : 'Finished',
    stats: statsOf(end.view), ...(note ? { error: note } : {}), ...(incomplete ? { incomplete: true, ...(reached ? { reached } : {}) } : {}),
  };
}

function reportOf(card: ReviewCard): string {
  const name = `Architecture ${card.depth === 'deep' ? 'Deep audit' : 'Fast review'}`;
  if (card.state === 'cancelled') return `${name} was cancelled.`;
  if (card.state === 'failed') return `${name} failed: ${card.error}`;
  const { findings, trouble, watch, bugs, structure, patterns, filesRead, healthPct, breakdown } = card.stats!;
  const { trouble: high, watch: minor } = ARCHITECTURE_SEVERITY_LABELS;
  return [
    card.incomplete ? `${name} is incomplete: what is below is partial.` : `${name} finished.`,
    ...(card.reached ? [card.reached] : []),
    `${findings} open findings (${high}: ${trouble}, ${minor}: ${watch}; ${bugs} bugs, ${structure} structure), ${patterns} approaches, ${healthPct}% healthy${filesRead === null ? '' : `, ${filesRead} files read`}.`,
    ...breakdown,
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

/** Settles every review card a stopped engine left running as failed, and mails each chat; waking them is the caller's. */
export function settleInterruptedReviews(conn: SqlConnection, at: number, blobs?: BlobStore): void {
  for (const { sessionId, card } of conn.prepare(RUNNING_CARDS).all() as { sessionId: string; card: string }[]) {
    reportReview(conn, sessionId, endedCard(JSON.parse(card) as ReviewCard, { state: 'failed', error: RESTARTED }, at), at, blobs);
  }
}

/** The open chats that asked for a review and have mail no turn has read. */
export function chatsWithUnreadReport(conn: SqlConnection): string[] {
  return (conn.prepare(UNREAD_REPORTS).all() as { id: string }[]).map(({ id }) => id);
}
