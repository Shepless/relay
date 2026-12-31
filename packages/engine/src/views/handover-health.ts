// Whether the primary Lead chat has grown long enough to suggest a fresh one, and what stops a handover right now.
// Every count is bounded and every probe goes through an index, so it runs the same statements however long the chat or
// project. Only the question cards kept in `blobs/` add to it: each is read, through BlobStore's cache, to tell if it is settled.
// A partial index is only used by a query that spells its predicate exactly.
import { RELEASE_NOT_YET, releaseMembers } from '../release/store';
import type { RpcOutput } from '@relay-v3/contract';
import type { SqlConnection } from '@relay-v3/storage';
import { payloadOf, type ReadBlob } from './chat-items';
import { OPEN_QUESTION } from './chat-queue';

export type HandoverHealth = NonNullable<NonNullable<RpcOutput<'chat.item'>['chat']['handover']>['health']>;
type Blocker = 'busy' | 'queued' | 'needs_owner';

const [ELIGIBLE_COMPACTIONS, ELIGIBLE_TURNS] = [5, 300];
/** From this many compactions a suggestion no longer waits for the project to pause. */
const INSISTENT_COMPACTIONS = 10;
/** Counts stop here (shown as "100+", "300+"), or further when a snooze waits for a higher one. */
const [COMPACTIONS_CAP, TURNS_CAP] = [101, 301];
const [SNOOZE_MS, SNOOZE_COMPACTIONS, SNOOZE_TURNS] = [24 * 60 * 60 * 1000, 3, 120];

const CHAT = `SELECT state, created_at AS createdAt, auto_compactions AS autoCompactions, fresh_after AS freshAfter,
  snooze_compactions AS snoozeCompactions, snooze_turns AS snoozeTurns FROM sessions WHERE id = ?`;
/** Compactions Relay ran itself and finished turns (the owner's and Relay's), each at most its limit (-1: all). */
const GROWTH = `SELECT
  (SELECT count(*) FROM (SELECT 1 FROM items INDEXED BY fresh_compacts WHERE session_id = ?1 AND kind = 'model_switch' AND hidden = 0
    AND CASE WHEN json_valid(payload_json) THEN payload_json ->> 'reason' = 'compacted' AND payload_json ->> 'status' = 'switched' ELSE 0 END
    LIMIT ?2)) AS compactions,
  (SELECT count(*) FROM (SELECT 1 FROM turns INDEXED BY fresh_exchanges WHERE session_id = ?1 AND state IN ('done', 'completed')
    AND source IN ('owner', 'user', 'answer', 'retry', 'steer', 'system') AND replaced_kind IS NULL LIMIT ?3)) AS turns`;
/** The chat's own blockers: a turn running or waiting, an approval not yet acted on, and an owner gate it is behind. */
const BLOCKERS = `SELECT
  EXISTS (SELECT 1 FROM turns WHERE session_id = ?1 AND state = 'running') AS running,
  EXISTS (SELECT 1 FROM turns WHERE session_id = ?1 AND state = 'queued') AS queued,
  EXISTS (SELECT 1 FROM items INDEXED BY unclaimed_approval WHERE session_id = ?1 AND kind = 'question'
    AND CASE WHEN json_valid(payload_json) THEN payload_json ->> 'state' IN ('answered', 'skipped')
      AND json_type(payload_json, '$.approval') = 'object' AND json_extract(payload_json, '$.approval.settledAt') IS NULL ELSE 0 END) AS unclaimed,
  EXISTS (SELECT 1 FROM runs INDEXED BY owned_open_runs WHERE lead_session_id = ?1 AND ended_at IS NULL AND state = 'awaiting_gate') AS playbookGate,
  EXISTS (SELECT 1 FROM slices INDEXED BY owned_live_slices WHERE queued_by_session_id = ?1
    AND (state IN ('queued', 'active', 'completed') OR hold_code IS NOT NULL) AND hold_code IN ('waiting_owner', 'needs_decision')) AS sliceGate,
  EXISTS (SELECT 1 FROM releases AS g INDEXED BY releases_open WHERE g.released_at IS NULL AND g.state = 'awaiting_gate' AND NOT (${RELEASE_NOT_YET})
    AND EXISTS (SELECT 1 FROM slices AS m WHERE m.id IN (${releaseMembers('g.id')}) AND m.queued_by_session_id = ?1)) AS releaseGate`;
/** No build queued or running (one the owner stopped is neither), and no release, Playbook, A/B test or Architecture review under way. */
const QUIET = `SELECT
  NOT EXISTS (SELECT 1 FROM slices WHERE state IN ('queued', 'active') AND hold_code IS NOT 'stopped')
  AND NOT EXISTS (SELECT 1 FROM releases WHERE released_at IS NULL AND updated_at >= 0 AND state = 'running')
  AND NOT EXISTS (SELECT 1 FROM runs WHERE ended_at IS NULL AND slice_id IS NULL AND release_id IS NULL
    AND ((workflow_kind = 'thinking' AND state <> 'awaiting_gate')
      OR (workflow_kind = 'delivery' AND CASE WHEN json_valid(pipeline_json) THEN json_extract(pipeline_json, '$.card.state') = 'running' ELSE 0 END)))
  AND NOT EXISTS (SELECT 1 FROM lead_background WHERE kind = 'review') AS quiet`;
/** Question cards still open, or kept in \`blobs/\` and so to be read to tell. */
const CARDS = `SELECT i.id, i.hidden, i.payload_json AS payload, b.hash FROM items AS i INDEXED BY items_open_questions
  LEFT JOIN item_blobs AS b ON b.item_id = i.id
  WHERE i.session_id = ? AND ${OPEN_QUESTION} ORDER BY i.ordinal`;
const DEFER = 'UPDATE sessions SET fresh_after = ?, snooze_compactions = ?, snooze_turns = ? WHERE id = ?';

interface Chat {
  readonly state: string;
  readonly createdAt: number;
  readonly autoCompactions: number;
  readonly freshAfter: number;
  readonly snoozeCompactions: number;
  readonly snoozeTurns: number;
}

interface Growth {
  readonly compactions: number;
  readonly turns: number;
}

function chatOf(conn: Pick<SqlConnection, 'prepare'>, sessionId: string): Chat {
  const chat = conn.prepare(CHAT).get(sessionId) as Chat | undefined;
  if (!chat) throw new Error(`No chat ${sessionId}`);
  return chat;
}

interface Candidate {
  readonly id: number;
  readonly hidden: number;
  readonly payload: string | null;
  readonly hash: string | null;
}

function hasUnclaimedApproval({ state, approval }: ReturnType<typeof payloadOf>): boolean {
  return (state === 'answered' || state === 'skipped') && typeof approval === 'object' && approval !== null
    && (!('settledAt' in approval) || approval.settledAt == null);
}

function cardStatus(readBlob: ReadBlob, { payload, hash, hidden }: Candidate): 'transfer' | 'blocked' | 'settled' {
  try {
    const card = payloadOf(hash === null ? payload : readBlob(hash));
    if ((card.state ?? 'open') === 'open') {
      return !hidden && typeof card.title === 'string' && card.title.trim() ? 'transfer' : 'blocked';
    }
    return hasUnclaimedApproval(card) ? 'blocked' : 'settled';
  } catch {
    // An unreadable card must keep the original owner wait in place.
    return 'blocked';
  }
}

function readinessOf(conn: Pick<SqlConnection, 'prepare'>, readBlob: ReadBlob, sessionId: string, chatState: string) {
  const blocked = (blockedBy: Blocker) => ({ blockedBy, cards: [] });
  const found = conn.prepare(BLOCKERS).get(sessionId) as Record<'running' | 'queued' | 'unclaimed' | 'playbookGate' | 'sliceGate' | 'releaseGate', number>;
  if (chatState === 'running' || found.running) return blocked('busy');
  if (found.queued) return blocked('queued');
  if (found.unclaimed || found.playbookGate || found.sliceGate || found.releaseGate) return blocked('needs_owner');
  const cards: number[] = [];
  for (const row of conn.prepare(CARDS).all(sessionId) as unknown as Candidate[]) {
    const status = cardStatus(readBlob, row);
    if (status === 'blocked') return blocked('needs_owner');
    if (status === 'transfer') cards.push(row.id);
  }
  return { blockedBy: null, cards };
}

/** Put off until a day has passed and the chat has grown past what it was asked to wait for. -1: dismissed for good. */
const snoozed = (chat: Chat, compactions: number, turns: number, now: number): boolean =>
  chat.freshAfter < 0 || (chat.freshAfter > 0
    && (now < chat.freshAfter || (compactions < chat.snoozeCompactions && turns < chat.snoozeTurns)));

function growthOf(conn: Pick<SqlConnection, 'prepare'>, sessionId: string, compactions: number, turns: number): Growth {
  return conn.prepare(GROWTH).get(sessionId, compactions, turns) as unknown as Growth;
}

/** How long chat `sessionId` has grown, whether a fresh one is worth suggesting at \`now\`, and what blocks a handover. */
export function handoverReadiness(conn: Pick<SqlConnection, 'prepare'>, readBlob: ReadBlob, sessionId: string, now: number): { health: HandoverHealth; cards: number[] } {
  const chat = chatOf(conn, sessionId);
  const { compactions: manualCompactions, turns } = growthOf(
    conn, sessionId, Math.max(COMPACTIONS_CAP, chat.snoozeCompactions), Math.max(TURNS_CAP, chat.snoozeTurns),
  );
  const compactions = manualCompactions + chat.autoCompactions;
  const eligible = compactions >= ELIGIBLE_COMPACTIONS || turns >= ELIGIBLE_TURNS;
  const { blockedBy, cards } = readinessOf(conn, readBlob, sessionId, chat.state);
  const quietProject = (conn.prepare(QUIET).get() as { quiet: number }).quiet === 1;
  const suggest = eligible && blockedBy === null && cards.length === 0 && !snoozed(chat, compactions, turns, now)
    && (compactions >= INSISTENT_COMPACTIONS || quietProject);
  const health = {
    compactions, manualCompactions, autoCompactions: chat.autoCompactions, turns, createdAt: chat.createdAt,
    freshAfter: Math.max(0, chat.freshAfter), eligible, quietProject, suggest, blockedBy,
  };
  return { health, cards };
}

export function handoverHealth(conn: Pick<SqlConnection, 'prepare'>, readBlob: ReadBlob, sessionId: string, now: number): HandoverHealth {
  return handoverReadiness(conn, readBlob, sessionId, now).health;
}

/** The owner's "Not now": no suggestion for a day, and then not before 3 more compactions or 120 more turns. */
export function deferHandoverSuggestion(conn: Pick<SqlConnection, 'prepare' | 'transaction' | 'changed'>, sessionId: string, now: number): void {
  conn.transaction(() => {
    const chat = chatOf(conn, sessionId);
    // Counted in full, once per click: a capped count would be passed the moment it was stored.
    const { compactions, turns } = growthOf(conn, sessionId, -1, -1);
    conn.prepare(DEFER).run(now + SNOOZE_MS, compactions + chat.autoCompactions + SNOOZE_COMPACTIONS, turns + SNOOZE_TURNS, sessionId);
    conn.changed('sessions', sessionId);
  });
}
