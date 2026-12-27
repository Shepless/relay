// The Inbox sources that stop work until the owner acts: open question and approval cards, held builds, parked Playbooks and
// releases waiting on the owner. An approval card asking about one of the others stands for it, so the two are one item.
// None of them ever ages out.
import { isId, sliceStatusOf, type LifecycleState, type SliceHold } from '@relay-v3/contract';
import { QUESTION_CARDS } from '@relay-v3/storage';
import { RELEASE_NOT_YET } from '../release/store';
import { OPEN_QUESTION } from './chat-queue';
import { OWNER_HELD } from './chat-reads';
import {
  capabilities, card, CHAT_TITLE, keptAttachment, keptBy, openAction, plain, sourceOf, statementsOf,
  type Candidate, type InboxActions, type RunRef, type SessionRef, type SliceRef, type Source,
} from './inbox-source';

/** A card in a chat the owner can still answer in. */
const ANSWERABLE = 'i.hidden = 0 AND c.ended_at IS NULL AND c.archived_at IS NULL';

/** The open cards of chats the owner can still answer, through `items_open_questions`. */
export const OPEN_CARDS_FROM = `FROM items AS i INDEXED BY items_open_questions CROSS JOIN sessions AS c ON c.id = i.session_id
  WHERE ${OPEN_QUESTION} AND ${ANSWERABLE}`;

/**
 * Whether an open approval card is bound to target `id` alone and `matches` the very wait the target is in, so the card
 * stands for it. A card about several targets carries no single binding, so it never does. The unary `+` drops the id
 * column's text affinity: the index is on an expression, which has none, and is only sought by a value without one.
 */
const askedBy = (kind: 'slice' | 'playbook' | 'release', id: string, matches: string): string => `EXISTS (
    SELECT 1 FROM items AS i INDEXED BY items_open_bindings CROSS JOIN sessions AS c ON c.id = i.session_id
    WHERE ${card('$.binding.id')} = +${id} AND ${OPEN_QUESTION} AND ${card('$.binding.kind')} = '${kind}' AND ${ANSWERABLE} AND ${matches})`;

/** Whether an open card asks about the hold slice `s` is under now. */
export const HOLD_ASKED = askedBy('slice', 's.id',
  `${card('$.approval.hold.code')} = s.hold_code AND ${card('$.approval.hold.since')} = s.hold_since`);

/**
 * Whether an open card asks about the gate run `r` is parked at: the card's gate has not passed since, and was sent back
 * as often as when the card went up. A card put up before cards kept their gate stands for any (as in `card-reconciler.ts`).
 */
const GATE_STEP = `d.run_id = r.id AND d.step_name = ${card('$.approval.gate.gateStep')}`;
const GATE_ASKED = askedBy('playbook', 'r.id', `(${card('$.approval.gate')} IS NULL OR (
    ${card('$.approval.gate.revision')} = (SELECT count(*) FROM step_dispatches AS d WHERE ${GATE_STEP} AND d.outcome = 'revised')
    AND NOT EXISTS (SELECT 1 FROM step_dispatches AS d WHERE ${GATE_STEP} AND d.outcome = 'succeeded')))`);

/** Whether an open card asks to let release `r` go: bound by the release, or (an older card) by its milestone. */
const RELEASE_ASKS = `${card('$.approval.releaseId')} = r.id`;
const RELEASE_ASKED = `(${askedBy('release', 'r.id', RELEASE_ASKS)} OR ${askedBy('release', 'r.milestone_id', RELEASE_ASKS)})`;

const QUESTION_KIND = `CASE WHEN ${card('$.questionKind')} = 'approval' THEN 'approval' ELSE 'question' END`;
export const QUESTION_COLUMNS = `i.id, i.session_id AS sessionId, ${card('$.title')} AS title, ${QUESTION_KIND} AS kind, ${CHAT_TITLE} AS chat,
    ${card('$.binding.kind')} AS boundKind, ${card('$.binding.id')} AS boundId, ${card('$.approval.releaseId')} AS releaseId,
    CASE WHEN ${card('$.binding.kind')} = 'playbook' THEN ${keptBy(card('$.binding.id'))} END AS kept`;
export const QUESTION_OCCURRENCE = "i.updated_at || ':' || i.revision";
const QUESTIONS = statementsOf({
  columns: QUESTION_COLUMNS,
  table: 'items AS i', index: 'items_open_recent', joins: 'CROSS JOIN sessions AS c ON c.id = i.session_id',
  where: OPEN_QUESTION, at: 'i.updated_at', id: 'i.id', kind: QUESTION_KIND, entityId: 'CAST(i.id AS TEXT)', eligible: ANSWERABLE,
  occurrence: QUESTION_OCCURRENCE, high: '1',
});

export interface QuestionRow {
  id: number; occurrence: string; sessionId: SessionRef; at: number; title: string | null; kind: 'question' | 'approval';
  chat: string; boundKind: string | null; boundId: string | null; releaseId: string | null; kept: string | null;
}

/** What a card about one build or playbook also opens, as it stands for that item. */
function boundTo({ boundKind, boundId, releaseId, kept }: QuestionRow): Pick<Candidate, 'sliceId' | 'runId' | 'releaseId' | 'attachment'> {
  if (boundKind === 'release') return releaseId === null ? {} : { releaseId };
  if (boundId === null) return {};
  if (boundKind === 'slice' && isId('slice', boundId)) {
    return { sliceId: boundId, attachment: { kind: 'code', label: 'View code', sliceId: boundId } };
  }
  return boundKind === 'playbook' && isId('run', boundId) ? { runId: boundId, ...keptAttachment(kept) } : {};
}

function questionActions({ id, kind, boundKind }: QuestionRow): InboxActions {
  if (kind === 'question') return [{ verb: 'answer', label: 'Answer', cardId: id }];
  const approve = { verb: 'approve', label: 'Approve', cardId: id } as const;
  if (boundKind === 'release') return [approve, { verb: 'open', label: 'Open release' }];
  if (boundKind === 'playbook') return [approve, { verb: 'request_changes', label: 'Ask for changes', cardId: id }];
  return [approve, { verb: 'open', label: 'Review' }];
}

export const questionItem = (row: QuestionRow): Candidate => ({
  kind: row.kind, entityId: String(row.id), occurrence: row.occurrence, bucket: 'needs_you',
  title: plain(row.title, row.kind === 'approval' ? 'Approval needed' : 'Question'), subtitle: plain(row.chat, ''), occurredAt: row.at,
  sessionId: row.sessionId, ...boundTo(row), ...capabilities(row.kind, questionActions(row)),
});

const HELD = statementsOf({
  columns: 's.id AS sliceId, s.title, s.state, s.hold_code AS code, s.hold_message AS reason, s.hold_since AS since',
  table: 'slices AS s', index: 'slices_hold_recent', where: 's.hold_code IS NOT NULL', at: 's.hold_since', id: 's.id',
  kind: "'slice'", entityId: 's.id', eligible: `s.${OWNER_HELD} AND NOT ${HOLD_ASKED}`,
  occurrence: "s.hold_code || ':' || s.hold_since", high: '1',
});

/** Holds that trying again can clear; any other one wants the owner to look first. */
const RETRYABLE: ReadonlySet<string> = new Set(['no_model', 'no_reviewer', 'escalation_exhausted', 'check_did_not_run', 'merge_failed']);

type HeldRow = SliceHold & { occurrence: string; sliceId: SliceRef; title: string; state: LifecycleState };
const heldItem = (row: HeldRow): Candidate => ({
  kind: 'slice', entityId: row.sliceId, occurrence: row.occurrence, bucket: 'needs_you', title: plain(row.title, 'Build'),
  subtitle: sliceStatusOf({ ...row, hold: row }).label, occurredAt: row.since, sliceId: row.sliceId,
  attachment: { kind: 'code', label: 'View code', sliceId: row.sliceId },
  ...capabilities('held_build', RETRYABLE.has(row.code) ? [{ verb: 'retry', label: 'Try again' }] : openAction('Open build')),
});

const PARKED = statementsOf({
  columns: `r.id AS runId, r.lead_session_id AS sessionId, ${keptBy('r.id')} AS kept,
    CASE WHEN json_valid(r.pipeline_json) THEN json_extract(r.pipeline_json, '$.title') END AS title, substr(r.objective, 1, 200) AS objective`,
  table: 'runs AS r', index: 'runs_thinking_recent', where: "r.slice_id IS NULL AND r.workflow_kind = 'thinking' AND r.state = 'awaiting_gate'",
  at: 'r.updated_at', id: 'r.id', kind: "'playbook'", entityId: 'r.id', occurrence: "'Waiting for approval:' || r.updated_at",
  eligible: `NOT ${GATE_ASKED}`, high: '1',
});

interface ParkedRow { runId: RunRef; occurrence: string; at: number; sessionId: SessionRef | null; title: string | null; objective: string; kept: string | null }
const parkedItem = (row: ParkedRow): Candidate => ({
  kind: 'playbook', entityId: row.runId, occurrence: row.occurrence, bucket: 'needs_you', title: plain(row.title, 'Playbook'),
  subtitle: `Waiting for approval: ${plain(row.objective, '')}`, occurredAt: row.at, runId: row.runId,
  ...(row.sessionId ? { sessionId: row.sessionId } : {}), ...keptAttachment(row.kept),
  ...capabilities('approval', [{ verb: 'approve', label: 'Approve' }, { verb: 'request_changes', label: 'Ask for changes' }]),
});

const RELEASE_HELD = "r.state = 'held'";
/**
 * A release's version is its state and how many step attempts its run has made: editing its notes, version or plan moves
 * neither, so it never undoes a snooze or looks new again.
 */
const RELEASE_OCCURRENCE = `r.state || ':' || (SELECT count(*) FROM runs AS u CROSS JOIN step_dispatches AS d ON d.run_id = u.id WHERE u.release_id = r.id)`;
const RELEASES = statementsOf({
  columns: `r.id AS releaseId, r.state, coalesce(m.title, r.title) AS title, nullif(r.version, '') AS version, ${RELEASE_NOT_YET} AS notYet`,
  table: 'releases AS r', index: 'releases_open_recent', joins: 'LEFT JOIN milestones AS m ON m.id = r.milestone_id',
  where: 'r.released_at IS NULL', at: 'r.updated_at', id: 'r.id', kind: "'release'", entityId: 'r.id',
  occurrence: RELEASE_OCCURRENCE, needs: RELEASE_HELD, high: '1',
  eligible: `${RELEASE_HELD} OR (r.state = 'awaiting_gate' AND NOT ${RELEASE_ASKED})`,
});

interface ReleaseRow { releaseId: string; occurrence: string; state: string; at: number; title: string; version: string | null; notYet: number }
const releaseItem = (row: ReleaseRow): Candidate => {
  const held = row.state === 'held';
  const waiting = row.notYet === 1 ? 'You said not yet' : 'Release is waiting for your go-ahead';
  return {
    kind: 'release', entityId: row.releaseId, occurrence: row.occurrence, bucket: held ? 'needs_you' : 'ready_to_land',
    title: plain(row.version === null ? row.title : `${row.title} ${row.version}`, 'Release'),
    subtitle: held ? 'Release is on hold' : waiting, occurredAt: row.at, releaseId: row.releaseId,
    ...capabilities('release', openAction('Open release'), held ? 'Release on hold' : undefined),
  };
};

export const WAIT_SOURCES = {
  question: sourceOf('question', QUESTIONS, questionItem, { kinds: ['question', 'approval'], tables: [QUESTION_CARDS, 'sessions'], counted: true }),
  slice: sourceOf('slice', HELD, heldItem, { kinds: ['slice'], tables: ['slices'], folds: true, counted: true }),
  parkedPlaybook: sourceOf('parkedPlaybook', PARKED, parkedItem, { kinds: ['playbook'], tables: ['runs'], folds: true, counted: true }),
  release: sourceOf('release', RELEASES, releaseItem, { kinds: ['release'], tables: ['releases', 'milestones', 'step_dispatches'], folds: true, counted: true }),
} satisfies Record<string, Source>;
