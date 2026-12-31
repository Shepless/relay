// A v2 project's execution history (sessions, runs, tasks + dispatches, turns, items, mail, slice events, and the
// knowledge and ops records) written into v3's tables. Runs on the v3 connection with the v2 store attached as `v2`,
// inside the project's migration transaction after the roadmap, so `temp.slice_map` names each slice by its plan path.
// Every link is joined to a row already written, so a v2 reference to nothing becomes NULL (or the row is not carried)
// instead of breaking a foreign key.
import { DEFAULT_WORKFLOW_TEMPLATES, SLICE_KINDS } from '@relay-v3/contract';
import type { DatabaseSync } from 'node:sqlite';
import { canonicalId } from './roadmap';
import { runnerSql } from './workflows';

/** A slice kind's workflow kind, read from the built-in workflow of the same slug (one rule, kept in the contract). */
const WORKFLOW_KIND = `CASE sl.slice_kind ${SLICE_KINDS.map((kind) => `WHEN '${kind}' THEN '${DEFAULT_WORKFLOW_TEMPLATES[kind].kind}'`).join(' ')} END`;

/** v2's review verdicts as v3's. */
const VERDICT = `CASE CASE WHEN json_valid(t.result_json) THEN json_extract(t.result_json, '$.verdict') END
  WHEN 'approved' THEN 'approve' WHEN 'approved_with_fixes' THEN 'approve_with_fixes'
  WHEN 'changes_needed' THEN 'changes_needed' WHEN 'needs_decision' THEN 'needs_decision' END`;

/** Imported conversations are history. Engine bootstrap owns creation of the live primary. */
const SESSIONS = `INSERT INTO sessions (id, agent_name, runner_kind, external_thread_id, title, parent_session_id, state,
    created_at, updated_at, ended_at)
  SELECT s.id, history_agent(s.agent_name), ${runnerSql('s.runner_kind')}, s.runner_session_id, coalesce(s.first_line, ''),
    CASE WHEN p.agent_name <> '' THEN p.id END, CASE WHEN s.done_at IS NULL THEN 'closed' ELSE s.state END,
    s.created_at, s.updated_at, coalesce(s.done_at, s.updated_at)
  FROM v2.sessions AS s LEFT JOIN v2.sessions AS p ON p.id = s.parent_session_id
  WHERE s.agent_name <> '' ORDER BY s.created_at, s.id`;

/** Runs keep the slice, workflow and slice kind they ran for; a run of no known slice keeps none (its spec_path is healed). */
const RUNS = `INSERT INTO runs (id, slice_id, lead_session_id, objective, pipeline_json, state, created_at, updated_at, ended_at,
    workflow_slug, workflow_kind, slice_kind)
  SELECT r.id, sl.id, cs.id, r.objective, '{"source":"v2"}', r.state, r.created_at, r.updated_at, r.ended_at,
    sl.slice_kind, ${WORKFLOW_KIND}, sl.slice_kind
  FROM v2.runs AS r LEFT JOIN temp.slice_map AS m ON m.spec_path = r.spec_path LEFT JOIN main.slices AS sl ON sl.id = m.id
    LEFT JOIN main.sessions AS cs ON cs.id = r.coordinator_session_id
  ORDER BY r.created_at, r.id`;

/**
 * v2's tasks and their dispatches merged into one row per dispatch: the task's role is the step, numbered by attempt
 * within its run; provenance comes from the run, the verdict from the task's result (on the attempt that succeeded only), the heartbeat from v2's last word.
 */
const DISPATCHES = `INSERT INTO step_dispatches (id, run_id, step_name, step_type, role, attempt, runner_kind, state, outcome, last_error,
    created_at, updated_at, ended_at, workflow_slug, workflow_kind, slice_kind, verdict, required_repair, last_heartbeat_at)
  SELECT id, run_id, step, step_type, role, attempt, runner_kind, state, outcome, last_error, created_at, updated_at, ended_at,
    workflow_slug, workflow_kind, slice_kind, verdict, coalesce(verdict IN ('approve_with_fixes', 'changes_needed'), 0), updated_at
  FROM (SELECT d.id, t.run_id, coalesce(nullif(t.role, ''), 'other') AS step,
      CASE t.role WHEN 'review' THEN 'review' ELSE 'agent' END AS step_type, d.agent_name AS role,
      row_number() OVER (PARTITION BY t.run_id, coalesce(nullif(t.role, ''), 'other') ORDER BY d.created_at, d.id) AS attempt,
      ${runnerSql('s.runner_kind')} AS runner_kind, d.state, d.outcome, d.last_error, d.created_at, d.updated_at, d.ended_at,
      r.workflow_slug, r.workflow_kind, r.slice_kind, CASE WHEN d.outcome = 'succeeded' THEN ${VERDICT} END AS verdict
    FROM v2.dispatches AS d JOIN v2.tasks AS t ON t.id = d.task_id JOIN main.runs AS r ON r.id = t.run_id
      LEFT JOIN v2.sessions AS s ON s.id = d.session_id)
  ORDER BY created_at, id`;

const SESSION_DISPATCH = `UPDATE sessions SET dispatch_id = (SELECT s.dispatch_id FROM v2.sessions AS s WHERE s.id = sessions.id)
  WHERE id IN (SELECT s.id FROM v2.sessions AS s JOIN main.step_dispatches AS d ON d.id = s.dispatch_id)`;

/** Each dispatch's session and time window, indexed so a turn finds its dispatch without a scan. */
const DISPATCH_WINDOWS = `CREATE TEMP TABLE dispatch_window (id TEXT PRIMARY KEY, session_id TEXT NOT NULL, created_at INTEGER NOT NULL,
    ended_at INTEGER) STRICT;
  INSERT INTO temp.dispatch_window SELECT d.id, d.session_id, d.created_at, d.ended_at
    FROM v2.dispatches AS d JOIN main.step_dispatches AS sd ON sd.id = d.id WHERE d.session_id IS NOT NULL;
  CREATE INDEX temp.dispatch_window_session ON dispatch_window (session_id, created_at);`;

/** v2 turn ids are text; v3's are integers, given in time order so a re-run numbers them the same. */
const TURN_MAP = `CREATE TEMP TABLE turn_map (id INTEGER PRIMARY KEY, v2_id TEXT NOT NULL UNIQUE) STRICT;
  INSERT INTO temp.turn_map (v2_id) SELECT t.id FROM v2.turns AS t JOIN main.sessions AS s ON s.id = t.session_id
    ORDER BY t.created_at, t.session_id, t.ordinal;`;

/** A turn's dispatch, backfilled once: the latest dispatch of its session that had begun and not yet ended when it began. */
const TURNS = `INSERT INTO turns (id, session_id, dispatch_id, ordinal, source, state, stop_reason, input_tokens, output_tokens,
    cache_read_tokens, cache_write_tokens, created_at, started_at, ended_at)
  SELECT m.id, t.session_id,
    (SELECT w.id FROM temp.dispatch_window AS w WHERE w.session_id = t.session_id AND w.created_at <= t.created_at
      AND (w.ended_at IS NULL OR t.created_at <= w.ended_at) ORDER BY w.created_at DESC LIMIT 1),
    t.ordinal, t.source, CASE WHEN t.state IN ('queued', 'running') THEN 'stopped' ELSE t.state END, t.stop_reason,
    coalesce(t.input_tokens, 0), coalesce(t.output_tokens, 0), coalesce(t.cache_read_tokens, 0), coalesce(t.cache_write_tokens, 0),
    t.created_at, t.started_at, t.ended_at
  FROM temp.turn_map AS m JOIN v2.turns AS t ON t.id = m.v2_id ORDER BY m.id`;

/** Items keep their payload inline up to the project's limit; a larger one is left NULL here and moved to blobs/ after. */
const ITEMS = `INSERT INTO items (session_id, turn_id, item_key, ordinal, revision, kind, payload_json, hidden, created_at, updated_at)
  SELECT i.session_id, tm.id, i.item_id, i.ordinal, i.revision, i.kind,
    CASE WHEN length(CAST(i.payload_json AS BLOB)) > (SELECT inline_payload_max_bytes FROM project_settings) THEN NULL ELSE i.payload_json END,
    CASE WHEN i.hidden THEN 1 ELSE 0 END, i.created_at, i.updated_at
  FROM v2.items AS i JOIN main.sessions AS s ON s.id = i.session_id LEFT JOIN temp.turn_map AS tm ON tm.v2_id = i.turn_id
  ORDER BY i.session_id, i.ordinal`;

/** Keep the original recipients, but settle even unread v2 mail so recovery cannot deliver it as a new turn. */
const MAIL = `INSERT INTO agent_mail (run_id, sender_session_id, recipient_session_id, kind, body, created_at, read_at)
  SELECT r.id, snd.id, rc.id, m.type, CASE WHEN m.subject <> '' THEN m.subject || char(10) || char(10) || m.body ELSE m.body END,
    m.created_at, coalesce(m.delivered_at, m.created_at)
  FROM v2.messages AS m JOIN main.sessions AS rc ON rc.id = m.recipient LEFT JOIN main.runs AS r ON r.id = m.run_id
    LEFT JOIN main.sessions AS snd ON snd.id = m.sender
  ORDER BY m.sequence`;

const EVENTS = `INSERT INTO pipeline_events (slice_id, run_id, kind, to_state, actor, data_json, at)
  SELECT m.id, r.id, e.kind, e.state, e.actor, CASE WHEN e.text <> '' THEN json_object('text', e.text) END, e.at
  FROM v2.slice_events AS e JOIN v2.slices AS vs ON vs.id = e.slice_id JOIN temp.slice_map AS m ON m.spec_path = vs.spec_path
    LEFT JOIN main.runs AS r ON r.id = e.run_id
  WHERE e.kind <> '' ORDER BY e.seq`;

/** The latest migrated dispatch of a v2 task, for the records that name a task. */
const TASK_DISPATCH = (column: string): string => `(SELECT d.id FROM v2.dispatches AS d JOIN main.step_dispatches AS sd ON sd.id = d.id
  WHERE d.task_id = ${column} ORDER BY d.attempt DESC LIMIT 1)`;

const RECORDS = `
  INSERT INTO investigations (id, milestone_id, n, question, mode, dispatch_id, agent, answer, short_answer, report_path, created_at, answered_at)
    SELECT i.id, ms.id, i.n, i.question, i.mode, ${TASK_DISPATCH('i.task_id')}, i.agent, i.answer, i.short_answer, i.report_path,
      i.created_at, i.answered_at
    FROM v2.investigations AS i JOIN main.milestones AS ms ON ms.code = i.milestone WHERE i.n >= 1 AND i.question <> '' ORDER BY i.created_at, i.id;
  INSERT INTO decisions (id, milestone_id, n, sentence, reason, investigation_id, created_at)
    SELECT canonical_decision_id(d.id), ms.id, d.n, d.sentence, d.reason, inv.id, d.created_at
    FROM v2.decisions AS d JOIN main.milestones AS ms ON ms.code = d.milestone LEFT JOIN main.investigations AS inv ON inv.id = d.investigation_id
    WHERE d.n >= 1 AND d.sentence <> '' ORDER BY d.created_at, d.id;
  INSERT INTO proposals (id, kind, agent, session_id, payload_json, state, created_at, resolved_at)
    SELECT p.id, p.kind, p.agent, s.id, p.payload_json, p.state, p.created_at, p.resolved_at
    FROM v2.proposals AS p LEFT JOIN main.sessions AS s ON s.id = p.session_id ORDER BY p.created_at, p.id;
  INSERT INTO standing_consents (key, label, value, created_at) SELECT key, label, value, created_at FROM v2.standing_answers ORDER BY key;
  INSERT INTO knowledge_deliveries (session_id, pack_name, pack_hash, delivered_at)
    SELECT k.session_id, k.pack_name, k.pack_hash, k.delivered_at FROM v2.knowledge_deliveries AS k JOIN main.sessions AS s ON s.id = k.session_id
    ORDER BY k.session_id, k.pack_name, k.pack_hash;`;

/** v2 tables this module reads; with the roadmap's, the tables a project's migration carries. */
export const WORK_TABLES = ['sessions', 'runs', 'tasks', 'dispatches', 'turns', 'items', 'messages', 'slice_events',
  'investigations', 'decisions', 'proposals', 'standing_answers', 'knowledge_deliveries'];

/** Writes the project's execution history, leaving `temp.dispatch_window` for the turn report. */
export function migrateWork(db: DatabaseSync): void {
  db.function('history_agent', { deterministic: true }, (agent) => String(agent).trim().toLowerCase() === 'lead' ? 'Lead history' : agent);
  db.function('canonical_decision_id', { deterministic: true }, (id) => canonicalId('decision', String(id)));
  for (const sql of [SESSIONS, RUNS, DISPATCHES, SESSION_DISPATCH, DISPATCH_WINDOWS, TURN_MAP, TURNS, ITEMS, MAIL, EVENTS, RECORDS]) db.exec(sql);
}
