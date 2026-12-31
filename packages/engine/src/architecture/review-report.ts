import {
  ARCHITECTURE_EXCEPTIONS_LABEL, ARCHITECTURE_SEVERITY_LABELS, ARCHITECTURE_STATUS_LABELS, architectureKindLabel, type RpcOutput,
} from '@relay-v3/contract';
import type { BlobStore, SqlConnection } from '@relay-v3/storage';
import { liveLeadChatSql } from '../acp/usage-sync';
import { BACKGROUND_OWNER } from '../views/chat-reads';
import { saveNoticeCard } from '../pipeline/notice-card';
import { captureMail, keepMail } from '../pipeline/mail';
import { openHighCount } from './health-summary';
import type { ReviewDepth } from './review';
import {
  ENSURE_BACKGROUND_OWNER, activeReviews, addReviewWatch, liveReviewWatchers, removeActiveReview, reviewDetail, setReviewDetail, type ActiveReviewDetail,
} from './store';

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
  /** Set when nothing changed, so no AI pass ran: kept as history, never routed to Lead. */
  readonly skipped?: boolean;
}

/** How one review ended: with the view it left, or with why it did not. */
export type ReviewEnd =
  /** `skipped` when nothing needed reviewing, so no AI pass ran: told by the run itself, as a review saved by another run
   *  while this one waited carries a time inside this run's span. */
  | { readonly state: 'completed'; readonly view: ArchitectureView; readonly skipped: boolean }
  | { readonly state: 'failed'; readonly error: string }
  | { readonly state: 'cancelled' };

const RESTARTED = 'The engine restarted while this review ran.';
/** The open chats, and the range of `items (session_id, item_key)` holding a chat's review cards: neither reads other items. */
const OPEN_CHATS = 'FROM sessions AS s INDEXED BY sessions_open';
const REVIEW_CARDS = "i.session_id = s.id AND i.item_key >= 'architecture:' AND i.item_key < 'architecture;'";
const RUNNING_CARDS = `SELECT s.id AS sessionId, json_extract(i.payload_json, '$.text') AS card
  ${OPEN_CHATS} CROSS JOIN items AS i ON ${REVIEW_CARDS}
  WHERE s.ended_at IS NULL AND s.archived_at IS NULL AND json_extract(i.payload_json, '$.state') = 'running'`;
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
    findings: open.length, trouble: openHighCount(open), watch: open.filter((f) => f.severity === 'watch').length,
    bugs: view.bugCount ?? 0, structure: view.structureCount ?? 0, patterns: view.patterns?.length ?? 0, filesRead: view.review?.filesRead ?? null, healthPct: view.healthPct,
    breakdown: breakdownOf(open, view.patterns ?? []),
  };
}

/** What a completed review did not do: its failed passes, or that nothing needed reviewing. */
function noteOf(view: ArchitectureView, skipped: boolean): string | undefined {
  if (view.checking.error) return view.checking.error;
  return skipped ? 'Nothing changed since the last review, so no AI pass ran.' : undefined;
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
  const note = noteOf(end.view, end.skipped);
  // A partly failed audit keeps the share it got through, and is never called finished.
  const incomplete = end.view.checking.error !== null;
  const reached = incomplete ? reachedOf(end.view, card.startedAt) : undefined;
  const skipped = !incomplete && end.skipped;
  return {
    ...card, state: 'completed', endedAt, progressPct: incomplete ? card.progressPct : 100, label: incomplete ? 'Incomplete' : 'Finished',
    stats: statsOf(end.view), ...(note ? { error: note } : {}), ...(incomplete ? { incomplete: true, ...(reached ? { reached } : {}) } : {}),
    ...(skipped ? { skipped: true } : {}),
  };
}

function reportOf(card: ReviewCard): string {
  const name = `Architecture ${card.depth === 'deep' ? 'Deep audit' : 'Fast review'}`;
  if (card.state === 'cancelled') return `${name} was cancelled.`;
  if (card.state === 'failed') return `${name} failed: ${card.error}`;
  if (!card.stats) return `${name} ${card.incomplete ? 'is incomplete' : 'finished'}. Read the details with architecture_read.`;
  const { findings, trouble, watch, bugs, structure, patterns, filesRead, healthPct, breakdown } = card.stats;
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

/** Writes the card into chat `sessionId`, inside the caller's transaction. */
function saveReviewCard(conn: SqlConnection, sessionId: string, card: ReviewCard, at: number): void {
  saveNoticeCard(conn, sessionId, `architecture:${card.runId}`, { noticeKind: 'architecture_review', state: card.state, text: JSON.stringify(card) }, at);
}

function report(conn: SqlConnection, card: ReviewCard, at: number, watchers: string[], blobs?: BlobStore): void {
  const mail = { body: reportOf(card), at, eventKey: `audit:${card.runId}` };
  const lead = conn.prepare(liveLeadChatSql).get()?.id as string | undefined;
  if (card.state === 'cancelled' || card.skipped) {
    if (lead && watchers.includes(lead)) keepMail(conn, { ...mail, to: lead, runId: null, from: null, kind: 'report' }, blobs);
    return;
  }
  // Pending mail needs an FK even before the project has a Lead. Only the Lead consumer chooses the final recipient.
  if (!lead) conn.prepare(ENSURE_BACKGROUND_OWNER).run(BACKGROUND_OWNER, at, at, at);
  captureMail(conn, { kind: 'architecture.audit_ready' }, card.runId, { ...mail, to: lead ?? BACKGROUND_OWNER }, blobs);
}

/** What a card and the stored review have in common, and nothing else of either. */
const sharedFields = ({ depth, startedAt, runner, model, effort, label, progressPct }: Omit<ActiveReviewDetail, 'windowDays'>) =>
  ({ depth, startedAt, runner, model, effort, label, progressPct });

/** Subscribes a chat to a review under way and shows it the card, once however often it asks. */
export function watchReview(conn: SqlConnection, sessionId: string, card: ReviewCard, at: number): void {
  conn.transaction(() => {
    if (addReviewWatch(conn, card.runId, sessionId)) saveReviewCard(conn, sessionId, card, at);
  });
}

/** Saves how far a review has got and rewrites its watchers' cards, inside the caller's transaction. */
export function saveReviewProgress(conn: SqlConnection, card: ReviewCard, windowDays: ActiveReviewDetail['windowDays'], now: () => number): void {
  const { runId } = card;
  setReviewDetail(conn, runId, { windowDays, ...sharedFields(card) });
  // The clock is read per card written, as a review nobody watches writes none.
  for (const sessionId of liveReviewWatchers(conn, runId)) saveReviewCard(conn, sessionId, card, now());
}

/** Publication wins over a later stop or failure while rebuilding the live view. */
export function settleReview(conn: SqlConnection, card: ReviewCard, at: number, blobs?: BlobStore): void {
  conn.transaction(() => {
    const detail = reviewDetail(conn, card.runId);
    if (!detail) return;
    const published = detail.published;
    if (published && card.state !== 'completed') {
      const { incomplete } = published;
      card = {
        runId: card.runId, ...sharedFields(detail), state: 'completed', endedAt: published.at,
        label: incomplete ? 'Incomplete' : 'Finished', progressPct: incomplete ? detail.progressPct : 100, incomplete,
      };
    }
    const endedAt = published?.at ?? at;
    const watchers = liveReviewWatchers(conn, card.runId);
    for (const id of watchers) saveReviewCard(conn, id, card, endedAt);
    report(conn, card, endedAt, watchers, blobs);
    removeActiveReview(conn, card.runId);
  });
}

export function settleInterruptedReviews(conn: SqlConnection, at: number, blobs?: BlobStore): void {
  const failed: ReviewEnd = { state: 'failed', error: RESTARTED };
  for (const { runId, detail } of activeReviews(conn)) {
    settleReview(conn, endedCard({ runId, ...sharedFields(detail) }, failed, at), at, blobs);
  }
  // Old engines saved only cards. Replace all copies and capture one result per run atomically.
  const legacy = conn.prepare(RUNNING_CARDS).all() as { sessionId: string; card: string }[];
  if (!legacy.length) return;
  conn.transaction(() => {
    const reported = new Set<string>();
    for (const row of legacy) {
      const card = endedCard(JSON.parse(row.card) as ReviewCard, failed, at);
      saveReviewCard(conn, row.sessionId, card, at);
      if (!reported.has(card.runId)) report(conn, card, at, [], blobs);
      reported.add(card.runId);
    }
  });
}
