import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { FAILURE_KINDS, HOLD_CODES, isId, LIFECYCLE_STATES } from '@relay-v3/contract';
import { afterEach, expect, test } from 'vitest';
import { plainConnection } from '../global/fixture';
import { migrate, openProjectDatabase, PROJECT_MIGRATIONS, readOnboarding, writeProjectSetup, readProjectChecks, writeProjectChecks } from '../index';
import { count, migratedProjectDb, seedPrimaryLead, seedProject } from './fixture';

const TABLES = [
  'engineering_standards', 'code_owners',
  ...['milestones', 'slices', 'slice_dependencies', 'slice_checklist', 'acceptance_checks'],
  ...['runs', 'step_dispatches', 'pipeline_runtime', 'pipeline_events', 'domain_events', 'event_deliveries'],
  ...['sessions', 'primary_lead_required', 'turns', 'items', 'item_blobs', 'agent_mail'],
  ...['worktrees', 'check_runs', 'file_changes', 'releases'],
  ...['knowledge_deliveries', 'investigations', 'decisions', 'proposals', 'baselines', 'standing_consents', 'active_processes', 'project_settings', 'workflow_triggers', 'record_attachments', 'project_integrations', 'project_checks', 'chat_reminders', 'architecture_run_records', 'architecture_issues', 'architecture_finding_decisions', 'architecture_stage2_runs', 'architecture_module_roles', 'architecture_concerns', 'architecture_finding_enrichments', 'architecture_stage2_checkpoints'],
  ...['lead_background', 'lead_watch', 'record_index_state', 'saved_record', 'lead_handover', 'inbox_state', 'worktree_sessions', 'local_items', 'work_links', 'external_links'],
];

let dir = '';
afterEach(() => rmSync(dir, { recursive: true, force: true }));

test('project.db migrates once, idempotently, into strict tables and one FTS5 index that pass the integrity and foreign-key checks', () => {
  dir = mkdtempSync(join(tmpdir(), 'relay-project-'));
  const path = join(dir, 'project.db');

  openProjectDatabase(path).db.close();
  const conn = openProjectDatabase(path); // reopening applies nothing and keeps the one settings row
  expect(migrate(conn, PROJECT_MIGRATIONS)).toBe(0);

  const { db } = conn;
  seedProject(db);
  expect(db.prepare('SELECT version, name FROM schema_migrations').all()).toEqual([
    { version: 1, name: 'initial' },
    { version: 2, name: 'workflow_runtime' },
    { version: 3, name: 'turns_active_index' },
    { version: 4, name: 'lead_chat_features' },
    { version: 5, name: 'project_settings_and_releases' },
    { version: 6, name: 'normalize_decision_ids' },
    { version: 7, name: 'unified_hold' },
    { version: 8, name: 'delivery_hardening' },
    { version: 9, name: 'agent_mail_blob' },
    { version: 10, name: 'tool_call_summaries_backfilled' },
    { version: 11, name: 'slice_queued_by' },
    { version: 12, name: 'check_rulings' },
    { version: 13, name: 'hot_query_indexes' },
    { version: 14, name: 'reconcile_releases' },
    { version: 15, name: 'governor_and_efficiency' },
    { version: 16, name: 'archive_milestones_and_chats' },
    { version: 17, name: 'efficiency_telemetry' },
    { version: 18, name: 'open_questions_index' },
    { version: 19, name: 'workflow_triggers' },
    { version: 20, name: 'trigger_outputs_and_names' },
    { version: 21, name: 'rebase_repairs' },
    { version: 22, name: 'record_attachments' },
    { version: 23, name: 'project_integrations' },
    { version: 24, name: 'playbook_recent_index' },
    { version: 25, name: 'unified_files_and_retention' },
    { version: 26, name: 'pipeline_repair_lanes' },
    { version: 27, name: 'decoupled_releases_and_delivery' },
    { version: 28, name: 'dispatch_handoff_blob' },
    { version: 29, name: 'project_checks' },
    { version: 30, name: 'qa_jpg_attachments' },
    { version: 31, name: 'chat_reminders' },
    { version: 32, name: 'project_architecture' },
    { version: 33, name: 'architecture_opt_in' },
    { version: 34, name: 'architecture_snapshot_index' },
    { version: 35, name: 'architecture_auto_refresh' },
    { version: 36, name: 'project_onboarding_and_legacy_relay' },
    { version: 37, name: 'architecture_checkpoint_hash' },
    { version: 38, name: 'architecture_audit_slots' },
    { version: 39, name: 'lead_handover' },
    { version: 40, name: 'nullable_slice_milestone' },
    { version: 41, name: 'pr_pushed_sha' },
    { version: 42, name: 'inbox_state' },
    { version: 43, name: 'train_head' },
    { version: 44, name: 'inbox_set_aside' },
    { version: 45, name: 'consent_blobs' },
    { version: 46, name: 'priority_inbox' },
    { version: 47, name: 'inbox_comparisons' },
    { version: 48, name: 'remote_work' },
    { version: 49, name: 'auto_push' },
    { version: 50, name: 'flat_turn_costs' },
    { version: 51, name: 'worktree_sessions' },
    { version: 52, name: 'pairing_handed_off' },
    { version: 53, name: 'archive_slices' },
    { version: 54, name: 'rename_parallel_models' },
    { version: 55, name: 'work' },
    { version: 56, name: 'architecture_schedule' },
    { version: 57, name: 'check_at_merge_in_flight' },
    { version: 58, name: 'external_links' },
    { version: 59, name: 'project_setup' },
    { version: 60, name: 'drop_setup_pending' },
    { version: 61, name: 'domain_events' },
    { version: 62, name: 'primary_lead' },
    { version: 63, name: 'delivery_occurrences' },
    { version: 64, name: 'work_binding' },
    { version: 65, name: 'engineering_guardrails' },
    { version: 66, name: 'retire_prose' },
    { version: 67, name: 'system_audit' },
    { version: 68, name: 'prototype_lead_lock' },
    { version: 69, name: 'architecture_v2' },
    { version: 70, name: 'named_project_checks' },
  ]);
  expect(db.prepare('PRAGMA integrity_check').all()).toEqual([{ integrity_check: 'ok' }]);
  expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
  // Every regular table is STRICT; the search index is a virtual table (its FTS5 shadow tables cannot be STRICT).
  const tables = db.prepare("SELECT name, strict FROM pragma_table_list WHERE schema = 'main' AND type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all();
  expect(tables).toEqual([...TABLES, 'schema_migrations'].sort().map((name) => ({ name, strict: 1 })));
  expect(db.prepare("SELECT name FROM pragma_table_list WHERE schema = 'main' AND type = 'virtual'").all()).toEqual([{ name: 'items_fts' }]);
  expect(db.prepare('SELECT id, worker_retention_days FROM project_settings').all()).toEqual([{ id: 1, worker_retention_days: 14 }]);
  expect(() => db.prepare('INSERT INTO project_settings (id) VALUES (2)').run()).toThrow(/CHECK/);

  // The frozen 001 state CHECK still lists retired `awaiting_gate` (folded into `active` by 007) alongside the 5 contract states.
  const slicesSql = (db.prepare("SELECT sql FROM sqlite_schema WHERE name = 'slices'").get() as { sql: string }).sql;
  const checked = (/CHECK \(state IN \(([^)]*)\)\)/.exec(slicesSql)?.[1] ?? '').split(', ').map((state) => state.slice(1, -1));
  expect(checked.filter((state) => state !== 'awaiting_gate')).toEqual([...LIFECYCLE_STATES]);

  // A path is unique among live worktrees only: a removed one's path may be taken again.
  const addWorktree = "INSERT INTO worktrees (id, kind, path, base_commit, state, created_at) VALUES ('w2', 'build', '/wt/1', 'abc', 'ready', 2)";
  expect(() => db.exec(addWorktree)).toThrow(/UNIQUE/);
  db.exec("UPDATE worktrees SET removed_at = 2 WHERE id = 'w1'");
  db.exec(addWorktree);
  db.close();
});

test('foreign keys reject orphans, and deletes cascade, restrict or set null as each link declares', () => {
  const db = migratedProjectDb();
  seedProject(db);
  const rejects = (sql: string): void => expect(() => db.exec(sql), sql).toThrow(/FOREIGN KEY/);

  // An orphan is refused in every area.
  rejects("INSERT INTO slices (id, milestone_id, title, position, created_at, updated_at) VALUES ('x', 'missing', 'X', 9, 1, 1)");
  rejects("INSERT INTO step_dispatches (id, run_id, step_name, step_type, state, created_at, updated_at) VALUES ('x', 'missing', 'b', 'agent', 'new', 1, 1)");
  rejects("INSERT INTO turns (session_id, ordinal, source, state, created_at) VALUES ('missing', 1, 'agent', 'new', 1)");
  rejects("INSERT INTO file_changes (turn_id, path, at) VALUES (999, 'a.ts', 1)");
  rejects("INSERT INTO decisions (id, milestone_id, n, sentence, reason, created_at) VALUES ('x', 'missing', 1, 'S', 'R', 1)");

  // RESTRICT: a slice that has run, and a milestone with slices or a release, cannot be deleted.
  rejects("DELETE FROM slices WHERE id = 's1'");
  rejects("DELETE FROM milestones WHERE id = 'm1'");

  // SET NULL: removing a dispatch keeps the turns, sessions, events and processes it linked, unlinked.
  db.exec("DELETE FROM step_dispatches WHERE id = 'd1'");
  expect(count(db, 'turns', 'id = 1 AND dispatch_id IS NULL')).toBe(1);
  expect(count(db, 'sessions', "id = 'w' AND dispatch_id IS NULL")).toBe(1);
  expect(count(db, 'pipeline_runtime', "slice_id = 's1' AND replan_dispatch_id IS NULL")).toBe(1);
  expect(count(db, 'active_processes', 'pid = 4242 AND dispatch_id IS NULL')).toBe(1);
  db.exec("DELETE FROM investigations WHERE id = 'i1'");
  expect(count(db, 'decisions', "id = 'dc1' AND investigation_id IS NULL")).toBe(1);
  db.exec('DELETE FROM check_runs WHERE id = 1');
  expect(count(db, 'baselines', 'check_run_id IS NULL')).toBe(1);

  // CASCADE: a session takes its turns, their items, blobs, file changes and deliveries; mail it sent stays, unsigned.
  db.exec("DELETE FROM sessions WHERE id = 'w'");
  expect([count(db, 'turns'), count(db, 'items'), count(db, 'item_blobs'), count(db, 'file_changes'), count(db, 'knowledge_deliveries')]).toEqual([0, 0, 0, 0, 0]);
  expect(count(db, 'agent_mail', 'sender_session_id IS NULL')).toBe(1);
  expect(count(db, 'proposals', 'session_id IS NULL')).toBe(1);

  // Once its run is gone a slice may go, taking its plan detail, events and runtime; its dependents lose the edge.
  db.exec("DELETE FROM runs WHERE id = 'r1'");
  expect(count(db, 'worktrees', 'run_id IS NULL')).toBe(1);
  db.exec("DELETE FROM slices WHERE id IN ('s1', 's2')");
  const owned = ['slice_dependencies', 'slice_checklist', 'acceptance_checks', 'pipeline_events', 'pipeline_runtime'];
  expect(owned.map((table) => count(db, table))).toEqual([0, 0, 0, 0, 0]);
  db.exec("DELETE FROM milestones WHERE id = 'm1'"); // its release outlives it, as a train release
  expect(count(db, 'releases', "id = 'rel1' AND milestone_id IS NULL")).toBe(1);
  db.exec("DELETE FROM releases WHERE id = 'rel1'");
  expect(count(db, 'investigations') + count(db, 'decisions')).toBe(0);
  expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
});

test('002 carries a 001 project over: the tier goes, workflow, verdict, heartbeat and wake state arrive, a release run links its release', () => {
  const db = migratedProjectDb(PROJECT_MIGRATIONS.slice(0, 1));
  seedProject(db);
  db.exec("UPDATE step_dispatches SET tier = 'deep' WHERE id = 'd1'");

  expect(migrate(plainConnection(db), PROJECT_MIGRATIONS)).toBe(PROJECT_MIGRATIONS.length - 1); // 002 to the latest
  expect(db.prepare('PRAGMA integrity_check').all()).toEqual([{ integrity_check: 'ok' }]);
  expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
  const columns = (table: string): string[] => (db.prepare(`SELECT name FROM pragma_table_info('${table}')`).all() as { name: string }[]).map((c) => c.name);
  expect(columns('step_dispatches')).not.toContain('tier');
  expect(db.prepare("SELECT required_repair, verdict, last_heartbeat_at FROM step_dispatches WHERE id = 'd1'").get())
    .toEqual({ required_repair: 0, verdict: null, last_heartbeat_at: null });
  expect(db.prepare("SELECT stopped_by_owner, wake_failures FROM sessions WHERE id = 'lead'").get()).toEqual({ stopped_by_owner: 0, wake_failures: 0 });
  expect(count(db, 'agent_mail', 'only_if_idle = 0')).toBe(1);
  expect(columns('project_settings')).toContain('lead_speed');
  expect(columns('project_settings')).not.toContain('work_source');

  // The verdict and the workflow kind are kept to what the FSM and the rankings branch on.
  const set = (sql: string): void => void db.exec(`UPDATE step_dispatches SET ${sql} WHERE id = 'd1'`);
  set("verdict = 'needs_decision', workflow_kind = 'release'");
  expect(() => set("verdict = 'maybe'")).toThrow(/CHECK/);
  expect(() => set("workflow_kind = 'chore'")).toThrow(/CHECK/);
  expect(() => set('required_repair = 2')).toThrow(/CHECK/);
  expect(() => db.exec("UPDATE runs SET workflow_kind = 'chore' WHERE id = 'r1'")).toThrow(/CHECK/);
  expect(() => db.exec("UPDATE sessions SET wake_failures = -1 WHERE id = 'lead'")).toThrow(/CHECK/);

  // A release run links its release; the link is refused when the release is missing and cleared when it goes.
  const releaseRun = (id: string, releaseId: string): void =>
    void db.exec(`INSERT INTO runs (id, release_id, workflow_slug, workflow_kind, objective, pipeline_json, state, created_at, updated_at)
      VALUES ('${id}', '${releaseId}', 'release', 'release', 'Publish', '[]', 'active', 2, 2)`);
  expect(() => releaseRun('r3', 'missing')).toThrow(/FOREIGN KEY/);
  releaseRun('r2', 'rel1');
  db.exec("UPDATE slices SET release_id = NULL; DELETE FROM releases WHERE id = 'rel1'");
  expect(count(db, 'runs', "id = 'r2' AND release_id IS NULL")).toBe(1);
  db.close();
});

test('004 carries a 003 project over: cursors, turn provenance and lineage arrive, and visible inline messages are indexed', () => {
  const db = migratedProjectDb(PROJECT_MIGRATIONS.slice(0, 3));
  seedProject(db);
  db.exec(`INSERT INTO items (id, session_id, turn_id, item_key, ordinal, kind, payload_json, hidden, created_at, updated_at) VALUES
    (2, 'w', 1, 'i2', 2, 'user_message', '{"text":"merge the queue"}', 0, 1, 1),
    (3, 'w', 1, 'i3', 3, 'agent_message_chunk', '{"text":"queue merged"}', 0, 1, 1),
    (4, 'w', 1, 'i4', 4, 'assistant_message', '{"text":"hidden queue"}', 1, 1, 1),
    (5, 'w', 1, 'i5', 5, 'tool', '{"text":"queue tool"}', 0, 1, 1),
    (6, 'w', 1, 'i6', 6, 'user_message', 'not json', 0, 1, 1)`);

  expect(migrate(plainConnection(db), PROJECT_MIGRATIONS)).toBe(PROJECT_MIGRATIONS.length - 3);
  expect(db.prepare('PRAGMA integrity_check').all()).toEqual([{ integrity_check: 'ok' }]);
  expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
  const indexed = (): number[] => (db.prepare("SELECT rowid FROM items_fts WHERE items_fts MATCH 'queue' ORDER BY rowid").all() as { rowid: number }[]).map((r) => r.rowid);
  expect(indexed()).toEqual([2, 3]); // visible messages with text; not the hidden one, the tool call or the unparseable payload
  expect(db.prepare("SELECT last_read_ordinal, last_notify_ordinal FROM sessions WHERE id = 'w'").get()).toEqual({ last_read_ordinal: 0, last_notify_ordinal: 0 });
  expect(db.prepare('SELECT active_ms, wait_ms, supersedes_turn_id FROM turns WHERE id = 1').get()).toEqual({ active_ms: 0, wait_ms: 0, supersedes_turn_id: null });
  expect(db.prepare('SELECT fts_blobs_backfilled FROM project_settings').get()).toEqual({ fts_blobs_backfilled: 0 });

  // A retry links the turn it replaces, and loses the link (not itself) when that turn goes.
  db.exec("INSERT INTO turns (id, session_id, ordinal, source, state, created_at, supersedes_turn_id, replaced_kind) VALUES (2, 'w', 2, 'owner', 'done', 2, 1, 'retried')");
  expect(() => db.exec("UPDATE turns SET replaced_kind = 'undone' WHERE id = 2")).toThrow(/CHECK/);
  expect(() => db.exec("UPDATE sessions SET last_read_ordinal = -1 WHERE id = 'w'")).toThrow(/CHECK/);
  db.exec('DELETE FROM turns WHERE id = 1');
  expect(count(db, 'turns', 'id = 2 AND supersedes_turn_id IS NULL')).toBe(1);

  // Hiding or deleting a message takes it out of the index.
  db.exec("INSERT INTO items_fts (rowid, session_id, body) VALUES (7, 'w', 'queue again')");
  db.exec("INSERT INTO items (id, session_id, item_key, ordinal, kind, payload_json, created_at, updated_at) VALUES (7, 'w', 'i7', 7, 'user_message', '{\"text\":\"queue again\"}', 2, 2)");
  db.exec('UPDATE items SET hidden = 1 WHERE id = 7');
  expect(indexed()).toEqual([]); // items 2 and 3 went with turn 1's cascade, item 7 when it was hidden
  db.close();
});

/**
 * The rankings' predicate, as `EfficiencyStore` writes it, so the efficiency indexes hold every row it reads. Since 015
 * the step-time index leads with `created_at` too, so each read names the index it walks.
 */
const RANKED_WINDOW = `ended_at IS NOT NULL AND runner_kind IS NOT NULL AND workflow_slug IS NOT NULL AND workflow_kind IS NOT NULL
  AND model_id IS NOT NULL AND created_at >= ? AND created_at < ?`;

/** Each hot lookup and the index its plan must use. */
const HOT_LOOKUPS: readonly (readonly [sql: string, index: string])[] = [
  // The building and queued slices, and the held ones by code or all of them.
  ["SELECT id FROM slices WHERE state = 'active' AND hold_code IS NULL ORDER BY updated_at", 'slices_active'],
  ["SELECT id FROM slices WHERE state = 'queued' AND hold_code IS NULL ORDER BY updated_at", 'slices_active'],
  ["SELECT id FROM slices WHERE hold_code IN ('quota', 'baseline_failing') ORDER BY updated_at", 'slices_held'],
  ['SELECT id FROM slices WHERE hold_code IS NOT NULL', 'slices_held'],
  ['SELECT id FROM slices WHERE milestone_id = ? ORDER BY position', 'slices_milestone'],
  // The start order: unheld queued slices by their explicit sequence, ties by when they were last updated.
  ["SELECT id FROM slices WHERE state = 'queued' AND hold_code IS NULL ORDER BY queued_seq, updated_at LIMIT 1", 'slices_queued_order'],
  ['SELECT slice_id FROM pipeline_runtime WHERE merge_queue_seq IS NOT NULL ORDER BY merge_queue_seq LIMIT 1', 'pipeline_runtime_merge_queue'],
  ['SELECT slice_id FROM pipeline_runtime WHERE next_retry_at IS NOT NULL AND next_retry_at <= ?', 'pipeline_runtime_retry_due'],
  ['SELECT id FROM step_dispatches WHERE run_id = ? AND ended_at IS NULL ORDER BY updated_at', 'step_dispatches_active'],
  ['SELECT id FROM turns WHERE session_id = ? ORDER BY ordinal', 'sqlite_autoindex_turns_1'],
  ['SELECT id FROM turns WHERE dispatch_id = ? ORDER BY ordinal', 'turns_dispatch'],
  // A chat's queue and its turn in flight, whatever turns it finished.
  ["SELECT id FROM turns WHERE session_id = ? AND state = 'queued' ORDER BY ordinal", 'turns_active'],
  ["SELECT id FROM turns WHERE session_id = ? AND state = 'running'", 'turns_active'],
  ['SELECT id FROM items WHERE session_id = ? AND ordinal > ? ORDER BY ordinal', 'sqlite_autoindex_items_1'],
  ['SELECT i.id FROM turns AS t JOIN items AS i ON i.turn_id = t.id WHERE t.dispatch_id = ?', 'items_turn'],
  ['SELECT 1 FROM item_blobs WHERE hash = ? LIMIT 1', 'item_blobs_hash'],
  // The owner's sent history in one chat (across chats it walks items_all_user_messages, which holds only those).
  ["SELECT id FROM items WHERE session_id = ? AND kind = 'user_message' AND hidden = 0 ORDER BY id DESC LIMIT ?", 'items_chat_user_messages'],
  ['SELECT id FROM agent_mail WHERE recipient_session_id = ? AND read_at IS NULL ORDER BY id', 'agent_mail_unread'],
  ["SELECT id, path FROM worktrees WHERE kind = 'look' AND state = ? AND removed_at IS NULL", 'worktrees_live'],
  ['SELECT id FROM worktrees WHERE path = ? AND removed_at IS NULL', 'worktrees_live_path'],
  ['SELECT 1 FROM check_runs WHERE output_hash = ? LIMIT 1', 'check_runs_output_hash'],
  ['SELECT 1 FROM agent_mail WHERE body_hash = ? LIMIT 1', 'agent_mail_body_hash'],
  ['SELECT 1 FROM standing_consents WHERE blob_hash = ? LIMIT 1', 'standing_consents_blob_hash'],
  ['SELECT pid FROM active_processes WHERE dispatch_id = ?', 'active_processes_dispatch'],
  ['SELECT id FROM releases WHERE idempotency_key = ?', 'sqlite_autoindex_releases_2'],
  ['SELECT id FROM sessions WHERE is_primary_lead = 1', 'sessions_primary_lead'],
  ['SELECT id FROM runs WHERE release_id = ?', 'runs_release'],
  ['SELECT id FROM runs WHERE workflow_slug = ? ORDER BY created_at DESC LIMIT ?', 'runs_workflow_created'],
  // EfficiencyStore: the watchdog sweep's halves, and the rankings by time window and by workflow and step.
  ['SELECT id FROM step_dispatches WHERE ended_at IS NULL AND last_heartbeat_at < ?', 'step_dispatches_heartbeat'],
  ['SELECT id FROM step_dispatches WHERE ended_at IS NULL AND last_heartbeat_at IS NULL AND created_at < ?', 'step_dispatches_heartbeat'],
  [`SELECT count(*) FROM step_dispatches INDEXED BY step_dispatches_efficiency_time WHERE ${RANKED_WINDOW} GROUP BY workflow_slug, step_name`, 'step_dispatches_efficiency_time'],
  [`SELECT count(*) FROM step_dispatches INDEXED BY step_dispatches_efficiency_workflow WHERE ${RANKED_WINDOW} AND workflow_slug = ? AND step_name = ? GROUP BY model_id`, 'step_dispatches_efficiency_workflow'],
  // 015: every finished step by time window (model, command and merge steps alike), and check runs by time window.
  ['SELECT count(*) FROM step_dispatches WHERE ended_at IS NOT NULL AND created_at >= ? AND created_at < ? GROUP BY workflow_slug, step_name', 'step_dispatches_step_time'],
  ['SELECT count(*) FROM check_runs WHERE created_at >= ? AND created_at < ? GROUP BY command', 'check_runs_created'],
];

test('006 carries a 005 project over: a legacy decision id takes a UUID, keeping its number, and an uncoded milestone takes the next M<n>', () => {
  const db = migratedProjectDb(PROJECT_MIGRATIONS.slice(0, 5));
  seedProject(db); // milestone m1 has no code
  db.exec(`INSERT INTO milestones (id, code, title, position, created_at, updated_at) VALUES ('m27', 'M27', 'Legacy', 2, 1, 1), ('m3', NULL, 'Later', 3, 1, 1);
    INSERT INTO decisions (id, milestone_id, n, sentence, reason, created_at) VALUES ('M27/d1', 'm27', 1, 'Keep it', 'v2', 1);`);
  const canonical = '00000000-0000-4000-8000-0000000000d2';
  db.exec(`INSERT INTO decisions (id, milestone_id, n, sentence, reason, created_at) VALUES ('${canonical}', 'm27', 2, 'Already new', 'v3', 1)`);

  expect(migrate(plainConnection(db), PROJECT_MIGRATIONS)).toBe(PROJECT_MIGRATIONS.length - 5);
  expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
  const decisions = db.prepare('SELECT id, milestone_id AS milestoneId, n FROM decisions ORDER BY milestone_id, n').all() as { id: string; milestoneId: string; n: number }[];
  expect(decisions.map(({ milestoneId, n }) => ({ milestoneId, n }))).toEqual([{ milestoneId: 'm1', n: 1 }, { milestoneId: 'm27', n: 1 }, { milestoneId: 'm27', n: 2 }]);
  expect(decisions.every(({ id }) => isId('milestone', id))).toBe(true); // a decision id has no kind of its own: any kind checks the canonical form
  expect(decisions.find(({ n, milestoneId }) => milestoneId === 'm27' && n === 2)?.id).toBe(canonical);
  expect(new Set(decisions.map(({ id }) => id)).size).toBe(3);
  expect(db.prepare('SELECT id, code FROM milestones ORDER BY position').all()).toEqual([{ id: 'm1', code: 'M28' }, { id: 'm27', code: 'M27' }, { id: 'm3', code: 'M29' }]);
  db.close();
});

test('007 carries a 006 project over: every legacy hold becomes one checked hold, a retry is no hold, and the gate folds into active', () => {
  const db = migratedProjectDb(PROJECT_MIGRATIONS.slice(0, 6));
  seedProject(db);
  const owner = (detail: object): string => `'owner', '${JSON.stringify(detail)}'`;
  const legacy: readonly (readonly [id: string, state: string, hold: string])[] = [
    ['stopped', 'active', "'stopped', NULL"],
    ['usage', 'active', `'usage', '${JSON.stringify({ code: 'quota_exhausted', runners: ['claude'], earliestResetAt: null })}'`],
    ['baseline', 'queued', `'baseline', '${JSON.stringify({ code: 'baseline_failing', commitId: 'abc', summary: 'Lint fails on main' })}'`],
    ['noModel', 'active', owner({ code: 'no_available_model', workflowSlug: 'build', stepName: 'b', stepType: 'agent', missingSlots: [] })],
    ['noReviewer', 'active', owner({ code: 'no_cross_family_reviewer', workflowSlug: 'build', stepName: 'r', builderFamily: 'claude', configuredCount: 1 })],
    ['decision', 'active', owner({ code: 'needs_decision', dispatchId: 'd1', summary: 'Two designs fit', findings: [] })],
    ['exhausted', 'active', owner({ code: 'escalation_exhausted', stepName: 'b', attempts: 3, lastError: 'boom' })],
    ['quota', 'active', owner({ code: 'quota_exhausted', runners: [], earliestResetAt: 9 })],
    ['requested', 'active', owner({ code: 'owner_requested', message: 'Hold for the demo' })],
    ['retrying', 'active', "'retrying', NULL"],
    ['failed', 'active', "'owner', 'failed'"],
    ['gate', 'awaiting_gate', 'NULL, NULL'],
    ['refused', 'awaiting_gate', owner({ code: 'owner_requested', message: 'Not this way' })],
  ];
  db.exec(legacy.map(([id, state, hold], i) => `INSERT INTO slices (id, milestone_id, title, position, state, hold_kind, hold_reason, created_at, updated_at)
    VALUES ('${id}', 'm1', '${id}', ${i + 10}, '${state}', ${hold}, 1, ${i + 100});`).join('\n'));

  expect(migrate(plainConnection(db), PROJECT_MIGRATIONS)).toBe(PROJECT_MIGRATIONS.length - 6);
  expect(db.prepare('PRAGMA integrity_check').all()).toEqual([{ integrity_check: 'ok' }]);
  expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
  const rows = db.prepare(`SELECT id, state, hold_code AS code, hold_message AS message, hold_since AS since, hold_detail_json ->> '$.code' AS detail
    FROM slices WHERE position >= 10 ORDER BY position`).all();
  expect(rows).toEqual([
    { id: 'stopped', state: 'active', code: 'stopped', message: 'Stopped by the owner', since: 100, detail: null },
    { id: 'usage', state: 'active', code: 'quota', message: 'Every runner that can do this step is out of quota', since: 101, detail: 'quota' },
    { id: 'baseline', state: 'queued', code: 'baseline_failing', message: 'Lint fails on main', since: 102, detail: 'baseline_failing' },
    { id: 'noModel', state: 'active', code: 'no_model', message: 'No model is available for this step', since: 103, detail: 'no_model' },
    { id: 'noReviewer', state: 'active', code: 'no_reviewer', message: 'No reviewer from another model family is available', since: 104, detail: 'no_reviewer' },
    { id: 'decision', state: 'active', code: 'needs_decision', message: 'Two designs fit', since: 105, detail: 'needs_decision' },
    { id: 'exhausted', state: 'active', code: 'escalation_exhausted', message: 'Every retry of this step failed', since: 106, detail: 'escalation_exhausted' },
    { id: 'quota', state: 'active', code: 'quota', message: 'Every runner that can do this step is out of quota', since: 107, detail: 'quota' },
    { id: 'requested', state: 'active', code: 'owner_requested', message: 'Hold for the demo', since: 108, detail: null },
    { id: 'retrying', state: 'active', code: null, message: null, since: null, detail: null },
    { id: 'failed', state: 'active', code: 'owner_requested', message: 'failed', since: 110, detail: null },
    { id: 'gate', state: 'active', code: 'waiting_owner', message: 'Waiting for the owner', since: 111, detail: null },
    { id: 'refused', state: 'active', code: 'owner_requested', message: 'Not this way', since: 112, detail: null },
  ]);
  expect(count(db, 'slices', 'hold_kind IS NOT NULL OR hold_reason IS NOT NULL')).toBe(0);

  // The CHECK names exactly the contract's hold codes, and a hold is whole or absent.
  const slicesSql = (db.prepare("SELECT sql FROM sqlite_schema WHERE name = 'slices'").get() as { sql: string }).sql;
  const checked = (/hold_code IN \(([^)]*)\)/.exec(slicesSql)?.[1] ?? '').split(',').map((code) => code.trim().slice(1, -1));
  expect(checked.sort()).toEqual([...HOLD_CODES].sort());
  const hold = (sql: string): void => void db.exec(`UPDATE slices SET ${sql} WHERE id = 's2'`);
  hold("hold_code = 'quota', hold_message = 'Out', hold_since = 1, hold_detail_json = '{}'");
  for (const partial of [
    "hold_code = 'tired', hold_message = 'Out', hold_since = 1",
    "hold_code = NULL",
    "hold_message = ''",
    "hold_since = NULL",
    "hold_detail_json = 'not json'",
    "hold_code = NULL, hold_message = NULL, hold_since = NULL",
  ]) expect(() => hold(partial), partial).toThrow(/CHECK/);
  hold('hold_code = NULL, hold_message = NULL, hold_since = NULL, hold_detail_json = NULL');
  db.close();
});

test('008 carries a 007 project over: provenance columns arrive unknown, counts are not known, and the new values are checked', () => {
  const db = migratedProjectDb(PROJECT_MIGRATIONS.slice(0, 7));
  seedProject(db);

  expect(migrate(plainConnection(db), PROJECT_MIGRATIONS)).toBe(PROJECT_MIGRATIONS.length - 7); // 008 to the latest
  expect(db.prepare('PRAGMA integrity_check').all()).toEqual([{ integrity_check: 'ok' }]);
  expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
  expect(db.prepare('SELECT exit_code, classification, counts_known FROM check_runs WHERE id = 1').get())
    .toEqual({ exit_code: null, classification: null, counts_known: 0 });
  expect(db.prepare("SELECT head_commit, findings_json, summary FROM step_dispatches WHERE id = 'd1'").get())
    .toEqual({ head_commit: null, findings_json: null, summary: null });
  expect(db.prepare("SELECT queued_seq, landed_from, landed_to, landed_paths_json FROM slices WHERE id = 's1'").get())
    .toEqual({ queued_seq: null, landed_from: null, landed_to: null, landed_paths_json: null });

  // A classification is one the check runner gives, and the counts are known or not.
  const check = (sql: string): void => void db.exec(`UPDATE check_runs SET ${sql} WHERE id = 1`);
  check("exit_code = 1, classification = 'tests_failed', counts_known = 1");
  expect(() => check("classification = 'flaky'")).toThrow(/CHECK/);
  expect(() => check('counts_known = 2')).toThrow(/CHECK/);
  // 009: existing mail stays inline, and a body's blob is named by a whole hash
  expect(db.prepare('SELECT body, body_hash AS hash FROM agent_mail').get()).toEqual({ body: 'Done', hash: null });
  expect(() => db.exec("UPDATE agent_mail SET body_hash = 'abc'")).toThrow(/CHECK/);
  db.close();
});

test('015 carries a 014 project over: governor and efficiency columns arrive unknown, failure kinds are exactly the contract\'s', () => {
  const db = migratedProjectDb(PROJECT_MIGRATIONS.slice(0, 14));
  seedProject(db);

  expect(migrate(plainConnection(db), PROJECT_MIGRATIONS)).toBe(PROJECT_MIGRATIONS.length - 14);
  expect(db.prepare('PRAGMA integrity_check').all()).toEqual([{ integrity_check: 'ok' }]);
  expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
  expect(db.prepare(`SELECT lease_wait_ms, cpu_budget, cpu_ms, peak_rss_mb, peak_procs, host_load_before, host_load_peak
    FROM check_runs WHERE id = 1`).get()).toEqual({
    lease_wait_ms: null, cpu_budget: null, cpu_ms: null, peak_rss_mb: null, peak_procs: null, host_load_before: null, host_load_peak: null,
  });
  expect(db.prepare("SELECT failure_kind FROM step_dispatches WHERE id = 'd1'").get()).toEqual({ failure_kind: null });
  expect(db.prepare("SELECT conflict_resolutions FROM pipeline_runtime WHERE slice_id = 's1'").get()).toEqual({ conflict_resolutions: 0 });
  const indexes = db.prepare("SELECT name FROM sqlite_schema WHERE type = 'index' AND name IN ('check_runs_created', 'step_dispatches_step_time') ORDER BY name").all();
  expect(indexes).toEqual([{ name: 'check_runs_created' }, { name: 'step_dispatches_step_time' }]);

  // Every contract failure kind is accepted, and nothing else; the measures are never negative.
  for (const kind of FAILURE_KINDS) db.exec(`UPDATE step_dispatches SET failure_kind = '${kind}' WHERE id = 'd1'`);
  expect(() => db.exec("UPDATE step_dispatches SET failure_kind = 'flaky' WHERE id = 'd1'")).toThrow(/CHECK/);
  db.exec('UPDATE check_runs SET lease_wait_ms = 0, cpu_budget = 2, cpu_ms = 10, peak_rss_mb = 64, peak_procs = 3, host_load_before = 0.5, host_load_peak = 1.5 WHERE id = 1');
  for (const bad of ['lease_wait_ms = -1', 'cpu_budget = 0', 'cpu_ms = -1', 'peak_rss_mb = -1', 'peak_procs = -1', 'host_load_before = -0.1', 'host_load_peak = -1']) {
    expect(() => db.exec(`UPDATE check_runs SET ${bad} WHERE id = 1`), bad).toThrow(/CHECK/);
  }
  expect(() => db.exec('UPDATE check_runs SET cpu_ms = 1.5 WHERE id = 1')).toThrow(/cannot store REAL value in INTEGER column/);
  expect(() => db.exec("UPDATE pipeline_runtime SET conflict_resolutions = -1 WHERE slice_id = 's1'")).toThrow(/CHECK/);

  // The frozen 015 CHECK still lists retired `tool_blocked_blank` alongside the contract's kinds, in order, so the two can never drift apart.
  const sql = (db.prepare("SELECT sql FROM sqlite_schema WHERE name = 'step_dispatches'").get() as { sql: string }).sql;
  const listed = /failure_kind TEXT CHECK \(failure_kind IS NULL OR failure_kind IN \(([^)]*)\)\)/.exec(sql)?.[1] ?? '';
  expect(listed.split(',').map((kind) => kind.trim().slice(1, -1)).filter((kind) => kind !== 'tool_blocked_blank')).toEqual([...FAILURE_KINDS]);
  db.close();
});

/** `sql` seeks (or walks in order) `index` first, with no table scan, temp sort or automatic index. */
function expectIndexedRead(db: DatabaseSync, sql: string, index: string): void {
  const plan = (db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all() as { detail: string }[]).map((row) => row.detail).join('\n');
  expect(plan, sql).toMatch(new RegExp(`^(SEARCH|SCAN) \\w+ USING (COVERING )?INDEX ${index}\\b`));
  expect(plan, sql).not.toMatch(/^SCAN \w+$|TEMP B-TREE|AUTOMATIC/m);
}

/**
 * The archived/visible lists 016 serves, each read in its partial index's order with no scan of the table and no sort.
 * The chat and done lists name their index, as the engine's chat list does: the planner otherwise seeks an equality index
 * (`sessions_parent`, `slices_active`) and sorts.
 */
const ARCHIVE_READS: readonly (readonly [sql: string, index: string])[] = [
  ['SELECT id FROM milestones WHERE archived_at IS NULL ORDER BY position, id', 'milestones_active_position'],
  ['SELECT id FROM milestones WHERE archived_at IS NOT NULL ORDER BY archived_at DESC, id DESC LIMIT 50', 'milestones_archived'],
  ['SELECT id FROM sessions INDEXED BY sessions_top_active WHERE parent_session_id IS NULL AND dispatch_id IS NULL AND ended_at IS NULL AND archived_at IS NULL ORDER BY updated_at DESC LIMIT 50', 'sessions_top_active'],
  ['SELECT id FROM sessions INDEXED BY sessions_top_archived WHERE parent_session_id IS NULL AND dispatch_id IS NULL AND archived_at IS NOT NULL ORDER BY archived_at DESC, updated_at DESC LIMIT 50', 'sessions_top_archived'],
  ["SELECT id FROM slices INDEXED BY slices_done_recent WHERE state IN ('completed', 'released') ORDER BY updated_at DESC, id DESC LIMIT 50", 'slices_done_recent'],
];

test('016 carries a 015 project over: nothing arrives archived, and each archive list reads its own partial index with no scan or sort', () => {
  const db = migratedProjectDb(PROJECT_MIGRATIONS.slice(0, 15));
  seedProject(db);

  expect(migrate(plainConnection(db), PROJECT_MIGRATIONS)).toBe(PROJECT_MIGRATIONS.length - 15);
  expect(db.prepare('PRAGMA integrity_check').all()).toEqual([{ integrity_check: 'ok' }]);
  expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
  expect(count(db, 'milestones', 'archived_at IS NOT NULL') + count(db, 'sessions', 'archived_at IS NOT NULL')).toBe(0);

  // A realistic spread, analyzed: most sessions are workers', few chats are archived or ended, most slices are finished.
  db.exec(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 2000)
    INSERT INTO sessions (id, agent_name, runner_kind, parent_session_id, state, created_at, updated_at, ended_at, archived_at)
      SELECT 'x' || i, 'Coder', 'codex', CASE WHEN i % 20 = 0 THEN NULL ELSE 'w' END, 'done', i, i,
        CASE WHEN i % 60 = 0 THEN i END, CASE WHEN i % 100 = 0 THEN i END FROM n;
    WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 2000)
    INSERT INTO slices (id, milestone_id, title, position, state, created_at, updated_at)
      SELECT 'y' || i, 'm1', 'Y', i + 10, CASE WHEN i % 10 = 0 THEN 'planned' WHEN i % 2 = 0 THEN 'completed' ELSE 'released' END, i, i FROM n;
    ANALYZE;`);

  for (const [sql, index] of ARCHIVE_READS) expectIndexedRead(db, sql, index);
  db.close();
});

/** The time-window and timeline reads 017 indexes, each a seek (or ordered walk) of its index with no scan or sort. */
const TELEMETRY_READS: readonly (readonly [sql: string, index: string])[] = [
  ['SELECT id FROM turns WHERE dispatch_id IS NULL AND created_at >= 10 AND created_at < 20', 'turns_chat_created'],
  ['SELECT slice_id, kind FROM pipeline_events WHERE at >= 10 AND at < 20 ORDER BY at, slice_id, id', 'pipeline_events_at'],
  ['SELECT id FROM releases ORDER BY coalesce(released_at, created_at) DESC, id DESC LIMIT 50', 'releases_timeline'],
];

test('017 carries a 016 project over: costs are attributed truthfully, zero-token dispatches take their turns\' tokens, and the new indexes serve their reads', () => {
  const db = migratedProjectDb(PROJECT_MIGRATIONS.slice(0, 16));
  seedProject(db);
  // d2 summed a reported turn; d3 was costed with no costed turn (estimated); d4 finished without rolling its turns up;
  // d5 is still running, so its zero totals are not history yet.
  db.exec(`INSERT INTO step_dispatches (id, run_id, step_name, step_type, state, cost_usd, input_tokens, created_at, updated_at, ended_at) VALUES
      ('d2', 'r1', 'review', 'agent', 'done', 0.5, 10, 2, 2, 2), ('d3', 'r1', 'plan', 'agent', 'done', 1.2, 10, 3, 3, 3),
      ('d4', 'r1', 'repair', 'agent', 'done', 0, 0, 4, 4, 4), ('d5', 'r1', 'fix', 'agent', 'running', 0, 0, 5, 5, NULL);
    INSERT INTO turns (id, session_id, dispatch_id, ordinal, source, state, created_at, cost_usd, input_tokens, output_tokens, cache_read_tokens, thought_tokens, active_ms, wait_ms) VALUES
      (2, 'w', 'd2', 2, 'agent', 'done', 2, 0.5, 10, 0, 0, 0, 0, 0), (3, 'w', 'd3', 3, 'agent', 'done', 3, 0, 10, 0, 0, 0, 0, 0),
      (4, 'w', 'd4', 4, 'agent', 'done', 4, 0, 100, 50, 10, 5, 7, 3), (5, 'w', 'd4', 5, 'agent', 'done', 5, 0, 1, 1, 0, 0, 1, 1),
      (6, 'w', 'd5', 6, 'agent', 'done', 6, 0, 100, 0, 0, 0, 0, 0);`);

  expect(migrate(plainConnection(db), PROJECT_MIGRATIONS)).toBe(PROJECT_MIGRATIONS.length - 16);
  expect(db.prepare('PRAGMA integrity_check').all()).toEqual([{ integrity_check: 'ok' }]);
  expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
  expect(db.prepare('SELECT id, cost_source AS source FROM turns ORDER BY id').all()).toEqual(
    [1, 2, 3, 4, 5, 6].map((id) => ({ id, source: id === 2 ? 'reported' : null })),
  );
  expect(db.prepare(`SELECT id, cost_source AS source, cost_usd AS cost, input_tokens AS input, output_tokens AS output,
      cache_read_tokens AS cacheRead, thought_tokens AS thought, active_ms AS active, wait_ms AS wait FROM step_dispatches ORDER BY id`).all()).toEqual([
    { id: 'd1', source: null, cost: 0, input: 0, output: 0, cacheRead: 0, thought: 0, active: 0, wait: 0 },
    { id: 'd2', source: 'reported', cost: 0.5, input: 10, output: 0, cacheRead: 0, thought: 0, active: 0, wait: 0 },
    { id: 'd3', source: 'estimated', cost: 1.2, input: 10, output: 0, cacheRead: 0, thought: 0, active: 0, wait: 0 },
    { id: 'd4', source: null, cost: 0, input: 101, output: 51, cacheRead: 10, thought: 5, active: 8, wait: 4 },
    { id: 'd5', source: null, cost: 0, input: 0, output: 0, cacheRead: 0, thought: 0, active: 0, wait: 0 },
  ]);
  // A turn is never 'mixed'; nothing stores 'unknown' (an uncosted row is NULL).
  db.exec("UPDATE turns SET cost_source = 'estimated' WHERE id = 1; UPDATE step_dispatches SET cost_source = 'mixed' WHERE id = 'd1'");
  expect(() => db.exec("UPDATE turns SET cost_source = 'mixed' WHERE id = 1")).toThrow(/CHECK/);
  expect(() => db.exec("UPDATE step_dispatches SET cost_source = 'unknown' WHERE id = 'd1'")).toThrow(/CHECK/);

  db.exec(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 2000)
    INSERT INTO turns (session_id, dispatch_id, ordinal, source, state, created_at)
      SELECT 'w', CASE WHEN i % 10 = 0 THEN NULL ELSE 'd1' END, i + 10, 'agent', 'done', i FROM n;
    WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 2000)
    INSERT INTO pipeline_events (slice_id, kind, at) SELECT CASE WHEN i % 2 = 0 THEN 's1' ELSE 's2' END, 'hold', i FROM n;
    WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 500)
    INSERT INTO releases (id, milestone_id, idempotency_key, title, target, state, created_at, updated_at, released_at)
      SELECT 'rel' || (i + 1), 'm1', 'k' || i, 'v', 'git-tag', 'done', i, i, CASE WHEN i % 3 = 0 THEN i + 1 END FROM n;
    ANALYZE;`);
  for (const [sql, index] of TELEMETRY_READS) expectIndexedRead(db, sql, index);
  db.close();
});

/** Open chat cards, project-wide and in one chat, spelling the index's predicate so the planner may use the partial index. */
const OPEN_QUESTION = `kind = 'question' AND (payload_json IS NULL OR NOT json_valid(payload_json)
  OR json_extract(payload_json, '$.state') IS NULL OR json_extract(payload_json, '$.state') = 'open')`;
const OPEN_QUESTION_READS: readonly (readonly [sql: string, index: string])[] = [
  [`SELECT id, session_id FROM items WHERE ${OPEN_QUESTION}`, 'items_open_questions'],
  [`SELECT id FROM items WHERE ${OPEN_QUESTION} AND session_id = 'w'`, 'items_open_questions'],
];

test('018 carries a 017 project over: open cards (settled ones excluded, non-JSON payloads tolerated) are read by seeking the partial index', () => {
  const db = migratedProjectDb(PROJECT_MIGRATIONS.slice(0, 17));
  seedProject(db);
  // 2: a legacy non-JSON payload, present before the index exists; 3: settled; 4: open with its payload in a blob (NULL).
  db.exec(`INSERT INTO items (id, session_id, item_key, ordinal, kind, payload_json, created_at, updated_at) VALUES
    (2, 'w', 'q2', 2, 'question', 'not json', 2, 2),
    (3, 'w', 'q3', 3, 'question', '{"state":"settled"}', 3, 3),
    (4, 'w', 'q4', 4, 'question', NULL, 4, 4)`);

  expect(migrate(plainConnection(db), PROJECT_MIGRATIONS)).toBe(PROJECT_MIGRATIONS.length - 17);
  expect(db.prepare('PRAGMA integrity_check').all()).toEqual([{ integrity_check: 'ok' }]);
  expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);

  // Writes after the index exists never fail on a non-JSON payload, and settling a card takes it out of the index.
  db.exec(`INSERT INTO items (id, session_id, item_key, ordinal, kind, payload_json, created_at, updated_at) VALUES
    (5, 'w', 'q5', 5, 'question', '{broken', 5, 5), (6, 'lead', 'q6', 1, 'question', '{"state":"open"}', 6, 6),
    (7, 'lead', 'q7', 2, 'question', '{"title":"no state yet"}', 7, 7)`);
  db.exec(`UPDATE items SET payload_json = '{"state":"answered"}' WHERE id = 6`);
  expect(db.prepare(`SELECT id FROM items WHERE ${OPEN_QUESTION} ORDER BY id`).all()).toEqual([2, 4, 5, 7].map((id) => ({ id })));

  db.exec(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 3000)
    INSERT INTO items (session_id, item_key, ordinal, kind, payload_json, created_at, updated_at)
      SELECT 'w', 'bulk' || i, i + 100, CASE WHEN i % 3 = 0 THEN 'question' ELSE 'assistant_message' END, '{"state":"settled"}', i, i FROM n;
    ANALYZE;`);
  for (const [sql, index] of OPEN_QUESTION_READS) expectIndexedRead(db, sql, index);
  db.close();
});

/** What an event and the cron scheduler read (enabled triggers only, spelling the indexes' predicates), and the trigger list (the run link's index is proved by the every-foreign-key-indexed test). */
const TRIGGER_READS: readonly (readonly [sql: string, index: string])[] = [
  ["SELECT id FROM workflow_triggers WHERE enabled = 1 AND event_kind = 'baseline_failed' ORDER BY created_at, id", 'workflow_triggers_enabled_event'],
  ['SELECT id, cron_expr FROM workflow_triggers WHERE enabled = 1 AND cron_expr IS NOT NULL ORDER BY created_at, id', 'workflow_triggers_enabled_cron'],
  ['SELECT id FROM workflow_triggers ORDER BY created_at, id', 'workflow_triggers_created'],
];

test('019 carries a 018 project over: a trigger fires on exactly one of event or cron, a deleted run unlinks it, and its reads seek their index', () => {
  const db = migratedProjectDb(PROJECT_MIGRATIONS.slice(0, 18));
  seedProject(db);
  expect(migrate(plainConnection(db), PROJECT_MIGRATIONS)).toBe(PROJECT_MIGRATIONS.length - 18);
  expect(db.prepare('PRAGMA integrity_check').all()).toEqual([{ integrity_check: 'ok' }]);
  expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);

  const insert = (cols: string, vals: string): void =>
    db.exec(`INSERT INTO workflow_triggers (id, workflow_slug, objective, ${cols}, created_at, updated_at) VALUES ('t', 'feature', 'Fix it', ${vals}, 1, 1)`);
  insert('event_kind', "'baseline_failed'");
  db.exec("DELETE FROM workflow_triggers WHERE id = 't'");
  insert('cron_expr, cooldown_ms', "'0 * * * *', 60000");
  db.exec("DELETE FROM workflow_triggers WHERE id = 't'");
  expect(() => insert('event_kind, cron_expr', "'baseline_failed', '0 * * * *'")).toThrow(/CHECK/);
  expect(() => insert('cooldown_ms', '0')).toThrow(/CHECK/);
  expect(() => insert('event_kind', "'webhook'")).toThrow(/CHECK/);
  expect(() => insert('event_kind, cooldown_ms', "'release_shipped', -1")).toThrow(/CHECK/);
  expect(() => insert('event_kind, enabled', "'release_shipped', 2")).toThrow(/CHECK/);

  // A trigger keeps living when the run it started is deleted; a run that does not exist is refused.
  insert('event_kind, last_run_id', "'release_shipped', 'r1'");
  expect(() => db.exec("UPDATE workflow_triggers SET last_run_id = 'missing' WHERE id = 't'")).toThrow(/FOREIGN KEY/);
  db.exec("DELETE FROM runs WHERE id = 'r1'");
  expect(count(db, 'workflow_triggers', "id = 't' AND last_run_id IS NULL")).toBe(1);
  expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);

  db.exec(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 2000)
    INSERT INTO workflow_triggers (id, workflow_slug, objective, event_kind, cron_expr, enabled, last_run_id, created_at, updated_at)
      SELECT 'bulk' || i, 'feature', 'Go', CASE WHEN i % 2 = 0 THEN 'baseline_failed' END, CASE WHEN i % 2 = 1 THEN '0 * * * *' END,
        i % 10 = 0, NULL, i, i FROM n;
    ANALYZE;`);
  for (const [sql, index] of TRIGGER_READS) expectIndexedRead(db, sql, index);
  db.close();
});

/** A trigger's newest-first run history and its latest ended run (the unread rule's read): both must seek `runs_trigger_created` in order. */
const TRIGGER_RUN_READS: readonly string[] = [
  "SELECT id, state, created_at, ended_at FROM runs WHERE trigger_id = 't7' ORDER BY created_at DESC LIMIT 10",
  "SELECT ended_at FROM runs WHERE trigger_id = 't7' AND ended_at IS NOT NULL ORDER BY created_at DESC LIMIT 1",
];

test('020 carries a 019 project over: each trigger keeps its last run linked, names default empty, a deleted trigger unlinks its runs, and its history reads seek their index', () => {
  const db = migratedProjectDb(PROJECT_MIGRATIONS.slice(0, 19));
  seedProject(db);
  db.exec(`INSERT INTO workflow_triggers (id, workflow_slug, objective, event_kind, last_run_id, created_at, updated_at)
    VALUES ('t', 'feature', 'Fix it', 'release_shipped', 'r1', 1, 1), ('idle', 'feature', 'Wait', 'baseline_failed', NULL, 1, 1)`);
  expect(migrate(plainConnection(db), PROJECT_MIGRATIONS)).toBe(PROJECT_MIGRATIONS.length - 19);
  expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);

  // Only the run a trigger last started is linked; the others stay unlinked, and no trigger arrives named or read.
  expect(db.prepare('SELECT id FROM runs WHERE trigger_id IS NOT NULL').all()).toEqual([{ id: 'r1' }]);
  expect(db.prepare("SELECT trigger_id FROM runs WHERE id = 'r1'").get()).toEqual({ trigger_id: 't' });
  expect(db.prepare('SELECT id, name, last_read_at FROM workflow_triggers ORDER BY id').all()).toEqual([
    { id: 'idle', name: '', last_read_at: null },
    { id: 't', name: '', last_read_at: null },
  ]);

  // A read watermark is an epoch time (never negative); a run cannot point at a trigger that does not exist.
  expect(() => db.exec("UPDATE workflow_triggers SET last_read_at = -1 WHERE id = 't'")).toThrow(/CHECK/);
  db.exec("UPDATE workflow_triggers SET last_read_at = 0 WHERE id = 't'");
  expect(() => db.exec("UPDATE runs SET trigger_id = 'missing' WHERE id = 'r1'")).toThrow(/FOREIGN KEY/);

  // Deleting the trigger keeps its run and clears the link.
  db.exec("DELETE FROM workflow_triggers WHERE id = 't'");
  expect(count(db, 'runs', "id = 'r1' AND trigger_id IS NULL")).toBe(1);
  expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);

  db.exec(`WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i < 7)
    INSERT INTO workflow_triggers (id, workflow_slug, objective, event_kind, created_at, updated_at) SELECT 't' || i, 'feature', 'Go', 'baseline_failed', 1, 1 FROM n;
    WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 2400)
    INSERT INTO runs (id, objective, pipeline_json, state, trigger_id, created_at, updated_at, ended_at)
      SELECT 'tr' || i, 'Run', '[]', 'done', 't' || (i % 8), i, i, CASE WHEN i % 5 = 0 THEN NULL ELSE i END FROM n;
    ANALYZE;`);
  for (const sql of TRIGGER_RUN_READS) expectIndexedRead(db, sql, 'runs_trigger_created');
  db.close();
});

/** The engine's merge-recovery reads: a run's latest settled non-check dispatch, and a post-rebase repair's scope warning since its last review. */
const MERGE_RECOVERY_READS: readonly string[] = [
  "SELECT step_name, outcome FROM step_dispatches WHERE run_id = 'run7' AND step_type <> 'command' AND ended_at IS NOT NULL ORDER BY created_at DESC, rowid DESC LIMIT 1",
  "SELECT max(rowid) FROM step_dispatches WHERE run_id = 'run7' AND step_type = 'review'",
];

test('021 carries a 020 project over: every slice in flight starts with no rebase repairs spent, never negative, and the recovery reads seek their index', () => {
  const db = migratedProjectDb(PROJECT_MIGRATIONS.slice(0, 20));
  seedProject(db);
  expect(migrate(plainConnection(db), PROJECT_MIGRATIONS)).toBe(PROJECT_MIGRATIONS.length - 20);
  expect(db.prepare('PRAGMA integrity_check').all()).toEqual([{ integrity_check: 'ok' }]);
  expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
  expect(db.prepare("SELECT rebase_repairs FROM pipeline_runtime WHERE slice_id = 's1'").get()).toEqual({ rebase_repairs: 0 });
  expect(() => db.exec("UPDATE pipeline_runtime SET rebase_repairs = -1 WHERE slice_id = 's1'")).toThrow(/CHECK/);
  db.exec("UPDATE pipeline_runtime SET rebase_repairs = 2 WHERE slice_id = 's1'");

  db.exec(`INSERT INTO runs (id, objective, pipeline_json, state, created_at, updated_at) VALUES ('run7', 'Run', '[]', 'active', 1, 1);
    WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 2400)
    INSERT INTO step_dispatches (id, run_id, step_name, step_type, attempt, state, created_at, updated_at, ended_at)
      SELECT 'sd' || i, CASE WHEN i % 4 = 0 THEN 'run7' ELSE 'r1' END, 'step' || (i % 6), CASE i % 3 WHEN 0 THEN 'command' WHEN 1 THEN 'review' ELSE 'repair' END,
        i, 'ended', i, i, i FROM n;
    ANALYZE;`);
  for (const sql of MERGE_RECOVERY_READS) expectIndexedRead(db, sql, 'step_dispatches_run_created');
  db.close();
});

test('022 carries a 021 project over: an attachment belongs to one milestone or one slice, goes with it, names a flat record, and is read by seeking its index', () => {
  const db = migratedProjectDb(PROJECT_MIGRATIONS.slice(0, 21));
  seedProject(db);
  expect(migrate(plainConnection(db), PROJECT_MIGRATIONS)).toBe(PROJECT_MIGRATIONS.length - 21);
  expect(db.prepare('PRAGMA integrity_check').all()).toEqual([{ integrity_check: 'ok' }]);
  expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
  const actions = db.prepare("SELECT \"table\", on_delete FROM pragma_foreign_key_list('record_attachments') ORDER BY \"table\"").all();
  expect(actions).toEqual([{ table: 'milestones', on_delete: 'CASCADE' }, { table: 'slices', on_delete: 'CASCADE' }]);

  const attach = (owner: string, path: string, note = ''): void => {
    db.prepare(`INSERT INTO record_attachments (${owner.startsWith('m') ? 'milestone_id' : 'slice_id'}, path, note, created_at) VALUES (?, ?, ?, 1)`).run(owner, path, note);
  };
  attach('m1', 'designs/home.html');
  attach('s2', 'designs/home.html', 'Use the mobile variant');
  attach('s2', 'qa/home.png');
  attach('s1', 'reports/audit.md');
  // Exactly one owner; one path per owner; a flat, visible record of the folder's own kind; a bounded note.
  const refusals = [
    "INSERT INTO record_attachments (path, created_at) VALUES ('designs/x.html', 1)",
    "INSERT INTO record_attachments (milestone_id, slice_id, path, created_at) VALUES ('m1', 's1', 'designs/x.html', 1)",
    ...['designs/a/b.html', 'designs/.x.html', 'designs/x.md', 'qa/x.gif', 'reports\\x.md', 'records/x.md', '../designs/x.html']
      .map((path) => `INSERT INTO record_attachments (slice_id, path, created_at) VALUES ('s1', '${path}', 1)`),
    `INSERT INTO record_attachments (slice_id, path, note, created_at) VALUES ('s1', 'qa/x.png', '${'n'.repeat(281)}', 1)`,
  ];
  for (const sql of refusals) expect(() => db.exec(sql), sql).toThrow(/CHECK/);
  expect(() => attach('s1', 'reports/audit.md')).toThrow(/UNIQUE/);

  // Every read and each owner's cascade seeks its own index: no scan, no sort.
  for (const [sql, index] of [
    ["SELECT path, note FROM record_attachments WHERE slice_id = 's2'", 'record_attachments_slice'],
    ["SELECT path, note FROM record_attachments WHERE milestone_id = 'm1'", 'record_attachments_milestone'],
    ["SELECT 1 FROM record_attachments WHERE slice_id = 's2' AND path = 'qa/home.png'", 'record_attachments_slice'],
  ] as const) expectIndexedRead(db, sql, index);

  // A slice takes its own attachments; its milestone takes the rest.
  db.exec("DELETE FROM runs WHERE id = 'r1'; DELETE FROM slices WHERE id = 's2'");
  expect(db.prepare('SELECT coalesce(milestone_id, slice_id) AS owner, path FROM record_attachments ORDER BY id').all())
    .toEqual([{ owner: 'm1', path: 'designs/home.html' }, { owner: 's1', path: 'reports/audit.md' }]);
  db.exec("DELETE FROM slices WHERE id = 's1'; DELETE FROM releases WHERE id = 'rel1'; DELETE FROM milestones WHERE id = 'm1'");
  expect(count(db, 'record_attachments')).toBe(0);
  expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
  db.close();
});

test('024 carries a 023 project over: the finished Playbooks are read newest first by seeking their partial index, with no scan or sort', () => {
  const db = migratedProjectDb(PROJECT_MIGRATIONS.slice(0, 23));
  seedProject(db);
  expect(migrate(plainConnection(db), PROJECT_MIGRATIONS)).toBe(PROJECT_MIGRATIONS.length - 23);
  expect(db.prepare('PRAGMA integrity_check').all()).toEqual([{ integrity_check: 'ok' }]);
  expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);

  // Slice and release runs (never Playbooks) vastly outnumber the finished Playbooks the rail reads.
  db.exec(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 3000)
    INSERT INTO runs (id, slice_id, objective, pipeline_json, state, workflow_kind, ended_at, created_at, updated_at)
      SELECT 'bulk' || i, CASE WHEN i % 2 = 0 THEN 's1' END, 'Build', '[]', 'done', CASE WHEN i % 2 = 0 THEN 'delivery' ELSE 'release' END, i, i + 10, i + 10 FROM n;
    INSERT INTO runs (id, objective, pipeline_json, state, workflow_kind, ended_at, created_at, updated_at) VALUES
      ('p1', 'Think', '[]', 'done', 'thinking', 1, 1, 1), ('p2', 'Think', '[]', 'done', 'thinking', 2, 2, 2),
      ('open', 'Think', '[]', 'active', 'thinking', NULL, 3, 3);
    ANALYZE;`);
  const finished = "SELECT id FROM runs INDEXED BY runs_playbook_recent WHERE ended_at IS NOT NULL AND slice_id IS NULL AND workflow_kind = 'thinking' ORDER BY created_at DESC, id DESC LIMIT 4";
  expectIndexedRead(db, finished, 'runs_playbook_recent');
  expect(db.prepare(finished).all()).toEqual([{ id: 'p2' }, { id: 'p1' }]); // the open Playbook and every slice run stay out
  db.close();
});

test('025 carries a 024 project over: attachments keep their rows, all 5 file kinds are accepted, and files are found and detached by path through an index', () => {
  const db = migratedProjectDb(PROJECT_MIGRATIONS.slice(0, 24));
  seedProject(db);
  db.exec(`INSERT INTO record_attachments (id, milestone_id, path, note, created_at) VALUES (7, 'm1', 'designs/home.html', 'Mobile', 5);
    INSERT INTO record_attachments (id, slice_id, path, note, created_at) VALUES (9, 's1', 'qa/home.png', '', 6)`);
  expect(migrate(plainConnection(db), PROJECT_MIGRATIONS)).toBe(PROJECT_MIGRATIONS.length - 24);
  expect(db.prepare('PRAGMA integrity_check').all()).toEqual([{ integrity_check: 'ok' }]);
  expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
  expect(db.prepare('SELECT id, milestone_id, slice_id, path, note, created_at FROM record_attachments ORDER BY id').all()).toEqual([
    { id: 7, milestone_id: 'm1', slice_id: null, path: 'designs/home.html', note: 'Mobile', created_at: 5 },
    { id: 9, milestone_id: null, slice_id: 's1', path: 'qa/home.png', note: '', created_at: 6 },
  ]);
  const actions = db.prepare("SELECT \"table\", on_delete FROM pragma_foreign_key_list('record_attachments') ORDER BY \"table\"").all();
  expect(actions).toEqual([{ table: 'milestones', on_delete: 'CASCADE' }, { table: 'slices', on_delete: 'CASCADE' }]);
  const tableSql = (db.prepare("SELECT sql FROM sqlite_schema WHERE name = 'record_attachments'").get() as { sql: string }).sql;
  expect(tableSql).toMatch(/STRICT/);

  // Each of the 5 kinds is one visible file directly in its folder; an upload's `.relay-media` sidecar, hidden, nested, backslashed and over-long paths are not.
  const insert = (path: string): void => {
    db.prepare("INSERT INTO record_attachments (slice_id, path, created_at) VALUES ('s2', ?, 1)").run(path);
  };
  for (const path of ['docs/guide.md', 'designs/a.html', 'reports/a.md', 'qa/a.png', 'qa/a.jpg', 'uploads/photo.jpeg', 'uploads/notes.txt']) expect(() => insert(path), path).not.toThrow();
  for (const path of ['uploads/photo.png.relay-media', 'uploads/.hidden', 'docs/.hidden.md', 'uploads/a/b.png', 'docs/a/b.md', 'uploads\\x.png', 'docs/x.txt', 'uploads/', `uploads/${'x'.repeat(213)}`, 'records/x.md']) {
    expect(() => insert(path), path).toThrow(/CHECK/);
  }
  expect(() => insert(`uploads/${'x'.repeat(212)}`)).not.toThrow(); // 220 chars exactly

  // By-path lookups, ordered listing and detaching seek `record_attachments_path`; the owner reads keep their own indexes.
  db.exec("INSERT INTO record_attachments (slice_id, path, created_at) VALUES ('s1', 'docs/guide.md', 1); ANALYZE");
  expectIndexedRead(db, 'SELECT milestone_id, slice_id, path, note FROM record_attachments ORDER BY path, id', 'record_attachments_path');
  expectIndexedRead(db, "DELETE FROM record_attachments WHERE path = 'docs/guide.md'", 'record_attachments_path');
  expectIndexedRead(db, "SELECT path FROM record_attachments WHERE slice_id = 's2'", 'record_attachments_slice');
  expectIndexedRead(db, "SELECT path FROM record_attachments WHERE milestone_id = 'm1'", 'record_attachments_milestone');

  // Retention: 30 days by default for the existing row too; Off is NULL; a day is the least.
  expect(db.prepare('SELECT file_retention_days AS days FROM project_settings').get()).toEqual({ days: 30 });
  db.exec('UPDATE project_settings SET file_retention_days = NULL');
  db.exec('UPDATE project_settings SET file_retention_days = 1');
  for (const days of ['0', '-5']) expect(() => db.exec(`UPDATE project_settings SET file_retention_days = ${days}`), days).toThrow(/CHECK/);
  db.close();
});

test('028 carries a 027 project over: dispatches keep their rows, a handoff hash is NULL or 64 chars, and its partial index covers the sweep probe', () => {
  const db = migratedProjectDb(PROJECT_MIGRATIONS.slice(0, 27));
  seedProject(db);
  db.exec("INSERT INTO runs (id, objective, pipeline_json, state, created_at, updated_at) VALUES ('r28', 'Run', '[]', 'done', 1, 1)");
  db.exec("INSERT INTO step_dispatches (id, run_id, step_name, step_type, state, created_at, updated_at) VALUES ('d28', 'r28', 'build', 'agent', 'done', 1, 1)");
  expect(migrate(plainConnection(db), PROJECT_MIGRATIONS)).toBe(PROJECT_MIGRATIONS.length - 27);
  expect(db.prepare('PRAGMA integrity_check').all()).toEqual([{ integrity_check: 'ok' }]);
  expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
  expect(db.prepare("SELECT handoff_blob_hash AS h FROM step_dispatches WHERE id = 'd28'").get()).toEqual({ h: null });
  db.exec(`UPDATE step_dispatches SET handoff_blob_hash = '${'a'.repeat(64)}'`);
  for (const bad of ['abc', '', 'a'.repeat(65)]) expect(() => db.exec(`UPDATE step_dispatches SET handoff_blob_hash = '${bad}'`), bad).toThrow(/CHECK/);
  expect(
    (db.prepare("EXPLAIN QUERY PLAN SELECT 1 FROM step_dispatches WHERE handoff_blob_hash = 'x'").all() as { detail: string }[]).map((row) => row.detail).join('\n'),
  ).toMatch(/USING COVERING INDEX step_dispatches_handoff_hash/);
  db.close();
});

test('project_checks keeps an ordered list of checks, refuses a folder that leaves the repository, an empty command and a repeat, and reads in order with no sort', () => {
  const db = migratedProjectDb();
  const conn = plainConnection(db);
  expect(readProjectChecks(conn)).toEqual([]);
  const checks = [{ cwd: 'ticket fetcher', command: 'npm test' }, { cwd: '.', command: 'npm run lint', name: 'lint' }, { cwd: 'game', command: 'npm test' }];
  conn.transaction(() => writeProjectChecks(conn, checks));
  expect(readProjectChecks(conn)).toStrictEqual(checks); // written order, not alphabetical; unnamed checks carry no `name`
  conn.transaction(() => writeProjectChecks(conn, [{ cwd: 'game', command: 'cargo test' }]));
  expect(readProjectChecks(conn)).toEqual([{ cwd: 'game', command: 'cargo test' }]); // a write replaces
  conn.transaction(() => writeProjectChecks(conn, []));
  expect(readProjectChecks(conn)).toEqual([]);

  const insert = (cwd: string, command: string, position = 5): void => void db.prepare('INSERT INTO project_checks (position, cwd, command) VALUES (?, ?, ?)').run(position, cwd, command);
  for (const cwd of ['', '/abs', 'a/', 'a\\b', 'a//b', '..', '../x', 'a/..', 'a/../b', './a', 'a/.', 'a/./b', 'a\0b']) expect(() => insert(cwd, 'true'), JSON.stringify(cwd)).toThrow(/CHECK/);
  for (const command of ['', '  ']) expect(() => insert('.', command), JSON.stringify(command)).toThrow(/CHECK/);
  expect(() => insert('.', 'true', -1)).toThrow(/CHECK/);
  insert('a b', 'true');
  expect(() => insert('a b', 'true', 6)).toThrow(/UNIQUE/);
  expect(() => conn.transaction(() => writeProjectChecks(conn, [{ cwd: '.', command: 'x' }, { cwd: '..', command: 'y' }]))).toThrow(/CHECK/);
  expect(readProjectChecks(conn)).toEqual([{ cwd: 'a b', command: 'true' }]); // the refused write changed nothing
  const plan = (db.prepare('EXPLAIN QUERY PLAN SELECT cwd, command FROM project_checks ORDER BY position').all() as { detail: string }[]).map((row) => row.detail).join('\n');
  expect(plan).not.toMatch(/TEMP B-TREE/);
  db.close();
});

test('031 creates STRICT chat_reminders with session FK cascade, checks, and indexed due and next-schedule lookups', () => {
  const db = migratedProjectDb(PROJECT_MIGRATIONS.slice(0, 30));
  expect(migrate(plainConnection(db), PROJECT_MIGRATIONS)).toBe(PROJECT_MIGRATIONS.length - 30);
  expect(db.prepare('PRAGMA integrity_check').all()).toEqual([{ integrity_check: 'ok' }]);
  expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);

  seedPrimaryLead(db);
  db.exec("INSERT INTO sessions (id, agent_name, runner_kind, state, created_at, updated_at) VALUES ('s-rem', 'Coder', 'claude', 'open', 1, 1)");
  const add = db.prepare(`INSERT INTO chat_reminders (id, session_id, note, cron_expr, due_at, enabled, fire_count, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, 1, 1)`);
  add.run('rem-1', 's-rem', 'Check CI', null, 500, 1, 0);
  add.run('rem-2', 's-rem', 'Daily check', '0 9 * * *', 1000, 1, 0);
  add.run('rem-3', 's-rem', 'Already fired', null, null, 0, 1);

  expect(() => add.run('rem-blank', 's-rem', '   ', null, 500, 1, 0)).toThrow(/CHECK/);
  expect(() => add.run('rem-nodue', 's-rem', 'Missing due', null, null, 1, 0)).toThrow(/CHECK/);
  expect(() => add.run('rem-negfire', 's-rem', 'Bad count', null, 500, 1, -1)).toThrow(/CHECK/);
  expect(() => add.run('rem-badfk', 'missing', 'Orphan', null, 500, 1, 0)).toThrow(/FOREIGN KEY/);

  db.exec('ANALYZE');
  for (const [sql, index] of [
    ['SELECT id, session_id, note, cron_expr, due_at FROM chat_reminders WHERE enabled = 1 AND due_at IS NOT NULL AND due_at <= 600 ORDER BY due_at, id', 'chat_reminders_due'],
    ['SELECT due_at FROM chat_reminders WHERE enabled = 1 AND due_at IS NOT NULL ORDER BY due_at ASC, id ASC LIMIT 1', 'chat_reminders_due'],
    ["SELECT id, note, enabled, due_at FROM chat_reminders WHERE session_id = 's-rem' AND enabled = 1 ORDER BY due_at, id", 'chat_reminders_session'],
  ] as const) {
    const plan = (db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all() as { detail: string }[]).map((row) => row.detail).join('\n');
    expect(plan, sql).toMatch(new RegExp(`USING (COVERING )?INDEX ${index}\\b`));
    expect(plan, sql).not.toMatch(/^SCAN \w+$|TEMP B-TREE|AUTOMATIC/m);
  }

  db.exec("DELETE FROM sessions WHERE id = 's-rem'");
  expect(db.prepare('SELECT count(*) AS n FROM chat_reminders').get()).toEqual({ n: 0 });
  expect(db.prepare('SELECT id, agent_name, is_primary_lead FROM sessions').all())
    .toEqual([{ id: 'lead', agent_name: 'Lead', is_primary_lead: 1 }]);
  expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
  db.close();
});

test('032 creates STRICT architecture_snapshots (indexed on scanned_at DESC) and architecture_suppressions with checks', () => {
  const db = migratedProjectDb(PROJECT_MIGRATIONS.slice(0, 31));
  expect(migrate(plainConnection(db), PROJECT_MIGRATIONS.slice(0, 66))).toBe(66 - 31);
  expect(db.prepare('PRAGMA integrity_check').all()).toEqual([{ integrity_check: 'ok' }]);
  expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);

  const addSnap = db.prepare(`INSERT INTO architecture_snapshots
    (id, commit_sha, window_days, file_count, health_pct, watch_pct, trouble_pct, trouble_count, watch_count, cycle_count, outdated_doc_count, snapshot_json, scanned_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  addSnap.run('snap-1', 'abc123', 30, 12, 90, 8, 2, 1, 2, 0, 1, '{"parts":[]}', 1000);
  addSnap.run('snap-2', 'def456', 30, 12, 95, 5, 0, 0, 1, 0, 0, '{"parts":[]}', 2000);

  expect(() => addSnap.run('  ', 'abc', 30, 1, 100, 0, 0, 0, 0, 0, 0, '{}', 1000)).toThrow(/CHECK/);
  expect(() => addSnap.run('snap-bad-win', 'abc', 0, 1, 100, 0, 0, 0, 0, 0, 0, '{}', 1000)).toThrow(/CHECK/);
  expect(() => addSnap.run('snap-bad-pct', 'abc', 30, 1, 101, 0, 0, 0, 0, 0, 0, '{}', 1000)).toThrow(/CHECK/);
  expect(() => addSnap.run('snap-bad-json', 'abc', 30, 1, 100, 0, 0, 0, 0, 0, 0, 'not-json', 1000)).toThrow(/CHECK/);
  expect(() => addSnap.run('snap-neg-at', 'abc', 30, 1, 100, 0, 0, 0, 0, 0, 0, '{}', -1)).toThrow(/CHECK/);

  const addSup = db.prepare(`INSERT INTO architecture_suppressions (finding_key, kept_as_is, note, created_at, updated_at)
    VALUES (?, ?, ?, 1, 1)`);
  addSup.run('file:src/big.ts', 1, 'Stable legacy module');
  addSup.run('doc:docs/old.md', 0, null);
  expect(() => addSup.run('   ', 1, null)).toThrow(/CHECK/);
  expect(() => addSup.run('file:x', 2, null)).toThrow(/CHECK/);

  db.exec('ANALYZE');
  const latestPlan = (db.prepare('EXPLAIN QUERY PLAN SELECT id, health_pct, scanned_at FROM architecture_snapshots ORDER BY scanned_at DESC, id DESC LIMIT 1').all() as { detail: string }[])
    .map((row) => row.detail).join('\n');
  expect(latestPlan).toMatch(/USING (COVERING )?INDEX architecture_snapshots_scanned_at\b/);
  expect(latestPlan).not.toMatch(/^SCAN \w+$|TEMP B-TREE|AUTOMATIC/m);

  const rangePlan = (db.prepare('EXPLAIN QUERY PLAN SELECT id, trouble_count, scanned_at FROM architecture_snapshots WHERE scanned_at >= 500 ORDER BY scanned_at DESC, id DESC').all() as { detail: string }[])
    .map((row) => row.detail).join('\n');
  expect(rangePlan).toMatch(/USING (COVERING )?INDEX architecture_snapshots_scanned_at\b/);
  expect(rangePlan).not.toMatch(/^SCAN \w+$|TEMP B-TREE|AUTOMATIC/m);
  expect(db.prepare('SELECT id FROM architecture_snapshots ORDER BY scanned_at DESC, id DESC LIMIT 1').get()).toEqual({ id: 'snap-2' });
  expect(db.prepare('SELECT kept_as_is FROM architecture_suppressions WHERE finding_key = ?').get('file:src/big.ts')).toEqual({ kept_as_is: 1 });
  db.close();
});

test('hot lookups use their index with no table scan, every foreign key is indexed, and no table has a project column', () => {
  const db = migratedProjectDb();
  for (const [sql, index] of HOT_LOOKUPS) {
    const plan = (db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all() as { detail: string }[]).map((row) => row.detail).join('\n');
    expect(plan, sql).not.toMatch(/\bSCAN (?!CONSTANT)|AUTOMATIC/);
    expect(plan, sql).toMatch(new RegExp(`INDEX ${index}\\b`));
  }

  const columns = db
    .prepare("SELECT t.name AS tbl, c.name AS col FROM pragma_table_list AS t, pragma_table_info(t.name) AS c WHERE t.schema = 'main'")
    .all() as { tbl: string; col: string }[];
  expect(columns.filter(({ col }) => col === 'project')).toEqual([]);

  // Every foreign key leads an index (or the primary key), so a parent's delete never scans the child. A composite
  // key is checked on its first column.
  const unindexed = db
    .prepare(
      `SELECT t.name AS tbl, fk."from" AS col FROM pragma_table_list AS t, pragma_foreign_key_list(t.name) AS fk
       WHERE t.schema = 'main' AND fk.seq = 0 AND NOT EXISTS (
         SELECT 1 FROM pragma_index_list(t.name) AS il, pragma_index_info(il.name) AS ii
         WHERE il.partial = 0 AND ii.seqno = 0 AND ii.name = fk."from")
       AND NOT EXISTS (SELECT 1 FROM pragma_table_info(t.name) AS c WHERE c.name = fk."from" AND c.pk = 1)`,
    )
    .all();
  expect(unindexed).toEqual([]);
  db.close();
});

/** The engine's chat list (first page and older pages, as `LIST_ALL` reads them) and a run's latest judged dispatch. */
const SORTED_READS: readonly (readonly [sql: string, args: readonly (string | number)[], index: string])[] = [
  ['SELECT id FROM sessions INDEXED BY sessions_top_updated WHERE parent_session_id IS NULL AND dispatch_id IS NULL ORDER BY updated_at DESC LIMIT ?', [50], 'sessions_top_updated'],
  ['SELECT id FROM sessions INDEXED BY sessions_top_updated WHERE parent_session_id IS NULL AND dispatch_id IS NULL AND updated_at < ? ORDER BY updated_at DESC LIMIT ?', [1000, 50], 'sessions_top_updated'],
  ["SELECT step_name FROM step_dispatches WHERE run_id = ? AND verdict IS NOT NULL ORDER BY created_at DESC, rowid DESC LIMIT 1", ['run7'], 'step_dispatches_run_created'],
];

test('the chat list and a run\'s dispatches read their index in order, with no scan or sort, in under 1 ms among thousands of rows', () => {
  const db = migratedProjectDb();
  seedProject(db);
  db.exec(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 2000)
    INSERT INTO runs (id, objective, pipeline_json, state, created_at, updated_at) SELECT 'run' || i, 'Run', '[]', 'done', i, i FROM n WHERE i <= 100;
    WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 2000)
    INSERT INTO step_dispatches (id, run_id, step_name, step_type, state, verdict, created_at, updated_at)
      SELECT 'sd' || i, 'run' || (i % 100 + 1), 'step' || i, 'agent', 'done', CASE WHEN i % 3 = 0 THEN 'approve' END, i % 7, i FROM n;
    WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 2000)
    INSERT INTO sessions (id, agent_name, runner_kind, dispatch_id, state, created_at, updated_at)
      SELECT 'x' || i, 'Coder', 'codex', CASE WHEN i % 20 = 0 THEN NULL ELSE 'sd' || i END, 'done', i, i FROM n;
    ANALYZE;`);

  for (const [sql, args, index] of SORTED_READS) {
    const plan = (db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all() as { detail: string }[]).map((row) => row.detail).join('\n');
    // A first page walks the partial index whole (SCAN … USING INDEX); every other read seeks it (SEARCH).
    expect(plan, sql).toMatch(new RegExp(`^(SEARCH|SCAN) \\w+ USING (COVERING )?INDEX ${index}\\b`));
    expect(plan, sql).not.toMatch(/^SCAN \w+$|TEMP B-TREE|AUTOMATIC/m);
    // The fastest of a few runs, so a busy machine's pause is not counted as the query's cost.
    const statement = db.prepare(sql);
    const elapsed = Array.from({ length: 5 }, () => {
      const start = performance.now();
      statement.all(...args);
      return performance.now() - start;
    });
    expect(Math.min(...elapsed), sql).toBeLessThan(1);
  }
  db.close();
});

test('036 starts legacy .relay/ files paused, constrains both columns, and writes a new project\'s reviewed setup in one transaction', () => {
  const db = migratedProjectDb();
  const conn = plainConnection(db);
  expect(readOnboarding(conn)).toEqual({ recorded: false, mode: 'paused', state: { legacyChoice: null, startOnboarding: false, dismissedAt: null, completedAt: null } });
  expect(() => db.exec("UPDATE project_settings SET legacy_relay_mode = 'auto'")).toThrow(/CHECK/);
  expect(() => db.exec("UPDATE project_settings SET onboarding_state_json = 'no'")).toThrow(/CHECK/);

  const state = { legacyChoice: 'keep' as const, startOnboarding: true, dismissedAt: null, completedAt: null };
  const setup = { targetBranch: 'dev', checks: [{ cwd: '.', command: 'npm test' }], copy: ['.env'], architectureEnabled: true, legacyRelayMode: 'keep' as const, onboarding: state };
  const settings = db.prepare('SELECT target_branch AS branch, architecture_enabled AS arch FROM project_settings');
  const before = settings.get();
  // a refused check rolls the whole setup back
  expect(() => writeProjectSetup(conn, { ...setup, checks: [{ cwd: '..', command: 'x' }] })).toThrow(/CHECK/);
  expect(settings.get()).toEqual(before);

  writeProjectSetup(conn, setup);
  expect(settings.get()).toEqual({ branch: 'dev', arch: 1 });
  expect(readProjectChecks(conn)).toEqual(setup.checks);
  expect(db.prepare('SELECT local_files_json AS files, legacy_setup AS legacy FROM project_settings').get()).toEqual({ files: '[".env"]', legacy: 'imported' });
  expect(readOnboarding(conn)).toEqual({ recorded: true, mode: 'keep', state });
  db.close();
});

test.each([
  ['a brand-new project', '', 'paused'],
  ['a project whose engine has woken', "UPDATE project_settings SET target_branch = 'main'", 'keep'],
  ['a project with only a chat', "INSERT INTO sessions (id, agent_name, runner_kind, is_primary_lead, state, created_at, updated_at) VALUES ('lead', 'Lead', 'claude', 1, 'open', 1, 1)", 'keep'],
  ['a project with only a slice', `INSERT INTO milestones (id, title, position, created_at, updated_at) VALUES ('m1', 'M', 1, 1, 1);
    INSERT INTO slices (id, milestone_id, title, position, created_at, updated_at) VALUES ('s1', 'm1', 'S', 1, 1, 1)`, 'keep'],
])('036 upgrading %s at 035 leaves its legacy .relay/ files as they were used', (_, used, mode) => {
  const db = migratedProjectDb(PROJECT_MIGRATIONS.slice(0, 35));
  db.exec(used);
  const conn = plainConnection(db);
  migrate(conn, PROJECT_MIGRATIONS);
  expect(readOnboarding(conn).mode).toBe(mode);
  db.close();
});

test('037 indexes saved checkpoint hashes over existing snapshots, and the sweep probe seeks that index', () => {
  const db = migratedProjectDb(PROJECT_MIGRATIONS.slice(0, 36));
  db.exec(`INSERT INTO architecture_snapshots
    (id, commit_sha, window_days, file_count, health_pct, watch_pct, trouble_pct, trouble_count, watch_count, cycle_count, outdated_doc_count, snapshot_json, scanned_at)
    VALUES ('snap', 'abc', 30, 1, 100, 0, 0, 0, 0, 0, 0, '{"review":{"completedPasses":{"replyHash":"h"}}}', 1)`);
  expect(migrate(plainConnection(db), PROJECT_MIGRATIONS.slice(0, 66))).toBe(66 - 36);
  expect(db.prepare('PRAGMA integrity_check').all()).toEqual([{ integrity_check: 'ok' }]);
  expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
  const plan = (db.prepare("EXPLAIN QUERY PLAN SELECT 1 FROM architecture_snapshots WHERE json_extract(snapshot_json, '$.review.completedPasses.replyHash') = 'h'").all() as { detail: string }[])
    .map((row) => row.detail).join('\n');
  expect(plan).toMatch(/SEARCH architecture_snapshots USING COVERING INDEX architecture_checkpoint_hash/);
  db.close();
});

test('038 adds the audit-slot journal beside existing snapshots, keyed by window and slot, with an indexed blob hash', () => {
  const db = migratedProjectDb(PROJECT_MIGRATIONS.slice(0, 37));
  db.exec(`INSERT INTO architecture_snapshots
    (id, commit_sha, window_days, file_count, health_pct, watch_pct, trouble_pct, trouble_count, watch_count, cycle_count, outdated_doc_count, snapshot_json, scanned_at)
    VALUES ('snap', 'abc', 30, 1, 100, 0, 0, 0, 0, 0, 0, '{"parts":[]}', 1)`);
  expect(migrate(plainConnection(db), PROJECT_MIGRATIONS.slice(0, 66))).toBe(66 - 37);
  expect(db.prepare('PRAGMA integrity_check').all()).toEqual([{ integrity_check: 'ok' }]);
  expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
  expect(db.prepare('SELECT id, snapshot_json AS json FROM architecture_snapshots').all()).toEqual([{ id: 'snap', json: '{"parts":[]}' }]);

  const add = db.prepare('INSERT INTO architecture_audit_slots (window_days, slot_key, plan_id, blob_hash) VALUES (?, ?, ?, ?)');
  const hash = 'a'.repeat(64);
  add.run(30, 'src', hash, hash);
  add.run(7, 'src', hash, hash); // each window keeps its own slots
  expect(() => add.run(30, 'src', hash, hash)).toThrow(/UNIQUE/);
  for (const bad of [[14, 'k', hash, hash], [30, '', hash, hash], [30, 'k'.repeat(65), hash, hash], [30, 'k', 'short', hash], [30, 'k', hash, 'short']] as const) {
    expect(() => add.run(...bad), String(bad)).toThrow(/CHECK/);
  }
  const plan = (sql: string): string => (db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all() as { detail: string }[]).map((row) => row.detail).join('\n');
  expect(plan('SELECT slot_key, plan_id, blob_hash FROM architecture_audit_slots WHERE window_days = 30'))
    .toMatch(/SEARCH architecture_audit_slots USING INDEX sqlite_autoindex_architecture_audit_slots_1/);
  expect(plan(`SELECT 1 FROM architecture_audit_slots WHERE blob_hash = '${hash}'`))
    .toMatch(/SEARCH architecture_audit_slots USING COVERING INDEX architecture_audit_slots_hash/);
  db.close();
});

test('the Inbox reads its last 30 days of replies and results by index alone', () => {
  const db = migratedProjectDb();
  const open = 'parent_session_id IS NULL AND dispatch_id IS NULL AND ended_at IS NULL AND archived_at IS NULL';
  const reads: readonly (readonly [sql: string, index: string])[] = [
    [`SELECT id, last_reply_preview FROM sessions INDEXED BY sessions_urgent_unread WHERE ${open} AND last_urgent_ordinal > last_read_ordinal AND updated_at >= 1 ORDER BY updated_at DESC, id DESC`, 'sessions_urgent_unread'],
    [`SELECT id FROM sessions INDEXED BY sessions_unread WHERE ${open} AND last_notify_ordinal > last_read_ordinal AND updated_at >= 1 ORDER BY updated_at DESC, id DESC`, 'sessions_unread'],
    ["SELECT id FROM runs WHERE slice_id IS NULL AND workflow_kind = 'thinking' AND state = 'failed' AND updated_at >= 1 ORDER BY updated_at DESC, id DESC", 'runs_thinking_recent'],
    ["SELECT id FROM slices INDEXED BY slices_completed_recent WHERE state IN ('completed', 'released') AND completed_at >= 1 ORDER BY completed_at DESC, id DESC", 'slices_completed_recent'],
    ['SELECT id FROM releases WHERE released_at IS NOT NULL AND released_at >= 1 ORDER BY released_at DESC, id DESC', 'releases_recent'],
    ["SELECT id FROM runs INDEXED BY runs_comparison_recent WHERE slice_id IS NULL AND release_id IS NULL AND workflow_kind = 'delivery' AND updated_at >= 1 ORDER BY updated_at DESC, id DESC", 'runs_comparison_recent'],
  ];
  for (const [sql, index] of reads) expectIndexedRead(db, sql, index);
  db.close();
});
