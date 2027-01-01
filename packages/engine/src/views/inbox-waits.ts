// The Inbox sources that stop work until the owner acts: open question and approval cards, held builds, parked Playbooks and
// releases waiting on the owner. An approval card asking about one of the others stands for it, so the two are one item.
// None of them ever ages out.
import { formatCheckLabel, isId, parseSurfaceDetails, sliceStatusOf, type LifecycleState, type SliceHold } from '@relay-v3/contract';
import { pairedSessionSql, QUESTION_CARDS } from '@relay-v3/storage';
import { RELEASE_NOT_YET } from '../release/store';
import { LATEST_RELEASE_RUN, releaseFailureSql } from './project-handlers';
import { OPEN_QUESTION } from './chat-queue';
import { OWNER_HELD } from './chat-reads';
import {
  capabilities, card, CHAT_TITLE, keptAttachment, keptBy, openAction, plain, sourceOf, statementsOf,
  type Candidate, type InboxActions, type RunRef, type SessionRef, type SliceRef, type Source, releaseTitle,
} from './inbox-source';

/** A card in a chat the owner can still answer in. */
const ANSWERABLE = 'i.hidden = 0 AND c.ended_at IS NULL AND c.archived_at IS NULL';

// Only single-target cards have a binding. Unary + drops the text affinity of
// the outer id so SQLite seeks the expression index on binding.id.
const revision = (field: string) => card(`$.approval.gate.revision.${field}`);
const waitCards = (id: string, kind: string, generation: string) => `
  FROM items AS i INDEXED BY items_open_bindings CROSS JOIN sessions AS c ON c.id = i.session_id
  WHERE ${card('$.binding.id')} = +${id} AND ${OPEN_QUESTION} AND ${ANSWERABLE}
    AND ${card('$.questionKind')} = 'approval' AND ${card('$.approval.settledAt')} IS NULL
    AND ${card('$.binding.kind')} = ${kind} AND ${revision('generation')} IS ${generation}`;

export const OPEN_WAIT_CARDS = `SELECT i.payload_json AS payload, (SELECT hash FROM item_blobs WHERE item_id = i.id) AS hash
  ${waitCards('?', '?', '?')}`;

const HOLD_ASKED = `EXISTS (SELECT 1 ${waitCards('s.id', "'slice'", 's.wait_generation')}
  AND ${revision('hold.code')} = s.hold_code AND ${revision('hold.since')} = s.hold_since
  AND ${revision('hold.runId')} IS (SELECT run_id FROM pipeline_runtime WHERE slice_id = s.id))`;

const GATE_STEP = `d.run_id = r.id AND d.step_name = ${revision('playbook.gateStep')}`;
const GATE_ASKED = `EXISTS (SELECT 1 ${waitCards('r.id', "'playbook'", 'r.wait_generation')}
  AND ${revision('playbook.revision')} = (SELECT count(*) FROM step_dispatches AS d WHERE ${GATE_STEP} AND d.outcome = 'revised')
  AND NOT EXISTS (SELECT 1 FROM step_dispatches AS d WHERE ${GATE_STEP} AND d.outcome = 'succeeded'))`;

const RELEASE_ASKED = `EXISTS (SELECT 1 ${waitCards('r.id', "'release'", 'r.wait_generation')}
  AND ${card('$.approval.releaseId')} = r.id)`;

const QUESTION_KIND = `CASE WHEN ${card('$.questionKind')} = 'approval' THEN 'approval' ELSE 'question' END`;
const QUESTION_COLUMNS = `i.id, i.session_id AS sessionId, ${card('$.title')} AS title, ${QUESTION_KIND} AS kind, ${CHAT_TITLE} AS chat,
    ${card('$.binding.kind')} AS boundKind, ${card('$.binding.id')} AS boundId, ${card('$.approval.releaseId')} AS releaseId,
    CASE WHEN ${card('$.binding.kind')} = 'playbook' THEN ${keptBy(card('$.binding.id'))} END AS kept, i.ordinal,
    ${pairedSessionSql('i.session_id')} AS paired`;
const QUESTION_OCCURRENCE = "i.updated_at || ':' || i.revision";
const QUESTIONS = statementsOf({
  columns: QUESTION_COLUMNS,
  table: 'items AS i', index: 'items_open_recent', joins: 'CROSS JOIN sessions AS c ON c.id = i.session_id',
  where: OPEN_QUESTION, at: 'i.updated_at', id: 'i.id', kind: QUESTION_KIND, entityId: 'CAST(i.id AS TEXT)', eligible: ANSWERABLE,
  occurrence: QUESTION_OCCURRENCE,
});

interface QuestionRow {
  id: number; ordinal: number; occurrence: string; sessionId: SessionRef; at: number; title: string | null; kind: 'question' | 'approval';
  chat: string; boundKind: string | null; boundId: string | null; releaseId: string | null; kept: string | null; paired: number;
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

function questionActions({ kind, boundKind }: QuestionRow): InboxActions {
  return openAction(kind === 'approval' && boundKind === 'release' ? 'Open release' : 'Show in chat');
}

const questionItem = (row: QuestionRow): Candidate => ({
  kind: row.kind, entityId: String(row.id), occurrence: row.occurrence,
  title: plain(row.title, row.kind === 'approval' ? 'Approval needed' : 'Question'), subtitle: plain(row.chat, ''), occurredAt: row.at,
  sessionId: row.sessionId, ordinal: row.ordinal, ...(row.paired ? { paired: true } : {}), ...boundTo(row), ...capabilities(row.kind, questionActions(row)),
});

const HELD = statementsOf({
  columns: 's.id AS sliceId, s.title, s.state, s.hold_code AS code, substr(s.hold_message, 1, 200) AS reason, s.hold_since AS since',
  table: 'slices AS s', index: 'slices_hold_recent', where: 's.hold_code IS NOT NULL', at: 's.hold_since', id: 's.id',
  kind: "'slice'", entityId: 's.id', eligible: `s.${OWNER_HELD} AND NOT ${HOLD_ASKED}`,
  occurrence: "s.hold_code || ':' || s.hold_since",
});

function heldActions(code: SliceHold['code']): InboxActions {
  const open = openAction('Open');
  switch (code) {
    case 'escalation_exhausted':
    case 'merge_failed':
      return [...open, { verb: 'ask_lead', label: 'Ask Lead' }];
    case 'no_model':
      return [{ verb: 'open_settings', label: 'Open Subscriptions', section: 'subscriptions' }, ...open];
    case 'no_reviewer':
      return [{ verb: 'open_settings', label: 'Edit workflow', section: 'workflows' }, ...open];
    case 'check_did_not_run':
      return [...open, { verb: 'retry', label: 'Try again' }];
    default:
      return open;
  }
}

type HeldRow = SliceHold & { occurrence: string; sliceId: SliceRef; title: string; state: LifecycleState };
const heldItem = (row: HeldRow): Candidate => {
  const status = sliceStatusOf({ ...row, hold: row });
  const sentence = parseSurfaceDetails(row.reason).sentence;
  return {
    kind: 'slice', entityId: row.sliceId, occurrence: row.occurrence, title: plain(row.title, 'Build'),
    subtitle: plain(`${status.label}: ${sentence}`, status.label), occurredAt: row.since, sliceId: row.sliceId,
    ...capabilities('held_build', heldActions(row.code)),
  };
};

const PARKED = statementsOf({
  columns: `r.id AS runId, r.lead_session_id AS sessionId, ${keptBy('r.id')} AS kept,
    CASE WHEN json_valid(r.pipeline_json) THEN json_extract(r.pipeline_json, '$.title') END AS title, substr(r.objective, 1, 200) AS objective`,
  table: 'runs AS r', index: 'runs_thinking_recent', where: "r.slice_id IS NULL AND r.workflow_kind = 'thinking' AND r.state = 'awaiting_gate'",
  at: 'r.updated_at', id: 'r.id', kind: "'playbook'", entityId: 'r.id', occurrence: "'Waiting for approval:' || r.updated_at",
  eligible: `NOT ${GATE_ASKED}`,
});

interface ParkedRow { runId: RunRef; occurrence: string; at: number; sessionId: SessionRef | null; title: string | null; objective: string; kept: string | null }
const parkedItem = (row: ParkedRow): Candidate => ({
  kind: 'playbook', entityId: row.runId, occurrence: row.occurrence, title: plain(row.title, 'Playbook'),
  subtitle: `Waiting for approval: ${plain(row.objective, '')}`, occurredAt: row.at, runId: row.runId,
  ...(row.sessionId ? { sessionId: row.sessionId } : {}), ...keptAttachment(row.kept),
  ...capabilities('approval', openAction('Open playbook')),
});

const RELEASE_HELD = "r.state = 'held'";
/**
 * A release's version is its state and how many step attempts its run has made: editing its notes, version or plan moves
 * neither, so it never undoes a snooze or looks new again.
 */
const RELEASE_OCCURRENCE = `r.state || ':' || (SELECT count(*) FROM runs AS u CROSS JOIN step_dispatches AS d ON d.run_id = u.id WHERE u.release_id = r.id)`;
const RELEASES = statementsOf({
  columns: `r.id AS releaseId, r.state, coalesce(m.title, r.title) AS title, nullif(r.version, '') AS version, ${RELEASE_NOT_YET} AS notYet, ${releaseFailureSql(LATEST_RELEASE_RUN)} AS lastError`,
  table: 'releases AS r', index: 'releases_open_recent', joins: 'LEFT JOIN milestones AS m ON m.id = r.milestone_id',
  where: 'r.released_at IS NULL', at: 'r.updated_at', id: 'r.id', kind: "'release'", entityId: 'r.id',
  occurrence: RELEASE_OCCURRENCE,
  eligible: `${RELEASE_HELD} OR (r.state = 'awaiting_gate' AND NOT ${RELEASE_ASKED})`,
});

interface ReleaseRow { lastError: string | null; releaseId: string; occurrence: string; state: string; at: number; title: string; version: string | null; notYet: number }
const releaseItem = (row: ReleaseRow): Candidate => {
  const held = row.state === 'held';
  const waiting = row.notYet === 1 ? 'You said not yet' : 'Release is waiting for your go-ahead';
  return {
    kind: 'release', entityId: row.releaseId, occurrence: row.occurrence,
    title: plain(releaseTitle(row.title, row.version), 'Release'),
    subtitle: held ? plain(parseSurfaceDetails(row.lastError ?? '').sentence, 'Release is on hold') : waiting, occurredAt: row.at, releaseId: row.releaseId,
    ...capabilities('release', openAction('Open release'), held ? 'Release on hold' : undefined),
  };
};

// Select the latest accepted check before testing its outcome. Rechecking an older commit can clear a newer failure.
const BASELINE = statementsOf({
  columns: 'c.cwd, c.command',
  table: 'baselines AS b', joins: 'LEFT JOIN check_runs AS c ON c.id = b.check_run_id',
  where: "b.accepted_order = (SELECT max(accepted_order) FROM baselines WHERE accepted_order > 0) AND b.outcome = 'failed'",
  at: 'b.created_at', id: "'main'", kind: "'baseline'", entityId: "'main'", occurrence: 'CAST(b.accepted_order AS TEXT)',
});

interface BaselineRow { occurrence: string; at: number; cwd: string | null; command: string | null }
const baselineItem = ({ occurrence, at, cwd, command }: BaselineRow): Candidate => ({
  kind: 'baseline', entityId: 'main', occurrence, occurredAt: at, title: 'Checks failed on main',
  subtitle: command === null ? 'Main branch' : plain(formatCheckLabel({ cwd: cwd ?? '.', command }), 'Check'),
  ...capabilities('baseline_failed', [...openAction('Open checks'), { verb: 'ask_lead', label: 'Ask Lead' }]),
});

export const WAIT_SOURCES = {
  question: sourceOf('question', QUESTIONS, questionItem, { kinds: ['question', 'approval'], tables: [QUESTION_CARDS, 'sessions', 'worktree_sessions'] }),
  slice: sourceOf('slice', HELD, heldItem, { kinds: ['slice'], tables: ['slices'], folds: true }),
  parkedPlaybook: sourceOf('parkedPlaybook', PARKED, parkedItem, { kinds: ['playbook'], tables: ['runs'], folds: true }),
  release: sourceOf('release', RELEASES, releaseItem, { kinds: ['release'], tables: ['releases', 'milestones', 'step_dispatches'], folds: true }),
  baseline: sourceOf(null, BASELINE, baselineItem, { kinds: ['baseline'], tables: ['baselines'] }),
} satisfies Record<string, Source>;
