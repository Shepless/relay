import { FAILURE_KINDS, HOLD_CODES, isId, LIFECYCLE_STATES } from '@relay-v3/contract';
import { copyFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterAll, beforeAll, describe, expect, onTestFinished, test } from 'vitest';
import { plainConnection } from '../../src/global/fixture';
import { BlobStore, discardWorktreeSession, isWorktreeSessionDiscarded, ItemPayloads, migrate, openConnection, openDatabase, openProjectDatabase, PROJECT_MIGRATIONS, readOnboarding, readProjectChecks, registerWorktreeSession, writeProjectChecks, writeProjectSetup } from '../../src/index';
import { count, migratedProjectDb, primaryLeadDb, seedPrimaryLead, seedProject } from '../../src/project/fixture';
import { createLocalItem, editLocalItem, listOpenLocalItems, readLocalItem, setLocalItemClosed } from '../../src/project/local-items';
import { insertWorkLink, linkForOwner, linksForItem } from '../../src/project/work-links';

// Historical databases are replayed once per version, each on top of the newest older one, and copied per use.
const history = mkdtempSync(join(tmpdir(), 'relay-history-'));
const versions = new Map<number, string>();
let copies = 0;
afterAll(() => rmSync(history, { recursive: true, force: true }));

/** The file of a private `project.db` holding the first `version` migrations. */
function historyFile(version: number): string {
  let file = versions.get(version);
  if (!file) {
    file = join(history, `${version}.db`);
    const older = Math.max(0, ...[...versions.keys()].filter((known) => known < version));
    if (older) copyFileSync(versions.get(older)!, file);
    const base = openDatabase(file);
    migrate(plainConnection(base), PROJECT_MIGRATIONS.slice(0, version));
    base.exec('PRAGMA journal_mode = DELETE');
    base.close();
    versions.set(version, file);
  }
  const copy = join(history, `copy-${++copies}.db`);
  copyFileSync(file, copy);
  return copy;
}

/** That database, open until the test ends; a test carries it forward with `upgrade`, adding rows as an older program would have. */
function projectAt(version: number): DatabaseSync {
  const db = openDatabase(historyFile(version));
  onTestFinished(() => {
    if (db.isOpen) db.close();
  });
  return db;
}

const upgrade = (db: DatabaseSync, version = PROJECT_MIGRATIONS.length): number => migrate(plainConnection(db), PROJECT_MIGRATIONS.slice(0, version));

/** Tries `change`, then migration `version`'s own SQL, against `db` as it stands, and puts `db` back. */
function trial(db: DatabaseSync, version: number, change: () => void, check: () => void): void {
  db.exec('SAVEPOINT trial');
  change();
  db.exec(PROJECT_MIGRATIONS[version - 1]!.sql);
  check();
  db.exec('ROLLBACK TO trial; RELEASE trial');
}

/** A private, fully migrated `project.db`, closed when the test ends. */
function latest(): DatabaseSync {
  const db = migratedProjectDb();
  onTestFinished(() => db.close());
  return db;
}

const WORK_FILTER = '{"label":"bug", "mine":true}';
const WORK_BINDING = "SELECT integration_key, connection_id, config_json FROM project_integrations WHERE area = 'work'";

const AUDIT_NOTICE = '{"event":"milestone_completed","mode":"event"}';
const AUDIT_SETTINGS = `SELECT architecture_auto_refresh AS auto, architecture_schedule_json AS notice,
  architecture_schedule_updated_at AS rev FROM project_settings`;

const TABLES = [
  'engineering_standards', 'code_owners',
  ...['milestones', 'slices', 'slice_dependencies', 'slice_checklist', 'acceptance_checks'],
  ...['runs', 'step_dispatches', 'pipeline_runtime', 'pipeline_events', 'domain_events', 'event_deliveries'],
  ...['sessions', 'primary_lead_required', 'turns', 'items', 'item_blobs', 'agent_mail'],
  ...['worktrees', 'check_runs', 'file_changes', 'releases'],
  ...['knowledge_deliveries', 'investigations', 'decisions', 'proposals', 'baselines', 'standing_consents', 'active_processes', 'project_settings', 'workflow_triggers', 'record_attachments', 'project_integrations', 'project_checks', 'chat_reminders', 'architecture_run_records', 'architecture_issues', 'architecture_finding_decisions', 'architecture_stage2_runs', 'architecture_module_roles', 'architecture_concerns', 'architecture_finding_enrichments', 'architecture_stage2_checkpoints'],
  ...['lead_background', 'lead_watch', 'record_index_state', 'saved_record', 'lead_handover', 'inbox_state', 'worktree_sessions', 'local_items', 'work_links', 'external_links'],
];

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
  ["SELECT config_json FROM project_integrations WHERE area = 'deployment'", 'sqlite_autoindex_project_integrations_1'],
  ['SELECT area FROM project_integrations WHERE connection_id = ?', 'project_integrations_connection'],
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
  ['SELECT id FROM slices WHERE archived_at IS NOT NULL ORDER BY archived_at DESC, id DESC LIMIT 50', 'slices_archived'],
  ['SELECT id FROM sessions INDEXED BY sessions_top_active WHERE parent_session_id IS NULL AND dispatch_id IS NULL AND ended_at IS NULL AND archived_at IS NULL ORDER BY updated_at DESC LIMIT 50', 'sessions_top_active'],
  ['SELECT id FROM sessions INDEXED BY sessions_top_archived WHERE parent_session_id IS NULL AND dispatch_id IS NULL AND archived_at IS NOT NULL ORDER BY archived_at DESC, updated_at DESC LIMIT 50', 'sessions_top_archived'],
  ["SELECT id FROM slices INDEXED BY slices_done_recent WHERE state IN ('completed', 'released') ORDER BY updated_at DESC, id DESC LIMIT 50", 'slices_done_recent'],
];

/** The time-window and timeline reads 017 indexes, each a seek (or ordered walk) of its index with no scan or sort. */
const TELEMETRY_READS: readonly (readonly [sql: string, index: string])[] = [
  ['SELECT id FROM turns WHERE dispatch_id IS NULL AND created_at >= 10 AND created_at < 20', 'turns_chat_created'],
  ['SELECT slice_id, kind FROM pipeline_events WHERE at >= 10 AND at < 20 ORDER BY at, slice_id, id', 'pipeline_events_at'],
  ['SELECT id FROM releases ORDER BY coalesce(released_at, created_at) DESC, id DESC LIMIT 50', 'releases_timeline'],
];

/** Open chat cards, project-wide and in one chat, spelling the index's predicate so the planner may use the partial index. */
const OPEN_QUESTION = `kind = 'question' AND (payload_json IS NULL OR NOT json_valid(payload_json)
  OR json_extract(payload_json, '$.state') IS NULL OR json_extract(payload_json, '$.state') = 'open')`;

const OPEN_QUESTION_READS: readonly (readonly [sql: string, index: string])[] = [
  [`SELECT id, session_id FROM items WHERE ${OPEN_QUESTION}`, 'items_open_questions'],
  [`SELECT id FROM items WHERE ${OPEN_QUESTION} AND session_id = 'w'`, 'items_open_questions'],
];

/** What an event and the cron scheduler read (enabled triggers only, spelling the indexes' predicates), and the trigger list (the run link's index is proved by the every-foreign-key-indexed test). */
const TRIGGER_READS: readonly (readonly [sql: string, index: string])[] = [
  ["SELECT id FROM workflow_triggers WHERE enabled = 1 AND event_kind = 'baseline_failed' ORDER BY created_at, id", 'workflow_triggers_enabled_event'],
  ['SELECT id, cron_expr FROM workflow_triggers WHERE enabled = 1 AND cron_expr IS NOT NULL ORDER BY created_at, id', 'workflow_triggers_enabled_cron'],
  ['SELECT id FROM workflow_triggers ORDER BY created_at, id', 'workflow_triggers_created'],
];

/** A trigger's newest-first run history and its latest ended run (the unread rule's read): both must seek `runs_trigger_created` in order. */
const TRIGGER_RUN_READS: readonly string[] = [
  "SELECT id, state, created_at, ended_at FROM runs WHERE trigger_id = 't7' ORDER BY created_at DESC LIMIT 10",
  "SELECT ended_at FROM runs WHERE trigger_id = 't7' AND ended_at IS NOT NULL ORDER BY created_at DESC LIMIT 1",
];

/** The engine's merge-recovery reads: a run's latest settled non-check dispatch, and a post-rebase repair's scope warning since its last review. */
const MERGE_RECOVERY_READS: readonly string[] = [
  "SELECT step_name, outcome FROM step_dispatches WHERE run_id = 'run7' AND step_type <> 'command' AND ended_at IS NOT NULL ORDER BY created_at DESC, rowid DESC LIMIT 1",
  "SELECT max(rowid) FROM step_dispatches WHERE run_id = 'run7' AND step_type = 'review'",
];

/** The engine's chat list (first page and older pages, as `LIST_ALL` reads them) and a run's latest judged dispatch. */
const SORTED_READS: readonly (readonly [sql: string, index: string])[] = [
  ['SELECT id FROM sessions INDEXED BY sessions_top_updated WHERE parent_session_id IS NULL AND dispatch_id IS NULL ORDER BY updated_at DESC LIMIT ?', 'sessions_top_updated'],
  ['SELECT id FROM sessions INDEXED BY sessions_top_updated WHERE parent_session_id IS NULL AND dispatch_id IS NULL AND updated_at < ? ORDER BY updated_at DESC LIMIT ?', 'sessions_top_updated'],
  ["SELECT step_name FROM step_dispatches WHERE run_id = ? AND verdict IS NOT NULL ORDER BY created_at DESC, rowid DESC LIMIT 1", 'step_dispatches_run_created'],
];

const step = (step_name: string, step_type: string, extra: object = {}) => ({ step_name, step_type, adapter: null, enabled: true, models: [], max_retries: 1, timeout_ms: null, idle_timeout_ms: null, ...extra });

const legacy = JSON.stringify({ steps: [
  step('build', 'agent'), step('test', 'command', { adapter: 'project-check', timeout_ms: 1800000 }), step('review', 'review'),
  step('merge', 'merge', { adapter: 'merge-queue', timeout_ms: 600000 }),
] });

const RELAY_RECIPE = '{"kind":"registry","registry":"10.99.0.1:5000","image":"shepless/relay","dockerfile":"deploy/Dockerfile","context":"."}';

/** The deployment binding 023 leaves for a project whose 022 `release_target` was `target`; undefined when it leaves none. */
function deploymentAfter023(db: DatabaseSync, target: string | null): unknown {
  db.prepare('UPDATE project_settings SET release_target = ? WHERE id = 1').run(target);
  db.exec(PROJECT_MIGRATIONS[22]!.sql);
  expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
  expect(db.prepare('SELECT release_target AS target FROM project_settings').get()).toEqual({ target }); // left as it was
  const row = db.prepare("SELECT integration_key AS integrationKey, connection_id AS connectionId, config_json AS config FROM project_integrations WHERE area = 'deployment'").get() as
    | { integrationKey: string; connectionId: string | null; config: string }
    | undefined;
  return row && { ...row, config: JSON.parse(row.config) as unknown };
}

const relay = (config: object) => ({ integrationKey: 'relay', connectionId: null, config });

const healthy = (db: DatabaseSync): void => {
  expect(db.prepare('PRAGMA integrity_check').all()).toEqual([{ integrity_check: 'ok' }]);
  expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
};

/** Turn `n` of chat `chat`, ending at time `n * 10` with `used` tokens of `size` in context. */
const turn = (db: DatabaseSync, chat: string, n: number, used: number | null, size: number | null = 200_000, state = 'done'): void => {
  db.prepare(`INSERT INTO turns (session_id, ordinal, source, state, context_used, context_size, created_at, ended_at)
    VALUES (?, ?, 'owner', ?, ?, ?, ?, ?)`).run(chat, n, state, used, size, n * 10 - 5, n * 10);
};

const modelSwitch = (db: DatabaseSync, chat: string, n: number, createdAt: number, updatedAt: number): void => {
  db.prepare(`INSERT INTO items (session_id, item_key, ordinal, kind, payload_json, created_at, updated_at)
    VALUES (?, ?, ?, 'model_switch', '{"reason":"you_chose","status":"switched"}', ?, ?)`).run(chat, `model_switch:${n}`, n, createdAt, updatedAt);
};

test('an empty project.db migrates once, idempotently, into strict tables and one FTS5 index that pass the integrity and foreign-key checks', () => {
  const dir = mkdtempSync(join(history, 'fresh-'));
  const path = join(dir, 'project.db');

  const replay = openConnection(path); // every migration in turn, not the copied template
  expect(migrate(replay, PROJECT_MIGRATIONS)).toBe(PROJECT_MIGRATIONS.length);
  replay.db.close();
  const conn = openProjectDatabase(path); // reopening applies nothing and keeps the one settings row
  expect(migrate(conn, PROJECT_MIGRATIONS)).toBe(0);

  const { db } = conn;
  expect(db.prepare('SELECT id, dirty FROM record_index_state').all()).toEqual([{ id: 1, dirty: 1 }]);
  expect(db.prepare(AUDIT_SETTINGS).get()).toEqual({ auto: 0, notice: null, rev: null });
  expect(db.prepare('SELECT architecture_enabled AS enabled FROM project_settings').get()).toEqual({ enabled: 0 });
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
  healthy(db);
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
});

test('hot lookups, the Inbox and handover reads seek their index, and every foreign key is indexed', () => {
  const db = latest();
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

  // the Inbox reads its last 30 days of replies and results by index alone
  const openChat = 'parent_session_id IS NULL AND dispatch_id IS NULL AND ended_at IS NULL AND archived_at IS NULL';
  const reads: readonly (readonly [sql: string, index: string])[] = [
    [`SELECT id, last_reply_preview FROM sessions INDEXED BY sessions_urgent_unread WHERE ${openChat} AND last_urgent_ordinal > last_read_ordinal AND updated_at >= 1 ORDER BY updated_at DESC, id DESC`, 'sessions_urgent_unread'],
    [`SELECT id FROM sessions INDEXED BY sessions_unread WHERE ${openChat} AND last_notify_ordinal > last_read_ordinal AND updated_at >= 1 ORDER BY updated_at DESC, id DESC`, 'sessions_unread'],
    ["SELECT id FROM runs WHERE slice_id IS NULL AND workflow_kind = 'thinking' AND state = 'failed' AND updated_at >= 1 ORDER BY updated_at DESC, id DESC", 'runs_thinking_recent'],
    ["SELECT id FROM slices INDEXED BY slices_completed_recent WHERE state IN ('completed', 'released') AND completed_at >= 1 ORDER BY completed_at DESC, id DESC", 'slices_completed_recent'],
    ['SELECT id FROM releases WHERE released_at IS NOT NULL AND released_at >= 1 ORDER BY released_at DESC, id DESC', 'releases_recent'],
    ["SELECT id FROM runs INDEXED BY runs_comparison_recent WHERE slice_id IS NULL AND release_id IS NULL AND workflow_kind = 'delivery' AND updated_at >= 1 ORDER BY updated_at DESC, id DESC", 'runs_comparison_recent'],
  ];
  for (const [sql, index] of reads) expectIndexedRead(db, sql, index);

  const exchange = "state IN ('done', 'completed') AND source IN ('owner', 'user', 'answer', 'retry', 'steer', 'system') AND replaced_kind IS NULL";
  const lookups: readonly (readonly [sql: string, index: string])[] = [
    [`SELECT id FROM items WHERE session_id = ? AND kind = 'question' AND CASE WHEN json_valid(payload_json) THEN payload_json ->> 'state' IN ('answered', 'skipped')
    AND json_type(payload_json, '$.approval') = 'object' AND json_extract(payload_json, '$.approval.settledAt') IS NULL ELSE 0 END`, 'unclaimed_approval'],
    [`SELECT ordinal FROM items WHERE session_id = ? AND kind = 'model_switch' AND hidden = 0 AND CASE WHEN json_valid(payload_json)
    THEN payload_json ->> 'reason' = 'compacted' AND payload_json ->> 'status' = 'switched' ELSE 0 END LIMIT 100`, 'fresh_compacts'],
    [`SELECT count(*) FROM turns WHERE session_id = ? AND ${exchange}`, 'fresh_exchanges'],
    [`SELECT ordinal FROM turns INDEXED BY fresh_exchanges WHERE session_id = ? AND ${exchange} AND source <> 'system' ORDER BY ordinal LIMIT 201`, 'fresh_exchanges'],
    ['SELECT id FROM runs WHERE lead_session_id = ? AND ended_at IS NULL', 'owned_open_runs'],
    ["SELECT id FROM slices WHERE queued_by_session_id = ? AND (state IN ('queued', 'active', 'completed') OR hold_code IS NOT NULL)", 'owned_live_slices'],
    [`SELECT id FROM runs WHERE lead_session_id = ? AND slice_id IS NULL AND release_id IS NULL AND workflow_kind = 'delivery'
    AND CASE WHEN json_valid(pipeline_json) THEN json_type(pipeline_json, '$.card.decision') = 'null' ELSE 0 END`, 'unsettled_trials'],
    ["SELECT id FROM items WHERE session_id = ? AND kind = 'notice' AND updated_at >= ?", 'changed_cards'],
    ['SELECT id FROM agent_mail WHERE recipient_session_id = ? AND read_at IS NULL ORDER BY id', 'agent_mail_unread'],
    ['SELECT id FROM agent_mail WHERE wake_turn_id = ?', 'mail_turn'],
    ['SELECT id FROM agent_mail WHERE event_key = ?', 'mail_event'],
    ["SELECT path FROM saved_record WHERE kind = 'report' ORDER BY mtime_ms DESC, path LIMIT 3", 'recent_records'],
    ['SELECT work_key FROM lead_watch WHERE session_id = ?', 'watch_chat'],
    ['SELECT source FROM lead_handover WHERE origin_turn_id = ?', 'handover_origin'],
    ["SELECT source FROM lead_handover WHERE phase = 'preparing'", 'one_transfer'],
  ];
  for (const [sql, index] of lookups) {
    const plan = (db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all() as { detail: string }[]).map((row) => row.detail).join('\n');
    expect(plan, sql).toMatch(new RegExp(`SEARCH \\w+ USING (COVERING )?INDEX ${index} `));
    expect(plan, sql).not.toMatch(/SCAN|TEMP B-TREE/);
  }

  for (const [sql, index] of [
    ["SELECT 1 FROM worktree_sessions WHERE milestone_id = 'm1'", 'worktree_sessions_milestone'],
    ["SELECT 1 FROM work_links WHERE source = 'local' AND namespace = '' AND remote_id = 'b'", 'work_links_key'],
    ["SELECT 1 FROM work_links WHERE slice_id = 'v'", 'work_links_slice'],
    ["SELECT 1 FROM work_links WHERE session_id = 'v'", 'work_links_session'],
    ["SELECT 1 FROM work_links WHERE milestone_id = 'v'", 'work_links_milestone'],
    ['SELECT id FROM local_items WHERE closed_at IS NULL ORDER BY created_at, id', 'local_items_open'],
    ["SELECT id FROM external_links WHERE provider = 'github' AND scope_id = 'o/r' AND kind = 'issue' AND remote_id = '1'", '\\w*external_links\\w*'],
    ['SELECT milestone_id, slice_id, path, note FROM record_attachments ORDER BY path, id', 'record_attachments_path'],
    ["DELETE FROM record_attachments WHERE path = 'docs/guide.md'", 'record_attachments_path'],
    ["SELECT path FROM record_attachments WHERE slice_id = 's2'", 'record_attachments_slice'],
    ["SELECT path FROM record_attachments WHERE milestone_id = 'm1'", 'record_attachments_milestone'],
    ["SELECT id FROM slices INDEXED BY slices_unreleased_completed WHERE state = 'completed' AND release_id IS NULL ORDER BY milestone_id, position, id", 'slices_unreleased_completed'],
    ["SELECT id, pr_number, delivery_branch FROM slices INDEXED BY slices_open_pr WHERE pr_state = 'open'", 'slices_open_pr'],
    ["SELECT 1 FROM step_dispatches WHERE handoff_blob_hash = 'x'", 'step_dispatches_handoff_hash'],
    ['SELECT id, session_id, note, cron_expr, due_at FROM chat_reminders WHERE enabled = 1 AND due_at IS NOT NULL AND due_at <= 600 ORDER BY due_at, id', 'chat_reminders_due'],
    ["SELECT id, note, enabled, due_at FROM chat_reminders WHERE session_id = 's' AND enabled = 1 ORDER BY due_at, id", 'chat_reminders_session'],
  ] as const) expectIndexedRead(db, sql, index);
});

test('lists and histories read their index in order, with no scan or sort, among thousands of analyzed rows', () => {
  const db = latest();
  seedProject(db);
  // Mostly workers' sessions, other runs' dispatches, finished slices, settled cards and disabled triggers, as a long-lived project holds.
  db.exec(`CREATE TEMP TABLE n AS WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 2000) SELECT i FROM n;
    INSERT INTO workflow_triggers (id, workflow_slug, objective, event_kind, cron_expr, enabled, created_at, updated_at)
      SELECT 't' || i, 'feature', 'Go', CASE WHEN i % 2 = 0 THEN 'baseline_failed' END, CASE WHEN i % 2 = 1 THEN '0 * * * *' END, i % 10 = 0, i, i FROM n;
    INSERT INTO runs (id, slice_id, objective, pipeline_json, state, workflow_kind, trigger_id, created_at, updated_at, ended_at)
      SELECT 'run' || i, CASE WHEN i % 2 = 0 THEN 's1' END, 'Run', '[]', 'done', CASE WHEN i % 2 = 0 THEN 'delivery' ELSE 'release' END, 't' || (i % 8 + 1), i + 10, i + 10, CASE WHEN i % 5 > 0 THEN i END FROM n;
    INSERT INTO runs (id, objective, pipeline_json, state, workflow_kind, ended_at, created_at, updated_at) VALUES
      ('p1', 'Think', '[]', 'done', 'thinking', 1, 1, 1), ('p2', 'Think', '[]', 'done', 'thinking', 2, 2, 2), ('open', 'Think', '[]', 'active', 'thinking', NULL, 3, 3);
    INSERT INTO step_dispatches (id, run_id, step_name, step_type, attempt, state, verdict, created_at, updated_at, ended_at)
      SELECT 'sd' || i, 'run' || (i % 100 + 1), 'step' || (i % 6), CASE i % 3 WHEN 0 THEN 'command' WHEN 1 THEN 'review' ELSE 'repair' END, i, 'done', CASE WHEN i % 3 = 0 THEN 'approve' END, i % 7, i, i FROM n;
    INSERT INTO sessions (id, agent_name, runner_kind, parent_session_id, dispatch_id, state, created_at, updated_at, ended_at, archived_at)
      SELECT 'x' || i, 'Coder', 'codex', CASE WHEN i % 20 > 0 THEN 'w' END, CASE WHEN i % 20 > 0 THEN 'sd' || i END, 'done', i, i, CASE WHEN i % 60 = 0 THEN i END, CASE WHEN i % 100 = 0 THEN i END FROM n;
    INSERT INTO slices (id, milestone_id, title, position, state, created_at, updated_at)
      SELECT 'y' || i, 'm1', 'Y', i + 10, CASE WHEN i % 10 = 0 THEN 'planned' WHEN i % 2 = 0 THEN 'completed' ELSE 'released' END, i, i FROM n;
    INSERT INTO turns (session_id, dispatch_id, ordinal, source, state, created_at) SELECT 'w', CASE WHEN i % 10 > 0 THEN 'd1' END, i + 10, 'agent', 'done', i FROM n;
    INSERT INTO pipeline_events (slice_id, kind, at) SELECT CASE WHEN i % 2 = 0 THEN 's1' ELSE 's2' END, 'hold', i FROM n;
    INSERT INTO releases (id, milestone_id, idempotency_key, title, target, state, created_at, updated_at, released_at)
      SELECT 'rel' || (i + 1), 'm1', 'k' || i, 'v', 'git-tag', 'done', i, i, CASE WHEN i % 3 = 0 THEN i + 1 END FROM n WHERE i <= 500;
    INSERT INTO items (session_id, item_key, ordinal, kind, payload_json, created_at, updated_at)
      SELECT 'w', 'bulk' || i, i + 100, CASE WHEN i % 3 = 0 THEN 'question' ELSE 'assistant_message' END, '{"state":"settled"}', i, i FROM n;
    DROP TABLE n; ANALYZE;`);

  for (const [sql, index] of [...SORTED_READS, ...ARCHIVE_READS, ...TELEMETRY_READS, ...OPEN_QUESTION_READS, ...TRIGGER_READS]) expectIndexedRead(db, sql, index);
  for (const sql of TRIGGER_RUN_READS) expectIndexedRead(db, sql, 'runs_trigger_created');
  for (const sql of MERGE_RECOVERY_READS) expectIndexedRead(db, sql, 'step_dispatches_run_created');
  const finished = "SELECT id FROM runs INDEXED BY runs_playbook_recent WHERE ended_at IS NOT NULL AND slice_id IS NULL AND workflow_kind = 'thinking' ORDER BY created_at DESC, id DESC LIMIT 4";
  expectIndexedRead(db, finished, 'runs_playbook_recent');
  expect(db.prepare(finished).all()).toEqual([{ id: 'p2' }, { id: 'p1' }]); // the open Playbook and every slice run stay out
});

test('columns refuse values the contract does not know, and hold and failure codes match it exactly', () => {
  const db = latest();
  seedProject(db);
  const tableSql = (name: string) => String(db.prepare('SELECT sql FROM sqlite_schema WHERE name = ?').get(name)?.['sql']);
  const listed = (sql: string | undefined) => (sql ?? '').split(',').map((code) => code.trim().slice(1, -1));
  expect(listed(/hold_code IN \(([^)]*)\)/.exec(tableSql('slices'))?.[1]).sort()).toEqual([...HOLD_CODES].sort());
  // The frozen 015 CHECK still lists retired `tool_blocked_blank` alongside the contract's kinds, in order.
  expect(listed(/failure_kind IN \(([^)]*)\)/.exec(tableSql('step_dispatches'))?.[1]).filter((kind) => kind !== 'tool_blocked_blank')).toEqual([...FAILURE_KINDS]);

  const hash = 'a'.repeat(64);
  for (const [target, accepted, refused] of [
    ['step_dispatches', ["verdict = 'needs_decision', workflow_kind = 'release'", ...FAILURE_KINDS.map((kind) => `failure_kind = '${kind}'`), "cost_source = 'mixed'", `handoff_blob_hash = '${hash}'`],
      ["verdict = 'maybe'", "workflow_kind = 'chore'", 'required_repair = 2', "failure_kind = 'flaky'", "cost_source = 'unknown'", "handoff_blob_hash = 'abc'", "handoff_blob_hash = ''", `handoff_blob_hash = '${hash}a'`]],
    ['runs', ["workflow_kind = 'release'"], ["workflow_kind = 'chore'"]],
    ['sessions', ["last_reply_preview = 'Hi'"], ['wake_failures = -1', 'last_read_ordinal = -1', 'last_urgent_ordinal = -1', 'fresh_after = -2', `last_reply_preview = '${'x'.repeat(241)}'`]],
    ['turns', ["cost_source = 'estimated'"], ["cost_source = 'mixed'", "replaced_kind = 'undone'"]],
    // a hold is whole or absent
    ["slices", ["hold_code = 'quota', hold_message = 'Out', hold_since = 1, hold_detail_json = '{}'"],
      ["hold_code = 'tired'", 'hold_code = NULL', "hold_message = ''", 'hold_since = NULL', "hold_detail_json = 'not json'", 'hold_code = NULL, hold_message = NULL, hold_since = NULL', "batch_id = ''"]],
    ['check_runs', ["exit_code = 1, classification = 'tests_failed', counts_known = 1", 'lease_wait_ms = 0, cpu_budget = 2, cpu_ms = 10, peak_rss_mb = 64, peak_procs = 3, host_load_before = 0.5, host_load_peak = 1.5', "cwd = 'game'"],
      ["classification = 'flaky'", 'counts_known = 2', 'lease_wait_ms = -1', 'cpu_budget = 0', 'cpu_ms = -1', 'peak_rss_mb = -1', 'peak_procs = -1', 'host_load_before = -0.1', 'host_load_peak = -1', "cwd = '../x'"]],
    ['agent_mail', [`body_hash = '${hash}'`], ["body_hash = 'abc'"]],
    ['pipeline_runtime', ["rebase_repairs = 2, review_repairs = 2, repair_lane = 'review'"], ['conflict_resolutions = -1', 'rebase_repairs = -1', 'check_repairs = -1', "repair_lane = 'build'"]],
    ['project_settings', ['file_retention_days = NULL', 'file_retention_days = 1', `machine_setup_json = '{"os":"linux"}'`],
      ['file_retention_days = 0', 'architecture_enabled = 2', 'auto_push = 2', "workspace_setup_command = '   '", "machine_setup_json = '[]'", "machine_setup_json = 'nope'", "local_files_json = '{}'", "legacy_setup = 'other'",
        "legacy_relay_mode = 'auto'", "onboarding_state_json = 'no'"]],
  ] as const) {
    for (const change of accepted) db.exec(`UPDATE ${target} SET ${change}`);
    for (const change of refused) expect(() => db.exec(`UPDATE ${target} SET ${change}`), `${target}: ${change}`).toThrow(/CHECK/);
  }
  expect(() => db.exec('UPDATE check_runs SET cpu_ms = 1.5')).toThrow(/cannot store REAL value in INTEGER column/);

  // A trigger fires on exactly one of event or cron.
  const trigger = (cols: string, vals: string) => db.exec(`INSERT INTO workflow_triggers (id, workflow_slug, objective, ${cols}, created_at, updated_at) VALUES ('t', 'feature', 'Fix it', ${vals}, 1, 1)`);
  for (const [cols, vals] of [
    ['event_kind, cron_expr', "'baseline_failed', '0 * * * *'"], ['cooldown_ms', '0'], ['event_kind', "'webhook'"], ['event_kind, cooldown_ms', "'release_shipped', -1"],
    ['event_kind, enabled', "'release_shipped', 2"], ['event_kind, last_read_at', "'release_shipped', -1"],
  ] as const) expect(() => trigger(cols, vals), cols).toThrow(/CHECK/);
  trigger('cron_expr, cooldown_ms', "'0 * * * *', 60000");
  healthy(db);
});

test('foreign keys reject orphans, and deletes cascade, restrict or set null as each link declares', () => {
  const db = latest();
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

  // A trigger and the run it last started outlive each other, unlinked; so do a retried turn and the turn that replaced it.
  db.exec("INSERT INTO workflow_triggers (id, workflow_slug, objective, event_kind, last_run_id, created_at, updated_at) VALUES ('t', 'feature', 'Go', 'release_shipped', 'r1', 1, 1); UPDATE runs SET trigger_id = 't', release_id = 'rel1'");
  rejects("UPDATE runs SET trigger_id = 'missing'");
  rejects("UPDATE runs SET release_id = 'missing'");
  rejects("UPDATE workflow_triggers SET last_run_id = 'missing'");
  db.exec("DELETE FROM workflow_triggers WHERE id = 't'");
  expect(count(db, 'runs', "id = 'r1' AND trigger_id IS NULL")).toBe(1);
  db.exec("INSERT INTO turns (id, session_id, ordinal, source, state, created_at, supersedes_turn_id, replaced_kind) VALUES (2, 'lead', 1, 'owner', 'done', 2, 1, 'retried')");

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
  expect([count(db, 'turns'), count(db, 'items'), count(db, 'item_blobs'), count(db, 'file_changes'), count(db, 'knowledge_deliveries')]).toEqual([1, 0, 0, 0, 0]);
  expect(count(db, 'turns', 'id = 2 AND supersedes_turn_id IS NULL')).toBe(1);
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

test('attachments, reminders, backlog items and links keep one owner, refuse bad rows and go with their owner', () => {
  const db = latest();
  const conn = plainConnection(db);
  seedProject(db);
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
    ...['designs/a/b.html', 'designs/.x.html', 'designs/x.md', 'qa/x.gif', 'reports\\x.md', 'records/x.md', '../designs/x.html',
      'uploads/photo.png.relay-media', 'uploads/.hidden', 'docs/x.txt', 'uploads/', `uploads/${'x'.repeat(213)}`]
      .map((path) => `INSERT INTO record_attachments (slice_id, path, created_at) VALUES ('s1', '${path}', 1)`),
    `INSERT INTO record_attachments (slice_id, path, note, created_at) VALUES ('s1', 'qa/x.png', '${'n'.repeat(281)}', 1)`,
  ];
  for (const sql of refusals) expect(() => db.exec(sql), sql).toThrow(/CHECK/);
  expect(() => attach('s1', 'reports/audit.md')).toThrow(/UNIQUE/);
  for (const path of ['docs/guide.md', 'qa/a.jpg', 'uploads/photo.jpeg', `uploads/${'x'.repeat(212)}`]) attach('s1', path); // 220 characters is the longest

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

  createLocalItem(conn, { id: 'a', title: 'First' }, 1);
  createLocalItem(conn, { id: 'b', title: 'Second', body: 'text' }, 2);
  expect(() => createLocalItem(conn, { id: 'c', title: '' }, 3)).toThrow(/CHECK/);
  expect(editLocalItem(conn, 'a', 2, { title: 'x', body: '' }, 4)).toBe(false);
  expect(editLocalItem(conn, 'a', 1, { title: 'First!', body: '' }, 4)).toBe(true);
  expect(setLocalItemClosed(conn, 'a', true, 5)).toBe(true);
  expect(setLocalItemClosed(conn, 'a', true, 6)).toBe(false);
  expect(readLocalItem(conn, 'a')).toMatchObject({ title: 'First!', rev: 3, closedAt: 5 });
  expect(listOpenLocalItems(conn, 10).map((i) => i.id)).toEqual(['b']);

  db.exec("INSERT INTO sessions (id, agent_name, runner_kind, state, created_at, updated_at) VALUES ('c1', 'Pair', 'claude', 'open', 1, 1)");
  db.exec("INSERT INTO worktree_sessions (session_id, created_at) VALUES ('c1', 1)");
  const base = { source: 'local', namespace: '', remoteId: 'b', kind: 'plan', requestDigest: 'd' };
  insertWorkLink(conn, { ...base, id: 'l1', requestId: 'r1', owner: { sliceId: 's2' } }, 7);
  insertWorkLink(conn, { ...base, id: 'l2', requestId: 'r2', kind: 'pairing', owner: { sessionId: 'c1' } }, 8);
  expect(() => insertWorkLink(conn, { ...base, id: 'l3', requestId: 'r1', owner: { milestoneId: 'm1' } }, 9)).toThrow(/UNIQUE/);
  expect(() => insertWorkLink(conn, { ...base, id: 'l4', requestId: 'r4', owner: { sliceId: 'nope' } }, 9)).toThrow(/FOREIGN KEY/);
  const insert = "INSERT INTO work_links (id, kind, source, namespace, remote_id, request_id, request_digest, created_at, slice_id, milestone_id) VALUES ('x', 'plan', 'local', '', 'b', 'rx', 'd', 1, ?, ?)";
  expect(() => db.prepare(insert).run(null, null)).toThrow(/CHECK/);
  expect(() => db.prepare(insert).run('s2', 'm1')).toThrow(/CHECK/);

  expect(linksForItem(conn, { source: 'local', namespace: '', remoteId: 'b' }).map((l) => l.id)).toEqual(['l2', 'l1']);
  expect(linkForOwner(conn, { sessionId: 'c1' })?.id).toBe('l2');

  const external = (id: string, provider: string, path: string | null, slice: string): unknown =>
    db.prepare("INSERT INTO external_links (id, provider, scope_id, kind, remote_id, external_key, url, title_cache, record_path, slice_id, updated_at) VALUES (?, ?, 'o/r', 'issue', ?, 'o/r#1', 'u', 't', ?, ?, 1)").run(id, provider, id, path, slice);
  external('a', 'github', 'reports/external_a.md', 's1');
  expect(() => external('b', 'github', 'reports/external_a.md', 's1')).toThrow(/UNIQUE/); // one link per snapshot file
  expect(() => external('c', 'gitlab', null, 's1')).toThrow(/CHECK/);
  expect(() => external('d', 'github', null, 'nope')).toThrow(/FOREIGN KEY/);

  db.exec("DELETE FROM sessions WHERE id IN ('s-rem', 'c1'); DELETE FROM runs WHERE id = 'r1'; DELETE FROM slices WHERE id = 's2'");
  expect([count(db, 'chat_reminders'), count(db, 'work_links')]).toEqual([0, 0]);
  expect(db.prepare("SELECT DISTINCT coalesce(milestone_id, slice_id) AS owner FROM record_attachments ORDER BY owner").all()).toEqual([{ owner: 'm1' }, { owner: 's1' }]);
  db.exec("DELETE FROM slices WHERE id = 's1'; DELETE FROM releases WHERE id = 'rel1'; DELETE FROM milestones WHERE id = 'm1'");
  expect(count(db, 'record_attachments')).toBe(0);
  healthy(db);
});

test('project checks and a reviewed setup are written whole or not at all', () => {
  const db = latest();
  const conn = plainConnection(db);
  // legacy .relay/ files start paused
  expect(readOnboarding(conn)).toEqual({ recorded: false, mode: 'paused', state: { legacyChoice: null, startOnboarding: false, dismissedAt: null, completedAt: null } });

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

  conn.transaction(() => writeProjectChecks(conn, []));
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
});

test('a handover has one transfer at a time, one target and one brief, and a failed switchover changes nothing', () => {
  const db = primaryLeadDb('d');
  const history = db.prepare(`INSERT INTO sessions (id, agent_name, runner_kind, state, created_at, updated_at, ended_at)
  VALUES (?, 'Lead history', 'claude', 'closed', 1, 1, 1)`);
  for (const id of ['a', 'b', 'c']) history.run(id);
  db.exec(`INSERT INTO items (id, session_id, item_key, ordinal, kind, created_at, updated_at) VALUES
  (1, 'b', 'lead_handover', 1, 'lead_handover', 1, 1), (2, 'd', 'lead_handover', 1, 'lead_handover', 1, 1);
  INSERT INTO turns (id, session_id, ordinal, source, state, created_at) VALUES (1, 'a', 1, 'owner', 'done', 1)`);

  const preparing = (source: string, request: string): void => void db.prepare(
    "INSERT INTO lead_handover (origin_turn_id, source, request, phase, started_at) VALUES (?, ?, ?, 'preparing', 1)").run(source === 'a' ? 1 : null, source, request);
  preparing('a', 'r1');
  expect(() => preparing('c', 'r2')).toThrow(/UNIQUE/);
  const commit = (source: string, target: string, brief: number): void => void db.prepare(
    "UPDATE lead_handover SET phase = 'committed', finished_at = 2, target = ?, brief_id = ? WHERE source = ?").run(target, brief, source);
  expect(() => commit('a', 'a', 1)).toThrow(/CHECK/);
  commit('a', 'b', 1);
  preparing('c', 'r2');
  expect(() => commit('c', 'b', 2)).toThrow(/UNIQUE/);
  expect(() => commit('c', 'd', 1)).toThrow(/UNIQUE/);
  for (const bad of ["phase = 'committed', finished_at = 2", "finished_at = 2", "phase = 'failed'", "source_mode = 'cold'", "target = 'd'"]) {
    expect(() => db.exec(`UPDATE lead_handover SET ${bad} WHERE source = 'c'`), bad).toThrow(/CHECK/);
  }
  db.exec("UPDATE lead_handover SET source_mode = 'transcript' WHERE source = 'c'");
  for (const endpoint of ['a', 'b']) expect(() => db.exec(`DELETE FROM sessions WHERE id = '${endpoint}'`)).toThrow(/FOREIGN KEY/);
  db.exec('DELETE FROM turns WHERE id = 1');
  expect(db.prepare("SELECT origin_turn_id AS origin FROM lead_handover WHERE source = 'a'").get()).toEqual({ origin: null });

  db.exec(`INSERT INTO lead_background VALUES ('review', 'run', 1, '{}'); INSERT INTO lead_watch VALUES ('review', 'run', 'd')`);
  expect(() => db.exec("INSERT INTO lead_watch VALUES ('landing', 'run', 'd')")).toThrow(/FOREIGN KEY/);
  expect(() => db.exec(`INSERT INTO lead_background VALUES ('landing', 'big', 1, '"${'é'.repeat(1024)}"')`)).toThrow(/CHECK/);
  expect(() => db.exec("INSERT INTO lead_background VALUES ('build', 'x', 1, '{}')")).toThrow(/CHECK/);
  db.exec("DELETE FROM lead_background");
  expect(db.prepare('SELECT count(*) AS n FROM lead_watch').get()).toEqual({ n: 0 });

  expect(() => db.exec("UPDATE sessions SET fresh_after = -2 WHERE id = 'd'")).toThrow(/CHECK/);
  const mail = "INSERT INTO agent_mail (recipient_session_id, kind, body, created_at, event_key) VALUES ('d', 'report', 'x', 1, 'e1')";
  db.exec(mail);
  expect(() => db.exec(mail)).toThrow(/UNIQUE/);
  healthy(db);

  // a switchover that fails part way leaves the old primary and its addresses
  const live = primaryLeadDb('a');
  live.exec(`UPDATE sessions SET draft_text = 'unsent' WHERE id = 'a';
  INSERT INTO agent_mail (recipient_session_id, kind, body, created_at) VALUES ('a', 'report', 'x', 1);
  INSERT INTO lead_background VALUES ('review', 'run', 1, '{}'); INSERT INTO lead_watch VALUES ('review', 'run', 'a');
  INSERT INTO lead_handover (source, request, phase, started_at) VALUES ('a', 'r1', 'preparing', 1)`);
  const state = () => ['sessions', 'items', 'agent_mail', 'lead_watch', 'lead_handover'].map((table) => live.prepare(`SELECT * FROM ${table}`).all());
  const before = state();

  expect(() => plainConnection(live).transaction(() => {
    live.exec("UPDATE sessions SET agent_name = 'Lead history', is_primary_lead = 0, state = 'closed', ended_at = 2, archived_at = 2, draft_text = '' WHERE id = 'a'");
    seedPrimaryLead(live, 'b');
    live.exec(`INSERT INTO items (id, session_id, item_key, ordinal, kind, created_at, updated_at) VALUES (1, 'b', 'lead_handover', 1, 'lead_handover', 2, 2);
    UPDATE agent_mail SET recipient_session_id = 'b'; UPDATE lead_watch SET session_id = 'b';
    UPDATE lead_handover SET phase = 'committed', finished_at = 2, target = 'b', brief_id = 1`);
    seedPrimaryLead(live, 'c'); // a second primary
  })).toThrow(/primary Lead/);
  expect(state()).toEqual(before);
  healthy(live);
});

test('001–070 carry a populated project over: messages, decisions, holds, releases, cards and triggers', () => {
  const db = projectAt(1);
  seedProject(db);
  db.exec("UPDATE step_dispatches SET tier = 'deep' WHERE id = 'd1'");

  upgrade(db, 3);
  db.exec(`INSERT INTO items (id, session_id, turn_id, item_key, ordinal, kind, payload_json, hidden, created_at, updated_at) VALUES
  (2, 'w', 1, 'i2', 2, 'user_message', '{"text":"merge the queue"}', 0, 1, 1),
  (3, 'w', 1, 'i3', 3, 'agent_message_chunk', '{"text":"queue merged"}', 0, 1, 1),
  (4, 'w', 1, 'i4', 4, 'assistant_message', '{"text":"hidden queue"}', 1, 1, 1),
  (5, 'w', 1, 'i5', 5, 'tool', '{"text":"queue tool"}', 0, 1, 1),
  (6, 'w', 1, 'i6', 6, 'user_message', 'not json', 0, 1, 1)`);

  // 006 gives a legacy decision id a UUID, keeping its number, and an uncoded milestone the next M<n>
  upgrade(db, 5);
  db.exec(`INSERT INTO milestones (id, code, title, position, created_at, updated_at) VALUES ('m27', 'M27', 'Legacy', 2, 1, 1), ('m3', NULL, 'Later', 3, 1, 1);
  INSERT INTO decisions (id, milestone_id, n, sentence, reason, created_at) VALUES ('M27/d1', 'm27', 1, 'Keep it', 'v2', 1);`);
  const canonical = '00000000-0000-4000-8000-0000000000d2';
  db.exec(`INSERT INTO decisions (id, milestone_id, n, sentence, reason, created_at) VALUES ('${canonical}', 'm27', 2, 'Already new', 'v3', 1)`);

  // 007 makes every legacy hold one checked hold; a retry is no hold, and the gate folds into active
  upgrade(db, 6);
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

  // 014 heals legacy, non-semver and runless open releases through releases_open, scanning no table
  upgrade(db, 13);
  db.exec(`
    INSERT INTO milestones (id, title, position, created_at, updated_at) VALUES ('h1', 'One', 11, 1, 1), ('h2', 'Two', 12, 1, 1),
      ('h3', 'Three', 13, 1, 1), ('h4', 'Four', 14, 1, 1), ('h5', 'Five', 15, 1, 1), ('h6', 'Six', 16, 1, 1);
    INSERT INTO releases (id, milestone_id, idempotency_key, title, target, state, version, data_json, created_at, updated_at, released_at) VALUES
      ('ready', 'h1', 'k1', 'M33', 'v2', 'ready', 'v2.3.0', '{"runs":""}', 1, 1, NULL),
      ('side', 'h2', 'k2', 'Side', 'v2', 'running', 'side-requests.1', NULL, 1, 1, NULL),
      ('runless', 'h3', 'k3', 'Runless', 'tag', 'awaiting_gate', 'v1.2.3', NULL, 1, 1, NULL),
      ('ended-run', 'h6', 'k6', 'Ended', 'tag', 'held', 'v1.2.4', NULL, 1, 1, NULL),
      ('live', 'h4', 'k4', 'Live', 'tag', 'running', 'v1.3.0', NULL, 1, 1, NULL),
      ('shipped', 'h5', 'k5', 'Shipped', 'v2', 'released', 'side-requests.0', NULL, 1, 1, 7);
    INSERT INTO runs (id, objective, pipeline_json, state, release_id, created_at, updated_at, ended_at) VALUES
      ('run-side', 'Release', '[]', 'active', 'side', 1, 1, NULL),
      ('run-live', 'Release', '[]', 'active', 'live', 1, 1, NULL),
      ('run-ended', 'Release', '[]', 'stopped', 'ended-run', 1, 2, 2);
    INSERT INTO step_dispatches (id, run_id, step_name, step_type, state, created_at, updated_at) VALUES
      ('d-side', 'run-side', 'publish', 'command', 'running', 1, 1), ('d-live', 'run-live', 'publish', 'command', 'running', 1, 1);
  `);
  const plans = PROJECT_MIGRATIONS[13]!.sql.split(';').map((statement) => statement.replace(/--.*$/gm, '').trim()).filter((statement) => statement !== '')
    .flatMap((statement) => db.prepare(`EXPLAIN QUERY PLAN ${statement}`).all().map((row) => String(row['detail'])));
  expect(plans.filter((detail) => detail.startsWith('SCAN') && !/USING (COVERING )?INDEX/.test(detail))).toEqual([]);
  expect(plans.filter((detail) => / releases\b/.test(detail)).every((detail) => detail.includes('releases_open') || detail.includes('PRIMARY KEY'))).toBe(true);

  // 018 indexes open cards: a legacy payload that is not JSON, a settled card, and an open one with its payload in a blob
  upgrade(db, 17);
  db.exec(`INSERT INTO items (id, session_id, item_key, ordinal, kind, payload_json, created_at, updated_at) VALUES
    (22, 'w', 'q2', 22, 'question', 'not json', 2, 2), (23, 'w', 'q3', 23, 'question', '{"state":"settled"}', 3, 3), (24, 'w', 'q4', 24, 'question', NULL, 4, 4)`);
  // 020 links a trigger to the run it last started
  upgrade(db, 19);
  db.exec(`INSERT INTO workflow_triggers (id, workflow_slug, objective, event_kind, last_run_id, created_at, updated_at)
  VALUES ('t', 'feature', 'Fix it', 'release_shipped', 'r1', 1, 1), ('idle', 'feature', 'Wait', 'baseline_failed', NULL, 1, 1)`);

  expect(upgrade(db)).toBe(PROJECT_MIGRATIONS.length - 19);

  healthy(db);
  const columns = (table: string): unknown[] => db.prepare(`SELECT name FROM pragma_table_info('${table}')`).all().map((row) => row['name']);
  expect(columns('step_dispatches')).not.toContain('tier');
  expect(columns('project_settings')).toContain('lead_speed');
  expect(columns('project_settings')).not.toContain('work_source');
  // what an older program never measured arrives unknown, not invented
  for (const [sql, row] of [
    ["SELECT required_repair, verdict, last_heartbeat_at, head_commit, findings_json, summary, failure_kind, handoff_blob_hash FROM step_dispatches WHERE id = 'd1'",
      { required_repair: 0, verdict: null, last_heartbeat_at: null, head_commit: null, findings_json: null, summary: null, failure_kind: null, handoff_blob_hash: null }],
    ["SELECT stopped_by_owner, wake_failures, archived_at FROM sessions WHERE id = 'lead'", { stopped_by_owner: 0, wake_failures: 0, archived_at: null }],
    ["SELECT last_read_ordinal, last_notify_ordinal FROM sessions WHERE id = 'w'", { last_read_ordinal: 0, last_notify_ordinal: 0 }],
    ['SELECT active_ms, wait_ms, supersedes_turn_id FROM turns WHERE id = 1', { active_ms: 0, wait_ms: 0, supersedes_turn_id: null }],
    ['SELECT body, body_hash, only_if_idle FROM agent_mail', { body: 'Done', body_hash: null, only_if_idle: 0 }],
    ['SELECT exit_code, classification, counts_known, lease_wait_ms, cpu_ms, host_load_peak, cwd FROM check_runs',
      { exit_code: null, classification: null, counts_known: 0, lease_wait_ms: null, cpu_ms: null, host_load_peak: null, cwd: '.' }],
    ["SELECT queued_seq, landed_from, landed_to, landed_paths_json, release_id FROM slices WHERE id = 's1'", { queued_seq: null, landed_from: null, landed_to: null, landed_paths_json: null, release_id: 'rel1' }],
    ["SELECT conflict_resolutions, rebase_repairs, check_repairs, review_repairs, repair_lane FROM pipeline_runtime WHERE slice_id = 's1'",
      { conflict_resolutions: 0, rebase_repairs: 0, check_repairs: 0, review_repairs: 0, repair_lane: null }],
    ['SELECT fts_blobs_backfilled, auto_push, file_retention_days FROM project_settings', { fts_blobs_backfilled: 0, auto_push: 1, file_retention_days: 30 }],
  ] as const) expect(db.prepare(sql).get(), sql).toEqual(row);

  const decisions = db.prepare('SELECT id, milestone_id AS milestoneId, n FROM decisions ORDER BY milestone_id, n').all() as { id: string; milestoneId: string; n: number }[];
  expect(decisions.map(({ milestoneId, n }) => ({ milestoneId, n }))).toEqual([{ milestoneId: 'm1', n: 1 }, { milestoneId: 'm27', n: 1 }, { milestoneId: 'm27', n: 2 }]);
  expect(decisions.every(({ id }) => isId('milestone', id))).toBe(true); // a decision id has no kind of its own: any kind checks the canonical form
  expect(decisions.find(({ n, milestoneId }) => milestoneId === 'm27' && n === 2)?.id).toBe(canonical);
  expect(new Set(decisions.map(({ id }) => id)).size).toBe(3);
  expect(db.prepare('SELECT id, code FROM milestones WHERE position < 10 ORDER BY position').all()).toEqual([{ id: 'm1', code: 'M28' }, { id: 'm27', code: 'M27' }, { id: 'm3', code: 'M29' }]);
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

  expect(db.prepare(`SELECT id, state, version, json_extract(data_json, '$.notYet') AS notYet, json_extract(data_json, '$.notYetNote') AS note, released_at AS releasedAt FROM releases WHERE id <> 'rel1' ORDER BY id`).all()).toEqual([
    { id: 'ended-run', state: 'pending', version: null, notYet: null, note: null, releasedAt: null },
    { id: 'live', state: 'running', version: 'v1.3.0', notYet: null, note: null, releasedAt: null },
    { id: 'ready', state: 'pending', version: null, notYet: 1, note: 'Migrated from v2', releasedAt: null },
    { id: 'runless', state: 'pending', version: null, notYet: null, note: null, releasedAt: null },
    { id: 'shipped', state: 'released', version: 'side-requests.0', notYet: null, note: null, releasedAt: 7 },
    { id: 'side', state: 'pending', version: null, notYet: null, note: null, releasedAt: null },
  ]);
  expect(db.prepare("SELECT id, state, ended_at IS NOT NULL AS ended FROM runs WHERE id LIKE 'run-%' ORDER BY id").all()).toEqual([
    { id: 'run-ended', state: 'stopped', ended: 1 }, { id: 'run-live', state: 'active', ended: 0 }, { id: 'run-side', state: 'stopped', ended: 1 },
  ]);
  expect(db.prepare("SELECT id, outcome FROM step_dispatches WHERE id LIKE 'd-%' ORDER BY id").all()).toEqual([{ id: 'd-live', outcome: null }, { id: 'd-side', outcome: 'interrupted' }]);

  // only the run a trigger last started is linked, and no trigger arrives named or read
  expect(db.prepare('SELECT id, trigger_id FROM runs WHERE trigger_id IS NOT NULL').all()).toEqual([{ id: 'r1', trigger_id: 't' }]);
  expect(db.prepare('SELECT id, name, last_read_at FROM workflow_triggers ORDER BY id').all()).toEqual([
    { id: 'idle', name: '', last_read_at: null },
    { id: 't', name: '', last_read_at: null },
  ]);

  // search holds visible messages with text, and loses one that is hidden or deleted; a write that is not JSON never fails
  const indexed = (): number[] => (db.prepare("SELECT rowid FROM items_fts WHERE items_fts MATCH 'queue' ORDER BY rowid").all() as { rowid: number }[]).map((r) => r.rowid);
  expect(indexed()).toEqual([2, 3]); // visible messages with text; not the hidden one, the tool call or the unparseable payload
  db.exec("UPDATE items SET hidden = 1 WHERE id = 2; DELETE FROM items WHERE id = 3");
  expect(indexed()).toEqual([]);
  db.exec(`INSERT INTO items (id, session_id, item_key, ordinal, kind, payload_json, created_at, updated_at) VALUES
    (25, 'w', 'q5', 25, 'question', '{broken', 5, 5), (26, 'lead', 'q6', 1, 'question', '{"state":"open"}', 6, 6), (27, 'lead', 'q7', 2, 'question', '{"title":"no state yet"}', 7, 7);
    UPDATE items SET payload_json = '{"state":"answered"}' WHERE id = 26`);
  expect(db.prepare(`SELECT id FROM items WHERE ${OPEN_QUESTION} ORDER BY id`).all()).toEqual([22, 24, 25, 27].map((id) => ({ id })));
});

test('016–070 attribute saved costs truthfully, then reprice listed models from their tokens', () => {
  const db = projectAt(16);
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

  upgrade(db, 17);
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

  // 050: d1 takes its model for a turn without one; d12 also holds an unlisted turn; d13 has only an unlisted one. Session
  // 'lead' names the model of a turn that has neither. Each token kind is a different power of ten, so no rate can swap.
  upgrade(db, 49);
  db.exec(`UPDATE step_dispatches SET model_id = 'gpt-6.3-astra', cost_usd = 9, cost_source = 'reported', ended_at = 2 WHERE id = 'd1';
  UPDATE sessions SET model_id = 'claude-provider/Claude-Opus-5-5-20261101[1m]' WHERE id = 'lead';
  INSERT INTO step_dispatches (id, run_id, step_name, step_type, model_id, state, cost_usd, cost_source, created_at, updated_at, ended_at)
    VALUES ('d12', 'r1', 'audit', 'agent', 'sonnet', 'done', 7, 'reported', 1, 1, 2),
      ('d13', 'r1', 'think', 'agent', 'mystery', 'done', 3, 'reported', 1, 1, 2);
  UPDATE turns SET input_tokens = 1000000, output_tokens = 100000, cache_read_tokens = 10000000, cache_write_tokens = 2000000,
    thought_tokens = 50000 WHERE id = 1;
  INSERT INTO turns (id, session_id, dispatch_id, ordinal, source, state, model_id, input_tokens, cost_usd, cost_source, created_at) VALUES
    (12, 'w', 'd12', 12, 'agent', 'done', 'opus', 1000000, 100, 'reported', 1),
    (13, 'w', 'd12', 13, 'agent', 'done', 'mystery', 1000000, 5, 'reported', 1),
    (14, 'w', 'd13', 14, 'agent', 'done', NULL, 1000000, 3, 'reported', 1),
    (15, 'lead', NULL, 1, 'agent', 'done', NULL, 1000000, 100, 'reported', 1);`);
  const tokens = 'SELECT id, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, thought_tokens FROM turns ORDER BY id';
  const before = db.prepare(tokens).all();

  upgrade(db);

  const costs = (table: string, ids: string) => db.prepare(`SELECT id, round(cost_usd, 9) AS usd, cost_source AS source FROM ${table} WHERE id IN (${ids}) ORDER BY id`).all();
  expect(costs('turns', '1, 12, 13, 14, 15')).toEqual([
    { id: 1, usd: 36, source: 'estimated' }, // 8 input + 4 output + 4 cached read + 20 cache write
    { id: 12, usd: 4, source: 'estimated' },
    { id: 13, usd: 5, source: 'reported' },
    { id: 14, usd: 3, source: 'reported' },
    { id: 15, usd: 4, source: 'estimated' },
  ]);
  expect(costs('step_dispatches', "'d1', 'd12', 'd13'")).toEqual([
    { id: 'd1', usd: 36, source: 'estimated' },
    { id: 'd12', usd: 9, source: 'mixed' },
    { id: 'd13', usd: 3, source: 'reported' },
  ]);
  expect(db.prepare(tokens).all()).toEqual(before);
  healthy(db);
});

test('023 turns each saved release target into a deployment binding', () => {
  const db = projectAt(22);
  for (const [name, target, binding] of [
    ['no saved target, so detection still runs', null, undefined],
    ['empty', '', relay({ mode: 'none' })],
    ['bare none', 'none', relay({ mode: 'none' })],
    ['bare tag', 'tag', relay({ mode: 'tag' })],
    ['a legacy command string', 'npm run release', relay({ mode: 'command', command: 'npm run release' })],
    ['typed none', '{"kind":"none"}', relay({ mode: 'none' })],
    ['typed tag', '{"kind":"tag"}', relay({ mode: 'tag' })],
    ['typed command', '{"kind":"command","command":"make ship"}', relay({ mode: 'command', command: 'make ship' })],
    ["Relay's own local registry recipe", RELAY_RECIPE, {
      integrationKey: 'local-docker', connectionId: null,
      config: { registry: '10.99.0.1:5000', image: 'shepless/relay', dockerfile: 'deploy/Dockerfile', context: '.' },
    }],
    ['corrupt JSON, left for the legacy reading to report', '{"kind":"registry",', undefined],
    ['JSON that is not a whole recipe', '{"kind":"command"}', undefined],
  ] as const) {
    db.exec('SAVEPOINT saved_target');
    expect(deploymentAfter023(db, target), name).toEqual(binding);
    db.exec('ROLLBACK TO saved_target; RELEASE saved_target');
  }
});

test('024–070 carry attachments, releases, checks, architecture, onboarding, links and setup over', () => {
  const db = projectAt(24);
  seedProject(db);
  db.exec(`INSERT INTO record_attachments (id, milestone_id, path, note, created_at) VALUES (7, 'm1', 'designs/home.html', 'Mobile', 5);
  INSERT INTO record_attachments (id, slice_id, path, note, created_at) VALUES (9, 's1', 'qa/home.png', '', 6)`);
  upgrade(db, 26); // 027 rebuilds releases: their slice and run links stay, and both old switches become modes
  db.exec("UPDATE runs SET release_id = 'rel1'; UPDATE project_settings SET merge_pull_requests = 1, release_by_itself = 1");
  upgrade(db, 28); // 029 makes the check command the one root check, or none when it is blank
  const check = db.prepare('UPDATE project_settings SET check_command = ?');
  for (const blank of [null, '   ']) trial(db, 29, () => check.run(blank), () => expect(count(db, 'project_checks')).toBe(0));
  check.run('  npm run check  ');
  upgrade(db, 32); // 033 opts in only a project that already scanned its architecture
  trial(db, 33, () => undefined, () => expect(db.prepare('SELECT architecture_enabled AS enabled FROM project_settings').get()).toEqual({ enabled: 0 }));
  db.prepare(`INSERT INTO architecture_snapshots
  (id, commit_sha, window_days, file_count, health_pct, watch_pct, trouble_pct, trouble_count, watch_count, cycle_count, outdated_doc_count, snapshot_json, scanned_at)
  VALUES ('snap-1', 'abc1234', 30, 1, 100, 0, 0, 0, 0, 0, 0, '{}', 1)`).run();
  upgrade(db, 58);
  const source = () => db.prepare('SELECT work_source AS w, github_pr_alerts AS a, github_issue_filter_json AS f FROM project_settings').get();
  expect(source()).toEqual({ w: 'local', a: 1, f: '{}' });
  upgrade(db, 59);
  expect(source()).toEqual({ w: 'local', a: 1, f: '{}' });
  expect(db.prepare('SELECT machine_setup_json AS m, workspace_setup_command AS c, local_files_json AS l, legacy_setup AS s FROM project_settings').get())
    .toEqual({ m: null, c: null, l: '[]', s: 'pending' });
  db.exec("INSERT INTO worktrees (id, run_id, kind, path, branch, base_commit, state, created_at, setup_pending) VALUES ('w9', NULL, 'build', '/w', 'b', 'c', 'ready', 1, 1)");
  upgrade(db, 69); // 070 keeps every saved check, unnamed
  db.exec("INSERT INTO project_checks (position, cwd, command) VALUES (1, 'game', 'cargo test')");

  expect(upgrade(db)).toBe(1);

  healthy(db);
  const conn = plainConnection(db);
  expect(db.prepare('SELECT id, milestone_id, slice_id, path, note, created_at FROM record_attachments ORDER BY id').all()).toEqual([
    { id: 7, milestone_id: 'm1', slice_id: null, path: 'designs/home.html', note: 'Mobile', created_at: 5 },
    { id: 9, milestone_id: null, slice_id: 's1', path: 'qa/home.png', note: '', created_at: 6 },
  ]);
  expect(db.prepare("SELECT id, milestone_id FROM releases").all()).toEqual([{ id: 'rel1', milestone_id: 'm1' }]);
  expect(db.prepare("SELECT release_id FROM slices WHERE id = 's1'").get()).toEqual({ release_id: 'rel1' });
  expect(db.prepare("SELECT release_id FROM runs WHERE id = 'r1'").get()).toEqual({ release_id: 'rel1' });
  expect(db.prepare('SELECT delivery_mode, release_policy, pr_merge_mode, target_branch FROM project_settings').get())
    .toEqual({ delivery_mode: 'pull_request', release_policy: 'auto_on_milestone', pr_merge_mode: 'manual', target_branch: null });
  db.exec("INSERT INTO releases (id, milestone_id, idempotency_key, title, target, state, created_at, updated_at) VALUES ('train', NULL, 'train-1', 'Train', 'git-tag', 'pending', 2, 2)"); // a train needs no milestone
  expect(readProjectChecks(conn)).toEqual([{ cwd: '.', command: 'npm run check' }, { cwd: 'game', command: 'cargo test' }]);
  expect(() => db.exec("UPDATE project_checks SET name = '  ' WHERE position = 0")).toThrow(/CHECK/);
  db.exec("UPDATE project_checks SET name = 'check' WHERE position = 0");
  expect(readProjectChecks(conn)[0]).toEqual({ cwd: '.', command: 'npm run check', name: 'check' });
  expect(db.prepare("SELECT 1 FROM pragma_table_info('project_settings') WHERE name = 'check_command'").all()).toEqual([]);
  expect(db.prepare('SELECT architecture_enabled AS enabled FROM project_settings').get()).toEqual({ enabled: 1 });
  expect(db.prepare("SELECT 1 FROM pragma_table_info('worktrees') WHERE name = 'setup_pending'").all()).toEqual([]);
  expect(db.prepare("SELECT id, kind, path, branch, base_commit AS base, state, created_at AS at FROM worktrees WHERE id = 'w9'").all())
    .toEqual([{ id: 'w9', kind: 'build', path: '/w', branch: 'b', base: 'c', state: 'ready', at: 1 }]);

  // 036 leaves legacy .relay/ files in use wherever the project was used at all
  const unused = projectAt(35);
  for (const [name, used, mode] of [
    ['a brand-new project', '', 'paused'],
    ['a project whose engine has woken', "UPDATE project_settings SET target_branch = 'main'", 'keep'],
    ['a project with only a chat', "INSERT INTO sessions (id, agent_name, runner_kind, is_primary_lead, state, created_at, updated_at) VALUES ('lead', 'Lead', 'claude', 1, 'open', 1, 1)", 'keep'],
    ['a project with only a slice', `INSERT INTO milestones (id, title, position, created_at, updated_at) VALUES ('m1', 'M', 1, 1, 1);
  INSERT INTO slices (id, milestone_id, title, position, created_at, updated_at) VALUES ('s1', 'm1', 'S', 1, 1, 1)`, 'keep'],
  ] as const) {
    trial(unused, 36, () => unused.exec(used), () => expect(unused.prepare('SELECT legacy_relay_mode AS mode FROM project_settings').get(), name).toEqual({ mode }));
  }
});

test("038–070 count the open primary Lead's unexplained context drops and keep its history", () => {
  const db = projectAt(38);
  seedProject(db);
  // Before handover, an ended chat could still carry the reserved Lead name.
  db.exec(`INSERT INTO sessions (id, agent_name, runner_kind, is_primary_lead, state, created_at, updated_at, ended_at)
  VALUES ('old', 'Lead', 'claude', 0, 'idle', 1, 1, 5)`);
  // Counted: 1→2 and 8→10 (across a failed turn and one with no measure).
  turn(db, 'lead', 1, 150_000);
  turn(db, 'lead', 2, 40_000);
  // Too small to have been compacted, then a drop that is not sharp enough.
  turn(db, 'lead', 3, 90_000);
  turn(db, 'lead', 4, 30_000);
  turn(db, 'lead', 5, 160_000);
  turn(db, 'lead', 6, 120_000);
  // A switch marked after its turn ended explains the drop it was alive across.
  turn(db, 'lead', 7, 40_000);
  modelSwitch(db, 'lead', 1, 62, 75);
  turn(db, 'lead', 8, 180_000);
  turn(db, 'lead', 9, 1_000, 200_000, 'failed');
  turn(db, 'lead', 11, null);
  turn(db, 'lead', 12, 50_000);
  // Below a quarter of a large window.
  turn(db, 'lead', 13, 200_000, 1_000_000);
  turn(db, 'lead', 14, 160_000, 1_000_000);
  turn(db, 'lead', 15, 50_000, 1_000_000);
  turn(db, 'old', 1, 150_000);
  turn(db, 'old', 2, 40_000);

  expect(upgrade(db)).toBe(PROJECT_MIGRATIONS.length - 38);
  healthy(db);
  // 1→2, 8→12 and 14→15 (160000 is under a quarter of 1000000, so it does not count).
  expect(db.prepare("SELECT id, auto_compactions AS n FROM sessions WHERE id IN ('lead', 'old', 'w') ORDER BY id").all())
    .toEqual([{ id: 'lead', n: 2 }, { id: 'old', n: 0 }, { id: 'w', n: 0 }]);
  expect(db.prepare("SELECT draft_revision, fresh_after, snooze_compactions, snooze_turns FROM sessions WHERE id = 'lead'").get())
    .toEqual({ draft_revision: 0, fresh_after: 0, snooze_compactions: 0, snooze_turns: 0 });
  expect(db.prepare('SELECT body, event_key, wake_turn_id FROM agent_mail').all()).toEqual([{ body: 'Done', event_key: null, wake_turn_id: null }]);
});

test('041–070 carry the Inbox, finish times and own-branch marks over, then keep them through later writes', () => {
  const db = projectAt(41);
  db.exec(`INSERT INTO slices (id, title, position, state, created_at, updated_at) VALUES ('told', 'A', 1, 'released', 1, 90), ('untold', 'B', 1, 'completed', 1, 80), ('open', 'C', 1, 'active', 1, 70);
  INSERT INTO pipeline_events (slice_id, kind, from_state, to_state, at) VALUES ('told', 'complete', 'active', 'completed', 40), ('told', 'released', 'completed', 'released', 90);
  INSERT INTO workflow_triggers (id, workflow_slug, cron_expr, objective, created_at, updated_at, name) VALUES ('t', 'audit', '0 0 * * *', 'o', 1, 1, 'T');
  INSERT INTO runs (id, objective, pipeline_json, state, workflow_kind, created_at, updated_at, ended_at, trigger_id) VALUES ('r', 'o', '{}', 'completed', 'thinking', 1, 1, 30, 't')`);
  upgrade(db, 42);
  const slice = (id: string, milestone: string, landed: string | null) => db.prepare(`INSERT INTO slices (id, milestone_id, title, position, state, landed_branch, created_at, updated_at)
  VALUES (?, ?, 'S', 1, 'completed', ?, 1, 1)`).run(id, milestone, landed);
  db.exec(`INSERT INTO milestones (id, title, position, branch_name, created_at, updated_at) VALUES ('m', 'M', 1, 'milestone/m', 1, 1), ('n', 'N', 2, NULL, 1, 1)`);
  slice('landed', 'm', 'main');
  slice('none', 'm', null);
  slice('own', 'm', 'milestone/m');
  upgrade(db, 45); // 046 brings back only the blockers that were marked done
  seedPrimaryLead(db, 'c');
  const done = db.prepare('INSERT INTO inbox_state (kind, entity_id, occurrence, read_at, snoozed_until, archived_at) VALUES (?, ?, ?, 2, 3, 4)');
  const blockers = [['question', '1', 'a'], ['approval', '2', 'a'], ['slice', 's', 'a'], ['release', 'r', 'held:1'], ['playbook', 'parked', 'Waiting for approval:1']] as const;
  const others = [['playbook', 'failed', 'Failed:1'], ['chat', 'c', '1'], ['completion', 's', '1'], ['checks', 'k', '1']] as const;
  for (const row of [...blockers, ...others]) done.run(...row);

  upgrade(db);

  healthy(db);
  const rows = db.prepare('SELECT kind, entity_id AS id, read_at AS read, snoozed_until AS snoozed, archived_at AS done FROM inbox_state').all();
  const kept = (list: readonly (readonly [string, string, string])[], at: number | null) => list.map(([kind, id]) => ({ kind, id, read: 2, snoozed: 3, done: at }));
  expect(rows).toHaveLength(blockers.length + others.length);
  expect(rows).toEqual(expect.arrayContaining([...kept(blockers, null), ...kept(others, 4)]));
  const insert = db.prepare('INSERT INTO inbox_state (kind, entity_id, occurrence) VALUES (?, ?, ?)');
  insert.run('github_pr', '12', 'a'); // open to any item kind
  expect(() => insert.run('', '12', 'a')).toThrow(/CHECK/);
  expect(() => insert.run('github_pr', '12', 'b')).toThrow(/UNIQUE/);
  expect(db.prepare('SELECT last_urgent_ordinal AS urgent, last_reply_preview AS preview FROM sessions WHERE is_primary_lead = 1').all()).toEqual([{ urgent: 0, preview: null }]);

  const marked = () => db.prepare('SELECT id FROM slices WHERE on_own_branch = 1 ORDER BY id').all().map((row) => row.id);
  expect(marked()).toEqual(['own']);
  slice('added', 'm', 'milestone/m');
  db.exec("UPDATE slices SET landed_branch = 'milestone/m' WHERE id = 'none'; UPDATE slices SET milestone_id = 'n' WHERE id = 'own'");
  expect(marked()).toEqual(['added', 'none']);
  db.exec("UPDATE slices SET landed_branch = 'main' WHERE id = 'none'; UPDATE milestones SET branch_name = 'milestone/m' WHERE id = 'n'");
  expect(marked()).toEqual(['added', 'own']);
  db.exec("UPDATE milestones SET branch_name = NULL WHERE id = 'm'");
  expect(marked()).toEqual(['own']);

  // when each slice was finished, and when a trigger's newest run ended: taken from history, then kept by later writes
  const finished = () => db.prepare("SELECT id, completed_at AS at FROM slices WHERE id IN ('imported', 'open', 'told', 'untold') ORDER BY id").all();
  const result = () => db.prepare('SELECT last_result_at AS at FROM workflow_triggers').get();
  expect([finished(), result()]).toEqual([[{ id: 'open', at: null }, { id: 'told', at: 40 }, { id: 'untold', at: 80 }], { at: 30 }]);
  db.exec(`UPDATE slices SET state = 'completed', updated_at = 95 WHERE id = 'open'; UPDATE slices SET state = 'released', updated_at = 99;
  INSERT INTO slices (id, title, position, state, created_at, updated_at) VALUES ('imported', 'D', 1, 'completed', 1, 60);
  UPDATE runs SET ended_at = 50 WHERE id = 'r'`);
  expect([finished(), result()]).toEqual([[{ id: 'imported', at: 60 }, { id: 'open', at: 95 }, { id: 'told', at: 40 }, { id: 'untold', at: 80 }], { at: 50 }]);
});

test('050–070 carry pairing workspaces and runs in flight over, leaving finished runs byte for byte', () => {
  const db = projectAt(50);
  const conn = plainConnection(db);
  seedProject(db);
  upgrade(db, 51);
  db.exec("INSERT INTO sessions (id, agent_name, runner_kind, state, created_at, updated_at) VALUES ('c0', 'Pair', 'claude', 'open', 1, 1), ('c1', 'Pair', 'claude', 'open', 1, 1), ('c2', 'Pair', 'claude', 'open', 1, 1)");
  // A workspace whose slice already left `planned` before the upgrade is stamped handed off by it.
  registerWorktreeSession(conn, { sessionId: 'c0', sliceId: 's1' }, 4);

  // 054 renames the two-reviewer setting in open runs only
  upgrade(db, 53);
  const snapshot = JSON.stringify({ steps: [{ step_name: 'review', parallelReviewers: 2 }] });
  const insert = db.prepare("INSERT INTO runs (id, objective, pipeline_json, state, created_at, updated_at, ended_at) VALUES (?, 'o', ?, 'running', 1, 1, ?)");
  insert.run('open-run', snapshot, null);
  insert.run('done-run', snapshot, 2);
  upgrade(db, 56);
  const json = (id: string): string => (db.prepare('SELECT pipeline_json AS j FROM runs WHERE id = ?').get(id) as { j: string }).j;
  expect(JSON.parse(json('open-run')).steps[0]).toEqual({ step_name: 'review', parallelModels: 2 });
  expect(json('done-run')).toBe(snapshot);

  // 057 takes slices in flight off the legacy Test step and merge repair
  const run = db.prepare("INSERT INTO runs (id, slice_id, objective, pipeline_json, state, created_at, updated_at, ended_at) VALUES (?, ?, 'o', ?, 'running', 1, 1, ?)");
  const slice = db.prepare("INSERT INTO slices (id, milestone_id, title, position, state, current_step, created_at, updated_at) VALUES (?, 'm1', 't', 9, ?, ?, 1, 1)");
  const runtime = db.prepare('INSERT INTO pipeline_runtime (slice_id, run_id, check_repairs, updated_at) VALUES (?, ?, 2, 1)');
  for (const [id, state, current, ended] of [['a', 'active', 'test', null], ['stopped', 'active', 'test', 5], ['rebase', 'active', 'rebase_repair', null], ['done', 'completed', 'test', 5], ['rel', 'released', 'test', 5]] as const) {
    slice.run(id, state, current);
    run.run(`r-${id}`, id, legacy, ended);
    runtime.run(id, `r-${id}`);
  }
  db.prepare("UPDATE slices SET hold_code = 'stopped', hold_message = 'Stopped by the owner', hold_since = 1 WHERE id = 'stopped'").run();
  const history = (): string => JSON.stringify([
    db.prepare("SELECT * FROM slices WHERE id IN ('done', 'rel')").all(), db.prepare("SELECT * FROM runs WHERE id IN ('r-done', 'r-rel')").all(), db.prepare('SELECT * FROM step_dispatches').all(),
  ]);
  const finished = history();
  const hold = JSON.stringify(db.prepare("SELECT hold_code, hold_message FROM slices WHERE id = 'stopped'").get());

  expect(upgrade(db, 57)).toBe(1);

  const current = (id: string): string => (db.prepare('SELECT current_step AS c FROM slices WHERE id = ?').get(id) as { c: string }).c;
  expect([current('a'), current('stopped'), current('rebase')]).toEqual(['review', 'review', 'post_rebase_repair']);
  expect(JSON.stringify(db.prepare("SELECT hold_code, hold_message FROM slices WHERE id = 'stopped'").get())).toBe(hold);
  for (const id of ['r-a', 'r-stopped']) {
    const steps = JSON.parse((db.prepare('SELECT pipeline_json AS j FROM runs WHERE id = ?').get(id) as { j: string }).j).steps;
    expect(steps.map((each: { step_name: string }) => each.step_name)).toEqual(['build', 'review', 'merge']);
    expect(steps[2]).toMatchObject({ checkBeforeMerge: true, timeout_ms: 1800000 });
  }
  expect(db.prepare("SELECT check_repairs AS n FROM pipeline_runtime WHERE slice_id = 'a'").get()).toEqual({ n: 2 });
  expect(history()).toBe(finished);
  const plan = db.prepare("EXPLAIN QUERY PLAN SELECT slice_id FROM pipeline_runtime AS p JOIN slices AS s ON s.id = p.slice_id WHERE s.state IN ('queued', 'active')").all().map((row) => JSON.stringify(row)).join('\n');
  expect(plan).not.toMatch(/SCAN s\b/);

  upgrade(db);

  expect([count(db, 'local_items'), count(db, 'work_links')]).toEqual([0, 0]);
  expect(db.prepare("SELECT handed_off_at FROM worktree_sessions WHERE session_id = 'c0'").get()).toEqual({ handed_off_at: 1 });
  db.exec("DELETE FROM sessions WHERE id = 'c0'");

  registerWorktreeSession(conn, { sessionId: 'c1', milestoneId: 'm1', sliceId: 's2' }, 5);
  expect(() => registerWorktreeSession(conn, { sessionId: 'c2', sliceId: 's2' }, 6)).toThrow(/UNIQUE/);
  expect(() => registerWorktreeSession(conn, { sessionId: 'missing' }, 6)).toThrow(/FOREIGN KEY/);

  expect(isWorktreeSessionDiscarded(conn, 'c1')).toBe(false);
  discardWorktreeSession(conn, 'c1', 9);
  expect(isWorktreeSessionDiscarded(conn, 'c1')).toBe(true);

  // Its slice leaving `planned` stamps the hand-off once; putting it back keeps the stamp.
  expect(db.prepare("SELECT handed_off_at FROM worktree_sessions WHERE session_id = 'c1'").get()).toEqual({ handed_off_at: null });
  db.exec("UPDATE slices SET state = 'queued', updated_at = 7 WHERE id = 's2'; UPDATE slices SET state = 'planned', updated_at = 8 WHERE id = 's2'; UPDATE slices SET state = 'queued', updated_at = 9 WHERE id = 's2'");
  expect(db.prepare("SELECT handed_off_at FROM worktree_sessions WHERE session_id = 'c1'").get()).toEqual({ handed_off_at: 7 });

  db.exec("UPDATE slices SET state = 'planned' WHERE id = 's2'; DELETE FROM slice_dependencies; DELETE FROM slices WHERE id = 's2'");
  expect(db.prepare('SELECT slice_id, discarded_at FROM worktree_sessions').all()).toEqual([{ slice_id: null, discarded_at: 9 }]);
  expect(db.prepare('SELECT handed_off_at FROM worktree_sessions').get()).toEqual({ handed_off_at: 7 });
  db.exec("DELETE FROM sessions WHERE id = 'c1'");
  expect(db.prepare('SELECT count(*) AS n FROM worktree_sessions').get()).toEqual({ n: 0 });
  healthy(db);
});

test('061–063 keep one event per occurrence, independent receipts and only the open delivery waves', () => {
  const db = projectAt(60);
  const conn = plainConnection(db);
  const through061 = PROJECT_MIGRATIONS.slice(0, 61);
  expect(migrate(conn, through061)).toBe(1);

  const event = db.prepare(`INSERT INTO domain_events
  (event_id, kind, schema_version, subject, occurrence, occurred_at, payload_json, blob_hash)
  VALUES (?, 'release.shipped', 1, 'release-1', ?, 10, ?, ?)`);
  const receipt = db.prepare(`INSERT INTO event_deliveries (event_id, listener, destination, config_revision, due_at)
  VALUES (?, 'trigger', ?, 1, 10)`);
  const payload = JSON.stringify({ x: 'é'.repeat(1020) }); // exactly 2048 UTF-8 bytes
  const hash = 'a'.repeat(64);
  expect(() => conn.transaction(() => {
    event.run('e', 'run-1', payload, hash);
    receipt.run('e', 'a');
    receipt.run('e', 'a');
  })).toThrow(/UNIQUE/);
  conn.transaction(() => {
    event.run('e', 'run-1', payload, hash);
    receipt.run('e', 'a');
    receipt.run('e', 'b');
  });
  expect(migrate(conn, through061)).toBe(0);
  expect(() => event.run('e', 'run-2', '{}', null)).toThrow(/UNIQUE/);
  expect(() => event.run('other', 'run-1', '{}', null)).toThrow(/UNIQUE/);
  for (const bad of ['[]', '{', payload + ' ']) expect(() => event.run('other', 'run-2', bad, null)).toThrow(/CHECK/);
  expect(() => event.run('other', 'run-2', '{}', 'z'.repeat(64))).toThrow(/CHECK/);
  expect(() => receipt.run('missing', 'a')).toThrow(/FOREIGN KEY/);

  const set = db.prepare("UPDATE event_deliveries SET state = ?, attempts = ?, due_at = ?, terminal_at = ? WHERE destination = 'a'");
  for (const invalid of [
    ['unknown', 1, null, 20], ['pending', 0, null, null], ['claimed', 0, 20, null],
    ['claimed', 1, 20, 20], ['delivered', 1, null, null], ['dead', 1, 20, 20],
  ] as const) expect(() => set.run(...invalid)).toThrow(/CHECK/);
  expect(() => db.prepare('UPDATE event_deliveries SET reason = ?').run('x'.repeat(513))).toThrow(/CHECK/);
  set.run('claimed', 1, 20, null);
  for (const state of ['delivered', 'skipped', 'dead']) set.run(state, 1, null, 20);
  expect(db.prepare('SELECT state FROM event_deliveries ORDER BY destination').all()).toEqual([{ state: 'dead' }, { state: 'pending' }]);

  const active = "state IN ('pending', 'claimed')";
  for (const [index, sql] of [
    ['event_deliveries_listener_due', `SELECT event_id, destination FROM event_deliveries WHERE listener = 'trigger' AND ${active} AND due_at <= 20 ORDER BY due_at, event_id, destination LIMIT 10`],
    ['event_deliveries_due', `SELECT min(due_at) FROM event_deliveries WHERE ${active}`],
    ['event_deliveries_terminal', 'SELECT event_id FROM event_deliveries WHERE terminal_at < 30 ORDER BY terminal_at, event_id LIMIT 100'],
    ['domain_events_age', 'SELECT event_id FROM domain_events WHERE occurred_at < 30 ORDER BY occurred_at, sequence LIMIT 100'],
    ['domain_events_blob_hash', 'SELECT 1 FROM domain_events WHERE blob_hash = ?'],
  ] as const) {
    const plan = db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all().map(row => row.detail).join('\n');
    expect(plan, sql).toMatch(new RegExp(`SEARCH \\w+ USING (COVERING )?INDEX ${index}\\b`));
    expect(plan, sql).not.toMatch(/SCAN|TEMP B-TREE|AUTOMATIC/);
  }
  healthy(db);
  db.exec("DELETE FROM domain_events WHERE event_id = 'e'");
  expect(db.prepare('SELECT 1 FROM event_deliveries').get()).toBeUndefined();

  upgrade(db, 62);
  seedProject(db);
  db.exec(`
  UPDATE runs SET state = 'awaiting_gate';
  UPDATE releases SET state = 'awaiting_gate';
  INSERT INTO baselines (commit_id, check_run_id, outcome, created_at) VALUES
    ('latest', NULL, 'failed', 2), ('first', NULL, 'failed', 1), ('second', NULL, 'failed', 1);
  INSERT INTO slices (id, title, position, state, queued_by_session_id, created_at, updated_at) VALUES
    ('past', 'Past', 3, 'completed', NULL, 1, 1),
    ('owner', 'Owner', 4, 'completed', NULL, 1, 1),
    ('lead', 'Lead', 5, 'active', 'lead', 1, 1),
    ('sibling', 'Sibling', 6, 'completed', 'lead', 1, 1),
    ('quota', 'Quota', 7, 'active', NULL, 1, 1),
    ('blocked', 'Blocked', 8, 'queued', NULL, 1, 1),
    ('indirect', 'Indirect', 9, 'queued', NULL, 1, 1),
    ('old', 'Old', 10, 'planned', NULL, 1, 1),
    ('bridge', 'Bridge', 11, 'queued', 'lead', 1, 1),
    ('a', 'A', 12, 'completed', 'w', 1, 1),
    ('b', 'B', 13, 'active', 'w', 1, 1),
    ('c', 'C', 14, 'queued', 'w', 1, 1);
  INSERT INTO slice_dependencies (slice_id, depends_on_id) VALUES ('c','b');
  INSERT INTO slice_dependencies (slice_id, depends_on_id) VALUES ('blocked','s2'), ('indirect','blocked');
  UPDATE slices SET hold_code = 'quota', hold_message = 'Limit', hold_since = 1 WHERE id = 'quota';
  INSERT INTO pipeline_events (slice_id, kind, to_state, at, data_json) VALUES
    -- C stops moving at B's gate and rejoins B on resume without a queue event.
    ('a','queued','queued',1,NULL), ('b','queued','queued',1,NULL), ('c','queued','queued',1,NULL),
    ('a','complete','completed',1,NULL), ('b','gate','active',1,NULL), ('b','step','active',1,NULL),
    ('old','queued','queued',1,NULL), ('old','hold','active',1,NULL),
    ('past','queued','queued',1,NULL), ('s1','queued','queued',1,NULL),
    ('blocked','queued','queued',1,NULL), ('indirect','queued','queued',1,NULL),
    ('past','complete','completed',1,NULL), ('s1','gate','active',1,'{"step":"review"}'),
    -- The first bridge interval keeps the wave open until lead joins.
    ('bridge','queued','queued',1,'{"batch":8}'), ('sibling','queued','queued',1,'{"batch":8}'),
    ('sibling','complete','completed',1,NULL), ('lead','queued','queued',1,'{"batch":8}'),
    ('bridge','unqueued','planned',1,NULL),
    ('s1','step','active',1,NULL), ('owner','queued','queued',1,NULL),
    ('owner','complete','completed',1,NULL), ('old','put_back','planned',1,NULL),
    ('s1','hold','active',1,NULL), ('lead','hold','active',1,NULL),
    ('s1','carry_on','active',1,NULL), ('lead','carry_on','active',1,NULL),
    ('bridge','queued','queued',1,'{"batch":8}'),
    ('quota','queued','queued',1,NULL), ('quota','hold','active',1,NULL), ('s1','gate','active',1,NULL);
  UPDATE slices SET hold_code = 'waiting_owner', hold_message = 'Review', hold_since = 1 WHERE id = 's1';
`);

  const through063 = PROJECT_MIGRATIONS.slice(0, 63);
  expect(migrate(conn, through063)).toBe(1);
  expect(migrate(conn, through063)).toBe(0);
  // Both origins have the same indistinguishable hold/carry_on history. Neither loses its finished sibling.
  expect(db.prepare(`SELECT group_concat(id, ',' ORDER BY id) AS members FROM slices
  WHERE batch_id IS NOT NULL GROUP BY batch_id ORDER BY members`).all()).toEqual([
    { members: 'b,c' }, { members: 'bridge,lead,sibling' }, { members: 'owner,quota,s1' },
  ]);
  expect(db.prepare('SELECT 1 FROM domain_events').get()).toBeUndefined();

  for (const [table, id, leave, enter] of [
    ['slices', 'quota', 'hold_code = NULL, hold_message = NULL, hold_since = NULL', "hold_code = 'quota', hold_message = 'Limit', hold_since = 1"],
    ['runs', 'r1', "state = 'active'", "state = 'awaiting_gate'"],
    ['releases', 'rel1', "state = 'running'", "state = 'awaiting_gate'"],
  ] as const) {
    const read = db.prepare(`SELECT wait_generation FROM ${table} WHERE id = ?`);
    db.prepare(`UPDATE ${table} SET updated_at = 9, ${enter} WHERE id = ?`).run(id);
    expect(read.get(id)).toEqual({ wait_generation: 1 });
    db.prepare(`UPDATE ${table} SET ${leave} WHERE id = ?`).run(id);
    db.prepare(`UPDATE ${table} SET ${enter} WHERE id = ?`).run(id);
    expect(read.get(id)).toEqual({ wait_generation: 2 });
    expect(() => db.exec(`UPDATE ${table} SET wait_generation = -1`)).toThrow(/CHECK/);
  }

  expect(db.prepare('SELECT commit_id FROM baselines ORDER BY accepted_order').all().map(row => row.commit_id))
    .toEqual(['first', 'second', 'abc', 'latest']);
  const accept = db.prepare(`INSERT INTO baselines (commit_id, outcome, created_at) VALUES (?, ?, 1)
  ON CONFLICT(commit_id) DO UPDATE SET outcome = excluded.outcome, created_at = excluded.created_at`);
  accept.run('a', 'failed');
  accept.run('b', 'failed');
  accept.run('a', 'passed');
  const newest = 'SELECT commit_id, accepted_order FROM baselines WHERE accepted_order > 0 ORDER BY accepted_order DESC LIMIT 1';
  expect(db.prepare(newest).get()).toEqual({ commit_id: 'a', accepted_order: 7 });
  expect(() => db.exec('UPDATE baselines SET accepted_order = -1')).toThrow(/CHECK/);
  expect(() => db.exec("UPDATE slices SET batch_id = ''")).toThrow(/CHECK/);
  const land = db.prepare("UPDATE milestones SET landing_status = ?, landing_message = 'Result', landing_finished_at = ?");
  for (const status of ['succeeded', 'failed', 'interrupted']) land.run(status, 0);
  expect(() => land.run('unknown', 0)).toThrow(/CHECK/);
  expect(() => land.run('failed', -1)).toThrow(/CHECK/);
  expect(() => land.run('failed', null)).toThrow(/CHECK/);

  for (const [index, sql] of [
    ['baselines_accepted_order', newest],
    ['slices_batch', "SELECT id FROM slices WHERE batch_id = 'batch'"],
    ['slices_batch_origin', 'SELECT batch_id FROM slices WHERE queued_by_session_id IS NULL AND batch_id IS NOT NULL'],
  ] as const) {
    const plan = db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all().map(row => row.detail).join('\n');
    expect(plan).toMatch(new RegExp(`SEARCH \\w+ USING (COVERING )?INDEX ${index}\\b`));
    expect(plan).not.toMatch(/SCAN|TEMP B-TREE|AUTOMATIC/);
  }
  healthy(db);
});

describe('062 primary Lead', () => {
  let template: DatabaseSync;
  beforeAll(() => {
    template = openDatabase(historyFile(61));
    seedProject(template);
    template.exec(`
      UPDATE sessions SET draft_text = 'first', draft_revision = 3 WHERE id = 'lead';
      INSERT INTO sessions (id,agent_name,runner_kind,state,draft_text,stopped_by_owner,created_at,updated_at) VALUES
        ('extra','Lead','claude','needs_user','second',0,2,2), ('alias',' lEaD ','codex','idle','third',0,3,3),
        ('archived','Lead','claude','idle','fourth',1,5,5),
        ('ended','Lead','claude','closed','old',0,6,6),
        ('pair','Lead','claude','idle','private',0,4,4);
      UPDATE sessions SET archived_at = 7, wake_failures = 2 WHERE id = 'archived';
      UPDATE sessions SET archived_at = 7, ended_at = 7 WHERE id = 'ended';
      INSERT INTO worktree_sessions (session_id,created_at) VALUES ('pair',4);
      UPDATE slices SET queued_by_session_id = 'extra' WHERE id = 's1';
      UPDATE runs SET lead_session_id = 'extra';
      UPDATE agent_mail SET recipient_session_id = 'extra';
      INSERT INTO agent_mail (recipient_session_id, kind, body, created_at) VALUES ('ended','report','stale',1),('archived','report','hidden',1);
      -- An archived chat's one-shot reminder fired, disabled itself and left one claimed unread delivery.
      INSERT INTO chat_reminders (id,session_id,note,enabled,fire_count,created_at,updated_at) VALUES ('fired','archived','Ping',0,1,1,1);
      INSERT INTO lead_background VALUES ('review','shared',1,'{}');
      INSERT INTO lead_watch VALUES ('review','shared','extra'),('review','shared','ended');
      INSERT INTO lead_background VALUES ('review','r',1,'{}'),('landing','m',1,'{}');
      INSERT INTO lead_watch VALUES ('review','r','lead'),('review','r','extra'),('landing','m','alias');
      INSERT INTO chat_reminders (id,session_id,note,due_at,created_at,updated_at) VALUES ('rem','extra','Check',10,1,1);
      INSERT INTO turns (id,session_id,ordinal,source,state,created_at) VALUES
        (2,'lead',1,'owner','done',1),(3,'extra',1,'owner','done',1),
        (4,'extra',2,'answer','queued',2),(5,'alias',1,'owner','queued',3),
        (6,'archived',1,'owner','queued',4),(7,'ended',1,'owner','queued',5);
      INSERT INTO agent_mail (recipient_session_id, kind, body, created_at, wake_turn_id) VALUES ('archived','reminder','Ping',1,6);
      INSERT INTO items (id,session_id,turn_id,item_key,ordinal,kind,payload_json,created_at,updated_at) VALUES
        (2,'lead',2,'first',1,'user_message','{}',1,1),
        (3,'extra',3,'question:pick',1,'question','{"title":"Which?","state":"answered","answeredBy":4}',1,1),
        (4,'extra',4,'answer',2,'user_message','{"answers":{"Which?":"A"}}',2,2),
        (5,'alias',5,'answer',1,'user_message','{"text":"next"}',3,3),
        (6,'archived',NULL,'question:approve',3,'question',NULL,1,1),
        (7,'extra',3,'question:why',4,'question','{"title":"Why?","state":"open"}',1,1),
        (8,'extra',3,'past',5,'assistant_message','{}',1,1),
        (9,'lead',NULL,'architecture:r',2,'notice','{}',1,1),
        (10,'extra',NULL,'architecture:r',6,'notice','{}',1,2),
        (11,'extra',NULL,'architecture:shared',7,'notice','{}',1,2),
        (12,'ended',NULL,'architecture:shared',1,'notice','{}',1,3),
        (13,'lead',2,'question:approve',3,'question','{"state":"answered"}',1,1),
        (14,'ended',NULL,'question:old',2,'question','{"state":"open"}',1,1),
        (15,'archived',6,'owner',1,'user_message','{"text":"paused"}',4,4),
        (16,'archived',NULL,'question:hidden',2,'question','{"state":"open"}',1,1);
    `);
  });
  afterAll(() => template.close());

  function project() {
    const dir = mkdtempSync(join(tmpdir(), 'primary-'));
    const path = join(dir, 'project.db');
    template.prepare('VACUUM INTO ?').run(path);
    const conn = openConnection(path);
    onTestFinished(() => {
      conn.db.close();
      rmSync(dir, { recursive: true, force: true });
    });
    return { conn, db: conn.db, payloads: new ItemPayloads(conn, new BlobStore(join(dir, 'blobs')), () => 10) };
  }

  const through062 = PROJECT_MIGRATIONS.slice(0, 62);

  test('migration-062-upgrade-safe transfers live work and keeps one answerable occurrence with its blob and queued answer', () => {
    const { conn, db, payloads } = project();
    const approval = { title: 'Remove?', state: 'open', questionKind: 'approval', binding: { kind: 'slice', id: 's1' },
      approval: { tool: 'slice', action: 'remove', args: { note: 'x'.repeat(9000) }, approveLabel: 'Remove' } };
    payloads.write(6, JSON.stringify(approval));
    db.exec("INSERT INTO inbox_state (kind,entity_id,occurrence,snoozed_until) VALUES ('approval','6','10:2',500)");
    const reference = db.prepare('SELECT hash FROM item_blobs WHERE item_id = 6');
    const before = reference.get();
    expect(before).toBeDefined();
    db.exec("CREATE TEMP TRIGGER interrupt BEFORE UPDATE ON items WHEN OLD.id = 6 BEGIN SELECT RAISE(IGNORE); END");
    expect(() => migrate(conn, through062)).toThrow(/CHECK constraint/);
    expect(db.prepare('SELECT max(version) AS version FROM schema_migrations').get()).toEqual({ version: 61 });
    expect(db.prepare("SELECT lead_session_id FROM runs WHERE id = 'r1'").get()).toEqual({ lead_session_id: 'extra' });
    expect(db.prepare('SELECT session_id FROM turns WHERE id = 4').get()).toEqual({ session_id: 'extra' });
    expect(db.prepare("SELECT agent_name, draft_text FROM sessions WHERE id = 'extra'").get()).toEqual({ agent_name: 'Lead', draft_text: 'second' });
    db.exec('DROP TRIGGER interrupt');
    expect(migrate(conn, through062)).toBe(1);
    expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
    expect(db.prepare('SELECT id,state,draft_text,draft_revision,stopped_by_owner,wake_failures FROM sessions WHERE is_primary_lead = 1').all())
      .toEqual([{ id: 'lead', state: 'needs_user', draft_text: 'first\n\nsecond\n\nthird\n\nfourth', draft_revision: 4, stopped_by_owner: 1, wake_failures: 2 }]);
    expect(db.prepare("SELECT id FROM sessions WHERE agent_name = 'Lead history' AND ended_at IS NOT NULL AND archived_at IS NOT NULL ORDER BY id").all())
      .toEqual([{ id: 'alias' }, { id: 'archived' }, { id: 'ended' }, { id: 'extra' }]);
    expect(db.prepare("SELECT agent_name,draft_text FROM sessions WHERE id = 'pair'").get()).toEqual({ agent_name: 'Pair', draft_text: 'private' });
    expect(db.prepare("SELECT work_key FROM lead_watch WHERE session_id = 'lead' ORDER BY work_key").all()).toEqual([{ work_key: 'm' }, { work_key: 'r' }, { work_key: 'shared' }]);
    expect(db.prepare("SELECT id FROM items WHERE session_id = 'lead' AND kind = 'notice' ORDER BY id").all()).toEqual([{ id: 9 }, { id: 12 }]);
    expect(db.prepare("SELECT draft_text FROM sessions WHERE id = 'archived'").get()).toEqual({ draft_text: '' });
    expect(db.prepare("SELECT session_id FROM turns WHERE id = 7").get()).toEqual({ session_id: 'ended' });
    expect(db.prepare("SELECT session_id FROM items WHERE id IN (14,16) ORDER BY id").all()).toEqual([{ session_id: 'ended' }, { session_id: 'lead' }]);
    expect(db.prepare("SELECT recipient_session_id AS mail, wake_turn_id AS claim FROM agent_mail WHERE body IN ('stale','hidden','Ping') ORDER BY id").all())
      .toEqual([{ mail: 'ended', claim: null }, { mail: 'archived', claim: null }, { mail: 'lead', claim: null }]);
    expect(db.prepare(`SELECT lead_session_id AS run, queued_by_session_id AS slice, recipient_session_id AS mail, session_id AS reminder
      FROM runs JOIN slices ON slices.id = runs.slice_id CROSS JOIN agent_mail CROSS JOIN chat_reminders WHERE agent_mail.run_id = 'r1' AND chat_reminders.id = 'rem'`).get())
      .toEqual({ run: 'lead', slice: 'lead', mail: 'lead', reminder: 'lead' });
    expect(db.prepare(`SELECT t.id FROM turns t JOIN items i ON i.turn_id = t.id AND i.session_id = t.session_id
      WHERE t.session_id = 'lead' AND t.state = 'queued' ORDER BY t.ordinal`).all()).toEqual([{ id: 4 }, { id: 5 }, { id: 6 }]);
    expect(db.prepare("SELECT id FROM items WHERE session_id = 'extra' ORDER BY id").all()).toEqual([{ id: 8 }, { id: 10 }, { id: 11 }]);
    expect(() => db.exec("DELETE FROM sessions WHERE id = 'extra'")).toThrow(/primary Lead/);
    expect(() => db.exec("DELETE FROM turns WHERE id = 3")).toThrow(/primary Lead/);
    expect(db.prepare("SELECT id FROM items WHERE id = 6 AND item_key >= 'question:' AND item_key < 'question;'").get()).toEqual({ id: 6 });
    expect(db.prepare("SELECT id,revision FROM items WHERE session_id = 'lead' AND kind = 'question' AND id IN (3,6,7,16) ORDER BY id").all())
      .toEqual([{ id: 3, revision: 1 }, { id: 6, revision: 2 }, { id: 7, revision: 1 }, { id: 16, revision: 1 }]);
    expect(JSON.parse(payloads.read(3) ?? 'null')).toMatchObject({ state: 'answered', answeredBy: 4 });
    expect(reference.get()).toEqual(before);
    expect(JSON.parse(payloads.read(6) ?? 'null')).toEqual(approval);
    expect(db.prepare('SELECT occurrence,snoozed_until FROM inbox_state').all()).toEqual([{ occurrence: '10:2', snoozed_until: 500 }]);
    const open = db.prepare("SELECT id FROM items WHERE session_id = 'lead' AND payload_json ->> '$.binding.id' = 's1' AND payload_json ->> 'state' = 'open'");
    expect(open.all()).toEqual([{ id: 6 }]);
  });

  test('migration-062-db-guards rejects aliases, replacement, pairing and incomplete handover even in raw SQL', () => {
    const { db, conn } = project();
    migrate(conn, through062);
    const replace = `INSERT OR REPLACE INTO sessions (id,agent_name,is_primary_lead,runner_kind,state,created_at,updated_at) VALUES`;
    for (const sql of [
      ...["'extra','Coder',0", "'lead','Coder',0", "'other','Lead',1", "'other','Lead',0", "'other',char(9)||'LEAD'||char(160),0", "'other','Coder',1"]
        .map((values) => `${replace} (${values},'claude','idle',1,1)`),
      ...["agent_name = 'Other'", "state = 'closed'", 'ended_at = 1', 'archived_at = 1', "parent_session_id = 'w'",
        "dispatch_id = 'd1'", 'is_primary_lead = 0'].map((set) => `UPDATE sessions SET ${set} WHERE id = 'lead'`),
      "UPDATE sessions SET agent_name = 'LEAD ' WHERE id = 'w'",
      "UPDATE OR REPLACE sessions SET id = 'extra' WHERE id = 'w'",
      "UPDATE OR REPLACE sessions SET id = 'lead' WHERE id = 'w'",
      "UPDATE OR REPLACE sessions SET rowid = (SELECT rowid FROM sessions WHERE id = 'lead') WHERE id = 'w'",
      "INSERT OR REPLACE INTO sessions (rowid,id,agent_name,runner_kind,state,created_at,updated_at) SELECT rowid,'x','Coder','claude','idle',1,1 FROM sessions WHERE id = 'lead'",
      "INSERT INTO turns (session_id,ordinal,source,state,created_at) VALUES ('extra',10,'owner','queued',10)",
      "INSERT OR REPLACE INTO turns (id,session_id,ordinal,source,state,created_at) VALUES (3,'extra',1,'owner','done',10)",
      "UPDATE OR REPLACE turns SET id = 3 WHERE id = 7",
      "DELETE FROM primary_lead_required",
      "UPDATE OR REPLACE sessions SET agent_name = 'Lead', is_primary_lead = 1 WHERE id = 'pair'",
      "UPDATE sessions SET ended_at = NULL WHERE id = 'extra'",
      "DELETE FROM sessions WHERE id = 'lead'",
      "INSERT INTO worktree_sessions (session_id,created_at) VALUES ('lead',1)",
      "UPDATE worktree_sessions SET session_id = 'lead' WHERE session_id = 'pair'",
    ]) expect(() => db.exec(sql), sql).toThrow(/primary Lead/);
    expect(() => conn.transaction(() => db.exec(`
      INSERT INTO lead_handover(source,request,phase,started_at) VALUES ('lead','r','preparing',10);
      UPDATE sessions SET is_primary_lead = 0, agent_name = 'Lead history', ended_at = 10, archived_at = 10, state = 'closed' WHERE id = 'lead';
    `))).toThrow(/FOREIGN KEY/);
    expect(db.prepare('SELECT id FROM sessions WHERE is_primary_lead = 1').all()).toEqual([{ id: 'lead' }]);
    expect(JSON.stringify(db.prepare('EXPLAIN QUERY PLAN SELECT id FROM sessions WHERE is_primary_lead = 1').all())).toContain('sessions_primary_lead');
  });
});

test('064 moves the work source into one binding, and rolls a conflict back leaving both choices', () => {
  const db = projectAt(63);
  seedProject(db);
  db.prepare('UPDATE project_settings SET github_pr_alerts = 0, github_issue_filter_json = ?').run(WORK_FILTER);
  const choose = (source: string, key: string | null, connection: string | null = null, config = '{}'): void => {
    db.prepare('UPDATE project_settings SET work_source = ?').run(source);
    db.exec("DELETE FROM project_integrations WHERE area = 'work'");
    if (key) db.prepare("INSERT INTO project_integrations VALUES ('work', ?, ?, ?, 1)").run(key, connection, config);
  };
  for (const [key, connection, config] of [['relay-local', null, '{"scope":1}'], ['relay-local', 'saved', '{}'], ['jira', null, '{}']] as const) {
    choose('github', key, connection, config);
    expect(() => upgrade(db, 64)).toThrow(/conflicting_work_binding/);
    expect(db.prepare('SELECT work_source FROM project_settings').get()).toEqual({ work_source: 'github' });
    expect(db.prepare(WORK_BINDING).get()).toEqual({ integration_key: key, connection_id: connection, config_json: config });
    expect(db.prepare('SELECT max(version) AS version FROM schema_migrations').get()).toEqual({ version: 63 });
  }
  // defaults and saved bindings are kept
  for (const [source, key, expected] of [['local', null, undefined], ['jira', null, 'jira'], ['local', 'jira', 'jira'], ['github', 'github', 'github']] as const) {
    trial(db, 64, () => choose(source, key, 'saved', '{"scope":1}'), () => expect(db.prepare(WORK_BINDING).get()).toEqual(expected && {
      integration_key: expected, connection_id: key ? 'saved' : null, config_json: key ? '{"scope":1}' : '{}',
    }));
  }

  // an explicit GitHub choice moves over the default local binding
  choose('github', 'relay-local');
  expect(upgrade(db, 64)).toBe(1);
  expect(upgrade(db, 64)).toBe(0);
  expect(db.prepare(WORK_BINDING).all()).toEqual([{ integration_key: 'github', connection_id: null, config_json: '{}' }]);
  expect(db.prepare('SELECT id, github_pr_alerts, github_issue_filter_json FROM project_settings').all())
    .toEqual([{ id: 1, github_pr_alerts: 0, github_issue_filter_json: WORK_FILTER }]);
  expect(() => db.exec("UPDATE project_integrations SET updated_at = 'bad'")).toThrow(/INTEGER/);
  expect(db.prepare(`EXPLAIN QUERY PLAN ${WORK_BINDING}`).get()?.detail).toMatch(/SEARCH project_integrations USING INDEX/);
  healthy(db);
});

test('065–068 add guardrails, archive the retired rules and lock no prototype, rolling archive collisions back', () => {
  const db = projectAt(64);
  seedProject(db);
  db.exec("UPDATE project_settings SET house_rules = ' keep me '");
  expect(upgrade(db, 65)).toBe(1);
  expect(db.prepare('SELECT house_rules, standards_rev, owners_configured, owners_rev, owners_base FROM project_settings').get())
    .toEqual({ house_rules: ' keep me ', standards_rev: 0, owners_configured: 0, owners_rev: 0, owners_base: null });
  expect(db.prepare('SELECT run_id, settled_check_json, settled_review_json FROM pipeline_runtime').get())
    .toEqual({ run_id: 'r1', settled_check_json: '[]', settled_review_json: '[]' });
  for (const change of ['owners_configured = 2', 'owners_configured = NULL', 'owners_rev = -1', 'standards_rev = -1']) {
    expect(() => db.exec(`UPDATE project_settings SET ${change}`)).toThrow(/constraint/);
  }
  expect(db.prepare('SELECT * FROM engineering_standards').all()).toEqual([]);
  const standard = db.prepare('INSERT INTO engineering_standards VALUES (?, ?, ?)');
  standard.run(0, 'Reuse', 'Duplicate');
  expect(() => standard.run(-1, 'Do', 'Avoid')).toThrow(/CHECK/);
  for (const cell of ['  ', 'two\nlines', 'é'.repeat(513)]) {
    expect(() => standard.run(1, 'Do', cell)).toThrow(/CHECK/);
  }

  const rule = { pattern: 'open(', current: 3, ceiling: 2 };
  const root = { root: 'core/', forbidden: ['fetch('] };
  const insert = db.prepare('INSERT INTO code_owners VALUES (?, ?, ?, ?, ?, ?)');
  const values = ['["core/"]', JSON.stringify([rule]), JSON.stringify([root])];
  insert.run('a', 0, 'Storage', ...values);
  expect(() => insert.run('b', 0, 'Git', ...values)).toThrow(/UNIQUE/);
  expect(() => insert.run('b', 1, 'Storage', ...values)).toThrow(/UNIQUE/);
  expect(() => insert.run('b', 1, 'Git', '["x","x"]', ...values.slice(1))).toThrow(/paths/);
  for (const paths of ['{}', '[]', '[1]', JSON.stringify(Array.from({ length: 65 }, (_, i) => String(i)))]) {
    expect(() => db.prepare('UPDATE code_owners SET paths_json = ?').run(paths)).toThrow(/CHECK|paths/);
  }
  for (const rules of [[rule, rule], [{ ...rule, ceiling: -1 }], [{ ...rule, current: 3.5 }], [{ pattern: 'open(' }]]) {
    expect(() => db.prepare('UPDATE code_owners SET protected_json = ?').run(JSON.stringify(rules))).toThrow(/rules/);
  }
  // SQLite and JSON.parse can disagree about which duplicate value wins.
  expect(() => db.prepare('UPDATE code_owners SET protected_json = ?')
    .run('[{"pattern":"open(","current":3,"ceiling":2,"ceiling":-1}]')).toThrow(/rules/);
  expect(() => db.prepare('UPDATE code_owners SET pure_roots_json = ?').run(JSON.stringify([{ ...root, forbidden: [1] }]))).toThrow(/roots/);
  const settle = db.prepare('UPDATE pipeline_runtime SET settled_check_json = ?');
  settle.run('["d1","d2"]');
  for (const ids of ['["d1","d2","d3"]', '["d1","d1"]', '[null]', '[""]', '{}']) {
    expect(() => settle.run(ids)).toThrow(/CHECK/);
  }

  for (const sql of [
    'SELECT * FROM engineering_standards WHERE position >= ? ORDER BY position',
    'SELECT * FROM code_owners WHERE position >= ? ORDER BY position',
    'UPDATE code_owners SET protected_json = ? WHERE id = ?',
    'SELECT settled_review_json FROM pipeline_runtime WHERE slice_id = ?',
  ]) {
    expect(db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all().map(row => row.detail)).toEqual([expect.stringMatching(/^SEARCH .* USING /)]);
  }

  // 066 archives only the final saved rules and setup note
  const consent = db.prepare('INSERT INTO standing_consents (key, label, value, created_at) VALUES (?, ?, ?, 1)');
  const records = db.prepare('SELECT key, value, created_at FROM standing_consents ORDER BY key');
  const note = JSON.stringify({ state: 'done', note: '  Keep this\r\nexactly.  ' });
  consent.run('setup:rules', 'Rules', note);
  consent.run('setup:checks', 'Checks', 'untouched');
  db.exec("UPDATE project_settings SET house_rules = 'earlier'");
  for (const key of ['archive:setup:rules', 'archive:house_rules']) {
    consent.run(key, 'Unrelated', 'occupied');
    const before = records.all();
    expect(() => upgrade(db, 66)).toThrow(/UNIQUE constraint failed: standing_consents.key/);
    expect(records.all()).toEqual(before);
    expect(db.prepare('SELECT house_rules FROM project_settings').get()).toEqual({ house_rules: 'earlier' });
    db.prepare('DELETE FROM standing_consents WHERE key = ?').run(key);
  }

  const final = '  café\r\n'.repeat(1024);
  db.prepare('UPDATE project_settings SET house_rules = ?').run(final);
  expect(upgrade(db, 66)).toBe(1);
  expect(records.all()).toEqual([
    { key: 'archive:house_rules', value: final, created_at: 0 },
    { key: 'archive:setup:rules', value: note, created_at: 1 },
    { key: 'push', value: 'no', created_at: 1 },
    { key: 'setup:checks', value: 'untouched', created_at: 1 },
  ]);
  expect(db.prepare("SELECT 1 FROM pragma_table_info('project_settings') WHERE name = 'house_rules'").get()).toBeUndefined();

  upgrade(db, 67);
  db.exec("INSERT INTO sessions (id, agent_name, runner_kind, state, created_at, updated_at) VALUES ('pair', 'Pair', 'claude', 'open', 1, 1); INSERT INTO worktree_sessions (session_id, created_at) VALUES ('pair', 1)");
  expect(upgrade(db, 68)).toBe(1);
  expect(db.prepare('SELECT locked_for_lead_at FROM worktree_sessions').all()).toEqual([{ locked_for_lead_at: null }]);
  healthy(db);
});

test('067 carries only exact milestone schedules over and archives suppressions, or nothing at all', () => {
  const db = projectAt(66);
  // disabled, dormant, malformed and ambiguous schedules cannot opt in, and keep a notice; no schedule leaves none
  const update = db.prepare(`UPDATE project_settings SET architecture_enabled=?, architecture_auto_refresh=?,
    architecture_schedule_json=?, architecture_schedule_updated_at=?`);
  for (const values of [
    [0,0,null,null],
    [0,1,AUDIT_NOTICE,1], [1,0,AUDIT_NOTICE,1], [1,1,AUDIT_NOTICE,null], [1,1,AUDIT_NOTICE,-1],
    [1,1,'{',1], [1,1,AUDIT_NOTICE+'\0',1], [1,1,'{"mode":"event",'+AUDIT_NOTICE.slice(1),1],
    [1,1,'{"extra":true,'+AUDIT_NOTICE.slice(1),1], [1,1,'{"mode":"event","event":"after_merge"}',1],
  ] as const) {
    trial(db, 67, () => update.run(...values), () => expect(db.prepare(AUDIT_SETTINGS).get()).toMatchObject({ auto: 0, notice: values[2] === null ? null : expect.any(String) }));
  }

  // only an active exact milestone choice survives, and only obsolete receipts settle
  db.prepare(`UPDATE project_settings SET architecture_enabled=1, architecture_schedule_json=?,
    architecture_schedule_updated_at=7`).run(AUDIT_NOTICE);
  db.exec(`INSERT INTO domain_events(event_id,kind,schema_version,subject,occurrence,occurred_at,payload_json)
    VALUES ('e','AUDIT_NOTICE.completed',1,'m','m',1,'{}')`);
  for (const [event, listener, revision, destination] of [
    ['e','audit:milestone_completed',7,'architecture'], ['e','audit:after_merge',7,'architecture'],
    ['e','audit:release_shipped',7,'architecture'], ['e','trigger',1,'architecture'],
    ['e','audit:after_merge',7,'other'],
  ] as const) db.prepare(`INSERT INTO event_deliveries(event_id,listener,config_revision,destination,due_at)
    VALUES (?,?,?,?,1)`).run(event, listener, revision, destination);
  db.exec(`INSERT INTO domain_events(event_id,kind,schema_version,subject,occurrence,occurred_at,payload_json)
    VALUES ('old','AUDIT_NOTICE.completed',1,'m','old',1,'{}');
    INSERT INTO event_deliveries(event_id,listener,config_revision,destination,due_at,state,attempts)
    VALUES ('old','audit:milestone_completed',6,'architecture',1,'claimed',1)`);

  // the archive preserves nullable bytes, and any collision rolls the entire upgrade back
  const notes = [null, '', 'é\0tail'];
  notes.forEach((note,i) => db.prepare('INSERT INTO architecture_suppressions VALUES (?,?,?,?,?)').run('a\0'+i,i%2,note,1,2));
  db.exec("INSERT INTO standing_consents(key,label,value,created_at) VALUES ('archive:architecture:suppression:610032','x','x',1)");
  expect(() => upgrade(db, 67)).toThrow(/UNIQUE/);
  expect(db.prepare('SELECT count(*) AS n FROM architecture_suppressions').get()).toEqual({ n: 3 });
  db.exec("DELETE FROM standing_consents WHERE key='archive:architecture:suppression:610032'");

  expect(upgrade(db, 67)).toBe(1);

  expect(db.prepare(AUDIT_SETTINGS).get()).toEqual({ auto: 1, notice: null, rev: 7 });
  expect(db.prepare(`SELECT listener FROM event_deliveries WHERE state='skipped' AND due_at IS NULL
    AND terminal_at IS NOT NULL AND reason IS NOT NULL ORDER BY listener`).all().map(row => row.listener))
    .toEqual(['audit:after_merge','audit:milestone_completed','audit:release_shipped']);
  expect(db.prepare("SELECT count(*) AS n FROM event_deliveries WHERE state='pending'").get()).toEqual({ n: 3 });
  const rows = db.prepare("SELECT value FROM standing_consents WHERE key GLOB 'archive:architecture:suppression:*' ORDER BY key").all();
  expect(rows.map(r => JSON.parse(String(r.value)))).toEqual(notes.map((note,i) => ({
    keyHex: '61003'+i, kept: i%2, noteHex: note === null ? null : Buffer.from(note).toString('hex').toUpperCase(),
    createdAt: 1, updatedAt: 2,
  })));
  expect(db.prepare("SELECT name, strict FROM pragma_table_list WHERE name GLOB 'architecture_*' ORDER BY name").all())
    .toEqual([{ name: 'architecture_issues', strict: 1 }, { name: 'architecture_run_records', strict: 1 }]);
  healthy(db);
});

test('a foreign-key-disabling migration that leaves a dangling reference rolls back whole and turns foreign keys back on', () => {
  const db = new DatabaseSync(':memory:');
  db.exec('PRAGMA foreign_keys = ON');
  const conn = plainConnection(db);
  const parent = { version: 1, name: 'parent', sql: 'CREATE TABLE parent (id TEXT PRIMARY KEY) STRICT' };
  migrate(conn, [parent]);
  const dangling = {
    version: 2,
    name: 'dangling',
    disableForeignKeys: true,
    sql: "CREATE TABLE child (parent_id TEXT NOT NULL REFERENCES parent(id) ON DELETE CASCADE) STRICT; INSERT INTO child VALUES ('missing')",
  };
  expect(() => migrate(conn, [parent, dangling])).toThrow(/002_dangling left 1 foreign key violations/);
  expect(db.prepare("SELECT name FROM sqlite_master WHERE name = 'child'").all()).toEqual([]);
  expect(db.prepare('SELECT version FROM schema_migrations').all()).toEqual([{ version: 1 }]);
  expect(db.prepare('PRAGMA foreign_keys').get()).toEqual({ foreign_keys: 1 });
  db.close();
});
