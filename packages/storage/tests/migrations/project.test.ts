import { copyFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterAll, beforeAll, describe, expect, onTestFinished, test } from 'vitest';
import { plainConnection } from '../../src/global/fixture';
import { BlobStore, discardWorktreeSession, isWorktreeSessionDiscarded, ItemPayloads, migrate, openConnection, PROJECT_MIGRATIONS, readProjectChecks, registerWorktreeSession } from '../../src/index';
import { migratedProjectDb, seedPrimaryLead, seedProject } from '../../src/project/fixture';
import { createLocalItem, editLocalItem, listOpenLocalItems, readLocalItem, setLocalItemClosed } from '../../src/project/local-items';
import { insertWorkLink, linkForOwner, linksForItem } from '../../src/project/work-links';

test('026 carries a 025 project over: slices in flight start with no repairs spent in either lane, and the lane is checked', () => {
  const db = migratedProjectDb(PROJECT_MIGRATIONS.slice(0, 25));
  seedProject(db);
  expect(migrate(plainConnection(db), PROJECT_MIGRATIONS)).toBe(PROJECT_MIGRATIONS.length - 25);
  expect(db.prepare('PRAGMA integrity_check').all()).toEqual([{ integrity_check: 'ok' }]);
  expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
  expect(db.prepare("SELECT check_repairs, review_repairs, repair_lane FROM pipeline_runtime WHERE slice_id = 's1'").get())
    .toEqual({ check_repairs: 0, review_repairs: 0, repair_lane: null });
  expect(() => db.exec("UPDATE pipeline_runtime SET check_repairs = -1 WHERE slice_id = 's1'")).toThrow(/CHECK/);
  expect(() => db.exec("UPDATE pipeline_runtime SET repair_lane = 'build' WHERE slice_id = 's1'")).toThrow(/CHECK/);
  db.exec("UPDATE pipeline_runtime SET review_repairs = 2, repair_lane = 'review' WHERE slice_id = 's1'");
  db.close();
});

test('027 carries a 026 project over: releases and their slice and run links survive the rebuild, and a train release needs no milestone', () => {
  const db = migratedProjectDb(PROJECT_MIGRATIONS.slice(0, 26));
  seedProject(db);
  db.exec("UPDATE runs SET release_id = 'rel1'; UPDATE project_settings SET merge_pull_requests = 1, release_by_itself = 1");
  expect(migrate(plainConnection(db), PROJECT_MIGRATIONS)).toBe(PROJECT_MIGRATIONS.length - 26);
  expect(db.prepare('PRAGMA integrity_check').all()).toEqual([{ integrity_check: 'ok' }]);
  expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
  expect(db.prepare('PRAGMA foreign_keys').get()).toEqual({ foreign_keys: 1 });
  expect(db.prepare("SELECT id, milestone_id FROM releases").all()).toEqual([{ id: 'rel1', milestone_id: 'm1' }]);
  expect(db.prepare("SELECT release_id FROM slices WHERE id = 's1'").get()).toEqual({ release_id: 'rel1' });
  expect(db.prepare("SELECT release_id FROM runs WHERE id = 'r1'").get()).toEqual({ release_id: 'rel1' });
  expect(db.prepare('SELECT delivery_mode, release_policy, pr_merge_mode, target_branch FROM project_settings').get())
    .toEqual({ delivery_mode: 'pull_request', release_policy: 'auto_on_milestone', pr_merge_mode: 'manual', target_branch: null });
  db.exec("INSERT INTO releases (id, milestone_id, idempotency_key, title, target, state, created_at, updated_at) VALUES ('train', NULL, 'train-1', 'Train', 'git-tag', 'pending', 2, 2)");
  const plan = (sql: string) => (db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all() as { detail: string }[]).map((row) => row.detail).join('\n');
  expect(plan("SELECT id FROM slices INDEXED BY slices_unreleased_completed WHERE state = 'completed' AND release_id IS NULL ORDER BY milestone_id, position, id")).toMatch(/USING (COVERING )?INDEX slices_unreleased_completed/);
  expect(plan("SELECT id, pr_number, delivery_branch FROM slices INDEXED BY slices_open_pr WHERE pr_state = 'open'")).toMatch(/USING INDEX slices_open_pr/);
  db.close();
});

test('029 carries a 028 project over: the check becomes the one root check, its column goes, and check runs gain a folder defaulting to the root', () => {
  const db = migratedProjectDb(PROJECT_MIGRATIONS.slice(0, 28));
  seedProject(db);
  db.exec("UPDATE project_settings SET check_command = '  npm run check  '");
  expect(migrate(plainConnection(db), PROJECT_MIGRATIONS)).toBe(PROJECT_MIGRATIONS.length - 28);
  expect(db.prepare('PRAGMA integrity_check').all()).toEqual([{ integrity_check: 'ok' }]);
  expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
  expect(db.prepare('SELECT position, cwd, command FROM project_checks').all()).toEqual([{ position: 0, cwd: '.', command: 'npm run check' }]);
  expect(db.prepare("SELECT 1 FROM pragma_table_info('project_settings') WHERE name = 'check_command'").all()).toEqual([]);
  expect(db.prepare('SELECT cwd FROM check_runs').all()).toEqual([{ cwd: '.' }]);
  db.exec("INSERT INTO check_runs (slice_id, command, outcome, cwd, created_at) VALUES ('s1', 'npm test', 'passed', 'game', 2)");
  expect(() => db.exec("INSERT INTO check_runs (slice_id, command, outcome, cwd, created_at) VALUES ('s1', 'npm test', 'passed', '../x', 2)")).toThrow(/CHECK/);
  db.close();
});

test.each([[null], ['   ']])('029 backfills no check from a project whose check was %j', (command) => {
  const db = migratedProjectDb(PROJECT_MIGRATIONS.slice(0, 28));
  db.prepare('UPDATE project_settings SET check_command = ?').run(command);
  migrate(plainConnection(db), PROJECT_MIGRATIONS);
  expect(db.prepare('SELECT count(*) AS n FROM project_checks').get()).toEqual({ n: 0 });
  db.close();
});

test('030 carries a 029 project over: attachments keep their ids and notes, and a qa jpg is now allowed', () => {
  const db = migratedProjectDb(PROJECT_MIGRATIONS.slice(0, 29));
  seedProject(db);
  db.exec("INSERT INTO record_attachments (id, slice_id, path, note, created_at) VALUES (7, 's1', 'qa/home.png', 'Before', 3)");
  expect(migrate(plainConnection(db), PROJECT_MIGRATIONS)).toBe(PROJECT_MIGRATIONS.length - 29);
  expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
  expect(db.prepare('SELECT id, slice_id, path, note FROM record_attachments').all()).toEqual([{ id: 7, slice_id: 's1', path: 'qa/home.png', note: 'Before' }]);
  db.exec("INSERT INTO record_attachments (slice_id, path, created_at) VALUES ('s1', 'qa/annotate-1.jpg', 4)");
  expect(() => db.exec("INSERT INTO record_attachments (slice_id, path, created_at) VALUES ('s1', 'qa/x.gif', 4)")).toThrow(/CHECK/);
  expect(db.prepare("SELECT name FROM sqlite_master WHERE tbl_name = 'record_attachments' AND type = 'index' AND name NOT LIKE 'sqlite_%' ORDER BY name").all())
    .toEqual([{ name: 'record_attachments_milestone' }, { name: 'record_attachments_path' }, { name: 'record_attachments_slice' }]);
  db.close();
});

test('a foreign-key-disabling migration that leaves a dangling reference rolls back entirely and turns foreign keys back on', () => {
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

test('033 makes architecture opt-in: defaults to 0 without snapshots, backfills 1 when snapshots exist, and checks 0/1', () => {
  const empty = migratedProjectDb(PROJECT_MIGRATIONS.slice(0, 32));
  expect(migrate(plainConnection(empty), PROJECT_MIGRATIONS)).toBe(PROJECT_MIGRATIONS.length - 32);
  expect(empty.prepare('PRAGMA integrity_check').all()).toEqual([{ integrity_check: 'ok' }]);
  expect(empty.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
  expect(empty.prepare('SELECT architecture_enabled AS enabled FROM project_settings WHERE id = 1').get()).toEqual({ enabled: 0 });
  expect(() => empty.exec('UPDATE project_settings SET architecture_enabled = 2 WHERE id = 1')).toThrow(/CHECK/);
  empty.close();

  const existing = migratedProjectDb(PROJECT_MIGRATIONS.slice(0, 32));
  existing.prepare(`INSERT INTO architecture_snapshots
    (id, commit_sha, window_days, file_count, health_pct, watch_pct, trouble_pct, trouble_count, watch_count, cycle_count, outdated_doc_count, snapshot_json, scanned_at)
    VALUES ('snap-1', 'abc1234', 30, 1, 100, 0, 0, 0, 0, 0, 0, '{}', 1)`).run();
  expect(migrate(plainConnection(existing), PROJECT_MIGRATIONS)).toBe(PROJECT_MIGRATIONS.length - 32);
  expect(existing.prepare('PRAGMA integrity_check').all()).toEqual([{ integrity_check: 'ok' }]);
  expect(existing.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
  expect(existing.prepare('SELECT architecture_enabled AS enabled FROM project_settings WHERE id = 1').get()).toEqual({ enabled: 1 });
  existing.close();
});

const RELAY_RECIPE = '{"kind":"registry","registry":"10.99.0.1:5000","image":"shepless/relay","dockerfile":"deploy/Dockerfile","context":"."}';

/** The deployment binding 023 leaves for a project whose 022 `release_target` was `target`; undefined when it leaves none. */
function deploymentAfter023(target: string | null): unknown {
  const db = migratedProjectDb(PROJECT_MIGRATIONS.slice(0, 22));
  db.prepare('UPDATE project_settings SET release_target = ? WHERE id = 1').run(target);
  migrate(plainConnection(db), PROJECT_MIGRATIONS);
  expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
  expect(db.prepare('SELECT release_target AS target FROM project_settings').get()).toEqual({ target }); // left as it was
  const row = db.prepare("SELECT integration_key AS integrationKey, connection_id AS connectionId, config_json AS config FROM project_integrations WHERE area = 'deployment'").get() as
    | { integrationKey: string; connectionId: string | null; config: string }
    | undefined;
  return row && { ...row, config: JSON.parse(row.config) as unknown };
}

const relay = (config: object) => ({ integrationKey: 'relay', connectionId: null, config });

test.each([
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
])('023 carries %s over', (_case, target, binding) => {
  expect(deploymentAfter023(target)).toEqual(binding);
});

test('upgrading adds the sparse Inbox state, open to any item kind, and its indexes', () => {
  const db = migratedProjectDb(PROJECT_MIGRATIONS.slice(0, 41));
  db.exec(`INSERT INTO slices (id, title, position, state, created_at, updated_at) VALUES ('told', 'A', 1, 'released', 1, 90), ('untold', 'B', 1, 'completed', 1, 80), ('open', 'C', 1, 'active', 1, 70);
    INSERT INTO pipeline_events (slice_id, kind, from_state, to_state, at) VALUES ('told', 'complete', 'active', 'completed', 40), ('told', 'released', 'completed', 'released', 90);
    INSERT INTO workflow_triggers (id, workflow_slug, cron_expr, objective, created_at, updated_at, name) VALUES ('t', 'audit', '0 0 * * *', 'o', 1, 1, 'T');
    INSERT INTO runs (id, objective, pipeline_json, state, workflow_kind, created_at, updated_at, ended_at, trigger_id) VALUES ('r', 'o', '{}', 'completed', 'thinking', 1, 1, 30, 't')`);
  migrate(plainConnection(db), PROJECT_MIGRATIONS);
  expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
  const insert = db.prepare('INSERT INTO inbox_state (kind, entity_id, occurrence) VALUES (?, ?, ?)');
  insert.run('github_pr', '12', 'a');
  expect(() => insert.run('', '12', 'a')).toThrow(/CHECK/);
  expect(() => insert.run('github_pr', '12', 'b')).toThrow(/UNIQUE/);
  const indexes = (db.prepare("SELECT name FROM sqlite_master WHERE type = 'index'").all() as { name: string }[]).map((row) => row.name);
  expect(indexes).toEqual(expect.arrayContaining(
    ['inbox_state_snooze', 'slices_hold_recent', 'slices_unpinned_recent', 'runs_thinking_recent', 'sessions_unread'],
  ));

  // when each slice was finished, and when a trigger's newest run ended: taken from history, then kept by later writes
  const finished = () => db.prepare('SELECT id, completed_at AS at FROM slices ORDER BY id').all();
  const result = () => db.prepare('SELECT last_result_at AS at FROM workflow_triggers').get();
  expect([finished(), result()]).toEqual([[{ id: 'open', at: null }, { id: 'told', at: 40 }, { id: 'untold', at: 80 }], { at: 30 }]);
  db.exec(`UPDATE slices SET state = 'completed', updated_at = 95 WHERE id = 'open'; UPDATE slices SET state = 'released', updated_at = 99;
    INSERT INTO slices (id, title, position, state, created_at, updated_at) VALUES ('imported', 'D', 1, 'completed', 1, 60);
    UPDATE runs SET ended_at = 50 WHERE id = 'r'`);
  expect([finished(), result()]).toEqual([[{ id: 'imported', at: 60 }, { id: 'open', at: 95 }, { id: 'told', at: 40 }, { id: 'untold', at: 80 }], { at: 50 }]);
});

test('a slice is marked while it sits on its own milestone\'s branch, on upgrade and through every later write', () => {
  const db = migratedProjectDb(PROJECT_MIGRATIONS.slice(0, 42));
  const slice = (id: string, milestone: string, landed: string | null) => db.prepare(`INSERT INTO slices (id, milestone_id, title, position, state, landed_branch, created_at, updated_at)
    VALUES (?, ?, 'S', 1, 'completed', ?, 1, 1)`).run(id, milestone, landed);
  db.exec(`INSERT INTO milestones (id, title, position, branch_name, created_at, updated_at) VALUES ('m', 'M', 1, 'milestone/m', 1, 1), ('n', 'N', 2, NULL, 1, 1)`);
  slice('landed', 'm', 'main');
  slice('none', 'm', null);
  slice('own', 'm', 'milestone/m');
  migrate(plainConnection(db), PROJECT_MIGRATIONS);
  expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);

  const marked = () => db.prepare('SELECT id FROM slices WHERE on_own_branch = 1 ORDER BY id').all().map((row) => row.id);
  expect(marked()).toEqual(['own']);
  slice('added', 'm', 'milestone/m');
  db.exec("UPDATE slices SET landed_branch = 'milestone/m' WHERE id = 'none'; UPDATE slices SET milestone_id = 'n' WHERE id = 'own'");
  expect(marked()).toEqual(['added', 'none']);
  db.exec("UPDATE slices SET landed_branch = 'main' WHERE id = 'none'; UPDATE milestones SET branch_name = 'milestone/m' WHERE id = 'n'");
  expect(marked()).toEqual(['added', 'own']);
  db.exec("UPDATE milestones SET branch_name = NULL WHERE id = 'm'");
  expect(marked()).toEqual(['own']);
});

test('upgrading adds a chat\'s urgent reply and preview, and brings back only the blockers that were marked done', () => {
  const db = migratedProjectDb(PROJECT_MIGRATIONS.slice(0, 45));
  seedPrimaryLead(db, 'c');
  const done = db.prepare('INSERT INTO inbox_state (kind, entity_id, occurrence, read_at, snoozed_until, archived_at) VALUES (?, ?, ?, 2, 3, 4)');
  const blockers = [['question', '1', 'a'], ['approval', '2', 'a'], ['slice', 's', 'a'], ['release', 'r', 'held:1'], ['playbook', 'parked', 'Waiting for approval:1']] as const;
  const others = [['playbook', 'failed', 'Failed:1'], ['chat', 'c', '1'], ['completion', 's', '1'], ['checks', 'k', '1']] as const;
  for (const row of [...blockers, ...others]) done.run(...row);

  migrate(plainConnection(db), PROJECT_MIGRATIONS);

  expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
  const rows = db.prepare('SELECT kind, entity_id AS id, read_at AS read, snoozed_until AS snoozed, archived_at AS done FROM inbox_state').all();
  const kept = (list: readonly (readonly [string, string, string])[], at: number | null) => list.map(([kind, id]) => ({ kind, id, read: 2, snoozed: 3, done: at }));
  expect(rows).toHaveLength(blockers.length + others.length);
  expect(rows).toEqual(expect.arrayContaining([...kept(blockers, null), ...kept(others, 4)]));

  expect(db.prepare('SELECT last_urgent_ordinal AS urgent, last_reply_preview AS preview FROM sessions WHERE is_primary_lead = 1').all()).toEqual([{ urgent: 0, preview: null }]);
  expect(() => db.exec('UPDATE sessions SET last_urgent_ordinal = -1')).toThrow(/CHECK/);
  expect(() => db.prepare('UPDATE sessions SET last_reply_preview = ?').run('x'.repeat(241))).toThrow(/CHECK/);
  db.close();
});

test('upgrading turns auto-push on for an existing project, and only on or off is accepted', () => {
  const db = migratedProjectDb(PROJECT_MIGRATIONS.slice(0, 48));

  migrate(plainConnection(db), PROJECT_MIGRATIONS);

  expect(db.prepare('SELECT auto_push AS autoPush FROM project_settings').get()).toEqual({ autoPush: 1 });
  expect(() => db.exec('UPDATE project_settings SET auto_push = 2')).toThrow(/CHECK/);
});

test('upgrading reprices saved dollars from saved tokens, leaving tokens and unlisted models alone', () => {
  const db = migratedProjectDb(PROJECT_MIGRATIONS.slice(0, 49));
  seedProject(db);
  // d1 takes its model for a turn without one; d2 also holds an unlisted turn; d3 has only an unlisted one. Session 'lead'
  // names the model of a turn that has neither. Each token kind is a different power of ten, so no rate can swap.
  db.exec(`UPDATE step_dispatches SET model_id = 'gpt-6.3-astra', cost_usd = 9, cost_source = 'reported', ended_at = 2 WHERE id = 'd1';
    UPDATE sessions SET model_id = 'claude-provider/Claude-Opus-5-5-20261101[1m]' WHERE id = 'lead';
    INSERT INTO step_dispatches (id, run_id, step_name, step_type, model_id, state, cost_usd, cost_source, created_at, updated_at, ended_at)
      VALUES ('d2', 'r1', 'review', 'agent', 'sonnet', 'done', 7, 'reported', 1, 1, 2),
        ('d3', 'r1', 'plan', 'agent', 'mystery', 'done', 3, 'reported', 1, 1, 2);
    UPDATE turns SET input_tokens = 1000000, output_tokens = 100000, cache_read_tokens = 10000000, cache_write_tokens = 2000000,
      thought_tokens = 50000 WHERE id = 1;
    INSERT INTO turns (id, session_id, dispatch_id, ordinal, source, state, model_id, input_tokens, cost_usd, cost_source, created_at) VALUES
      (2, 'w', 'd2', 2, 'agent', 'done', 'opus', 1000000, 100, 'reported', 1),
      (3, 'w', 'd2', 3, 'agent', 'done', 'mystery', 1000000, 5, 'reported', 1),
      (4, 'w', 'd3', 4, 'agent', 'done', NULL, 1000000, 3, 'reported', 1),
      (5, 'lead', NULL, 1, 'agent', 'done', NULL, 1000000, 100, 'reported', 1);`);
  const tokens = 'SELECT id, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, thought_tokens FROM turns ORDER BY id';
  const before = db.prepare(tokens).all();

  migrate(plainConnection(db), PROJECT_MIGRATIONS);

  const costs = (table: string) => db.prepare(`SELECT id, round(cost_usd, 9) AS usd, cost_source AS source FROM ${table} ORDER BY id`).all();
  expect(costs('turns')).toEqual([
    { id: 1, usd: 36, source: 'estimated' }, // 8 input + 4 output + 4 cached read + 20 cache write
    { id: 2, usd: 4, source: 'estimated' },
    { id: 3, usd: 5, source: 'reported' },
    { id: 4, usd: 3, source: 'reported' },
    { id: 5, usd: 4, source: 'estimated' },
  ]);
  expect(costs('step_dispatches')).toEqual([
    { id: 'd1', usd: 36, source: 'estimated' },
    { id: 'd2', usd: 9, source: 'mixed' },
    { id: 'd3', usd: 3, source: 'reported' },
  ]);
  expect(db.prepare(tokens).all()).toEqual(before);
  expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
  db.close();
});

test('a pairing workspace is added by upgrading, tied to its chat, one per slice, kept when its slice goes, discarded only on purpose, and handed off for good', () => {
  const db = migratedProjectDb(PROJECT_MIGRATIONS.slice(0, 50));
  seedProject(db);
  migrate(plainConnection(db), PROJECT_MIGRATIONS.slice(0, 51));
  const conn = plainConnection(db);
  db.exec("INSERT INTO sessions (id, agent_name, runner_kind, state, created_at, updated_at) VALUES ('c0', 'Pair', 'claude', 'open', 1, 1), ('c1', 'Pair', 'claude', 'open', 1, 1), ('c2', 'Pair', 'claude', 'open', 1, 1)");
  // A workspace whose slice already left `planned` before the upgrade is stamped handed off by it.
  registerWorktreeSession(conn, { sessionId: 'c0', sliceId: 's1' }, 4);
  migrate(conn, PROJECT_MIGRATIONS);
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
  expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
  expect(JSON.stringify(db.prepare("EXPLAIN QUERY PLAN SELECT 1 FROM worktree_sessions WHERE milestone_id = 'm1'").all())).toContain('worktree_sessions_milestone');
  db.close();
});

test('open runs keep their two-reviewer setting under the new name; finished runs are left alone', () => {
  const db = migratedProjectDb(PROJECT_MIGRATIONS.slice(0, 53));
  seedProject(db);
  const snapshot = JSON.stringify({ steps: [{ step_name: 'review', parallelReviewers: 2 }] });
  const insert = db.prepare("INSERT INTO runs (id, objective, pipeline_json, state, created_at, updated_at, ended_at) VALUES (?, 'o', ?, 'running', 1, 1, ?)");
  insert.run('open-run', snapshot, null);
  insert.run('done-run', snapshot, 2);
  migrate(plainConnection(db), PROJECT_MIGRATIONS);
  const json = (id: string): string => (db.prepare('SELECT pipeline_json AS j FROM runs WHERE id = ?').get(id) as { j: string }).j;
  expect(JSON.parse(json('open-run')).steps[0]).toEqual({ step_name: 'review', parallelModels: 2 });
  expect(json('done-run')).toBe(snapshot);
  db.close();
});

const queryPlan = (db: ReturnType<typeof migratedProjectDb>, query: string): string => JSON.stringify(db.prepare(`EXPLAIN QUERY PLAN ${query}`).all());

test('the Local backlog and work links arrive empty on a populated database, link to exactly one owner, follow it when it is deleted, and use indexes', () => {
  const db = migratedProjectDb(PROJECT_MIGRATIONS.slice(0, 54));
  seedProject(db);
  migrate(plainConnection(db), PROJECT_MIGRATIONS);
  const conn = plainConnection(db);
  expect(db.prepare('SELECT (SELECT count(*) FROM local_items) + (SELECT count(*) FROM work_links) AS n').get()).toEqual({ n: 0 });
  expect(db.prepare('SELECT count(*) AS n FROM milestones').get()).toEqual({ n: 1 });
  expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);

  createLocalItem(conn, { id: 'a', title: 'First' }, 1);
  createLocalItem(conn, { id: 'b', title: 'Second', body: 'text' }, 2);
  expect(() => createLocalItem(conn, { id: 'c', title: '' }, 3)).toThrow(/CHECK/);
  expect(editLocalItem(conn, 'a', 2, { title: 'x', body: '' }, 4)).toBe(false);
  expect(editLocalItem(conn, 'a', 1, { title: 'First!', body: '' }, 4)).toBe(true);
  expect(setLocalItemClosed(conn, 'a', true, 5)).toBe(true);
  expect(setLocalItemClosed(conn, 'a', true, 6)).toBe(false);
  expect(readLocalItem(conn, 'a')).toMatchObject({ title: 'First!', rev: 3, closedAt: 5 });
  expect(listOpenLocalItems(conn, 10).map((i) => i.id)).toEqual(['b']);
  expect(queryPlan(db, 'SELECT id FROM local_items WHERE closed_at IS NULL ORDER BY created_at, id')).toContain('local_items_open');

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
  expect(queryPlan(db, "SELECT 1 FROM work_links WHERE source = 'local' AND namespace = '' AND remote_id = 'b'")).toContain('work_links_key');
  for (const [column, index] of [['slice_id', 'work_links_slice'], ['session_id', 'work_links_session'], ['milestone_id', 'work_links_milestone']] as const) {
    expect(queryPlan(db, `SELECT 1 FROM work_links WHERE ${column} = 'v'`)).toContain(index);
  }

  db.exec("DELETE FROM sessions WHERE id = 'c1'; DELETE FROM slice_dependencies; DELETE FROM slices WHERE id = 's2'");
  expect(db.prepare('SELECT count(*) AS n FROM work_links').get()).toEqual({ n: 0 });
  expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
  db.close();
});

const step = (step_name: string, step_type: string, extra: object = {}) => ({ step_name, step_type, adapter: null, enabled: true, models: [], max_retries: 1, timeout_ms: null, idle_timeout_ms: null, ...extra });
const legacy = JSON.stringify({ steps: [
  step('build', 'agent'), step('test', 'command', { adapter: 'project-check', timeout_ms: 1800000 }), step('review', 'review'),
  step('merge', 'merge', { adapter: 'merge-queue', timeout_ms: 600000 }),
] });

test('in-flight slices leave the legacy Test step and merge repair; finished history is byte-for-byte unchanged', () => {
  const db = migratedProjectDb(PROJECT_MIGRATIONS.slice(0, 56));
  seedProject(db);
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

  expect(migrate(plainConnection(db), PROJECT_MIGRATIONS.slice(0, 57))).toBe(1);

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
  expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
  const plan = db.prepare("EXPLAIN QUERY PLAN SELECT slice_id FROM pipeline_runtime AS p JOIN slices AS s ON s.id = p.slice_id WHERE s.state IN ('queued', 'active')").all().map((row) => JSON.stringify(row)).join('\n');
  expect(plan).not.toMatch(/SCAN s\b/);
  db.close();
});

test('external links and Work Source settings arrive; existing data is kept and the table is constrained and indexed', () => {
  const db = migratedProjectDb(PROJECT_MIGRATIONS.slice(0, 57));
  seedProject(db);
  const slices = db.prepare('SELECT count(*) AS n FROM slices').get();
  migrate(plainConnection(db), PROJECT_MIGRATIONS.slice(0, 58));
  expect(db.prepare('SELECT count(*) AS n FROM slices').get()).toEqual(slices);
  expect(db.prepare('SELECT work_source AS w, github_pr_alerts AS a, github_issue_filter_json AS f FROM project_settings').get()).toEqual({ w: 'local', a: 1, f: '{}' });
  const insert = (id: string, provider: string, path: string | null, slice: string | null = 's1'): unknown =>
    db.prepare("INSERT INTO external_links (id, provider, scope_id, kind, remote_id, external_key, url, title_cache, record_path, slice_id, updated_at) VALUES (?, ?, 'o/r', 'issue', '1', 'o/r#1', 'u', 't', ?, ?, 1)").run(id, provider, path, slice);
  insert('a', 'github', 'reports/external_a.md');
  expect(() => insert('b', 'github', 'reports/external_a.md')).toThrow(); // one link per snapshot file
  expect(() => insert('c', 'gitlab', null)).toThrow();
  expect(() => insert('d', 'github', null, 'nope')).toThrow(); // foreign keys are on
  expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
  const plan = db.prepare("EXPLAIN QUERY PLAN SELECT id FROM external_links WHERE provider = 'github' AND scope_id = 'o/r' AND kind = 'issue' AND remote_id = '1'").all();
  expect(JSON.stringify(plan)).not.toContain('SCAN');
});

test('setup columns arrive with empty defaults, keep existing settings, and reject malformed values', () => {
  const db = migratedProjectDb(PROJECT_MIGRATIONS.slice(0, 58));
  seedProject(db);
  const before = db.prepare('SELECT work_source AS w, github_pr_alerts AS a FROM project_settings').get();
  migrate(plainConnection(db), PROJECT_MIGRATIONS.slice(0, 59));
  expect(db.prepare('SELECT work_source AS w, github_pr_alerts AS a FROM project_settings').get()).toEqual(before);
  expect(db.prepare('SELECT machine_setup_json AS m, workspace_setup_command AS c, local_files_json AS l, legacy_setup AS s FROM project_settings').get())
    .toEqual({ m: null, c: null, l: '[]', s: 'pending' });
  const set = (column: string, value: string): unknown => db.prepare(`UPDATE project_settings SET ${column} = ?`).run(value);
  expect(() => set('workspace_setup_command', '   ')).toThrow();
  expect(() => set('machine_setup_json', '[]')).toThrow();
  expect(() => set('machine_setup_json', 'nope')).toThrow();
  expect(() => set('local_files_json', '{}')).toThrow();
  expect(() => set('legacy_setup', 'other')).toThrow();
  expect(() => set('machine_setup_json', '{"os":"linux"}')).not.toThrow();
  expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
});

test('dropping setup_pending keeps every worktree row intact', () => {
  const db = migratedProjectDb(PROJECT_MIGRATIONS.slice(0, 59));
  db.exec(`INSERT INTO worktrees (id, run_id, kind, path, branch, base_commit, state, created_at, setup_pending) VALUES ('w', NULL, 'build', '/w', 'b', 'c', 'ready', 1, 1)`);
  migrate(plainConnection(db), PROJECT_MIGRATIONS);
  const columns = db.prepare('PRAGMA table_info(worktrees)').all().map((c) => c.name);
  expect(columns).not.toContain('setup_pending');
  expect(db.prepare('SELECT id, kind, path, branch, base_commit AS base, state, created_at AS at FROM worktrees').all())
    .toEqual([{ id: 'w', kind: 'build', path: '/w', branch: 'b', base: 'c', state: 'ready', at: 1 }]);
  expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
});

test('061 keeps one event per occurrence and independently scheduled receipts per destination', ({ onTestFinished }) => {
  const db = migratedProjectDb(PROJECT_MIGRATIONS.slice(0, 60));
  onTestFinished(() => db.close());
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
  expect(db.prepare('PRAGMA integrity_check').all()).toEqual([{ integrity_check: 'ok' }]);
  expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
  db.exec("DELETE FROM domain_events WHERE event_id = 'e'");
  expect(db.prepare('SELECT 1 FROM event_deliveries').get()).toBeUndefined();
});

describe('062 primary Lead', () => {
  let template: ReturnType<typeof migratedProjectDb>;
  beforeAll(() => {
    template = migratedProjectDb(PROJECT_MIGRATIONS.slice(0, 61));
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

test('migration-063-occurrences restores only open waves and orders repeated checks and waits', ({ onTestFinished }) => {
  const db = migratedProjectDb(PROJECT_MIGRATIONS.slice(0, 62));
  onTestFinished(() => db.close());
  const conn = plainConnection(db);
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
  const latest = 'SELECT commit_id, accepted_order FROM baselines WHERE accepted_order > 0 ORDER BY accepted_order DESC LIMIT 1';
  expect(db.prepare(latest).get()).toEqual({ commit_id: 'a', accepted_order: 7 });
  expect(() => db.exec('UPDATE baselines SET accepted_order = -1')).toThrow(/CHECK/);
  expect(() => db.exec("UPDATE slices SET batch_id = ''")).toThrow(/CHECK/);
  const land = db.prepare("UPDATE milestones SET landing_status = ?, landing_message = 'Result', landing_finished_at = ?");
  for (const status of ['succeeded', 'failed', 'interrupted']) land.run(status, 0);
  expect(() => land.run('unknown', 0)).toThrow(/CHECK/);
  expect(() => land.run('failed', -1)).toThrow(/CHECK/);
  expect(() => land.run('failed', null)).toThrow(/CHECK/);

  for (const [index, sql] of [
    ['baselines_accepted_order', latest],
    ['slices_batch', "SELECT id FROM slices WHERE batch_id = 'batch'"],
    ['slices_batch_origin', 'SELECT batch_id FROM slices WHERE queued_by_session_id IS NULL AND batch_id IS NOT NULL'],
  ] as const) {
    const plan = db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all().map(row => row.detail).join('\n');
    expect(plan).toMatch(new RegExp(`SEARCH \\w+ USING (COVERING )?INDEX ${index}\\b`));
    expect(plan).not.toMatch(/SCAN|TEMP B-TREE|AUTOMATIC/);
  }
  expect(db.prepare('PRAGMA integrity_check').all()).toEqual([{ integrity_check: 'ok' }]);
  expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
});

describe('064 work binding', () => {
  const through064 = PROJECT_MIGRATIONS.slice(0, 64);
  const filter = '{"label":"bug", "mine":true}';
  let dir: string;
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'work-binding-'));
    const db = migratedProjectDb(through064.slice(0, -1));
    try {
      seedProject(db);
      db.prepare('UPDATE project_settings SET github_pr_alerts = 0, github_issue_filter_json = ?').run(filter);
      db.prepare('VACUUM INTO ?').run(join(dir, 'template.db'));
    } finally {
      db.close();
    }
  });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  function project(source: string, key?: string, connection: string | null = null, config = '{}') {
    const path = join(mkdtempSync(join(dir, 'copy-')), 'project.db');
    copyFileSync(join(dir, 'template.db'), path);
    const conn = openConnection(path);
    onTestFinished(() => conn.db.close());
    conn.prepare('UPDATE project_settings SET work_source = ?').run(source);
    if (key) conn.prepare("INSERT INTO project_integrations VALUES ('work', ?, ?, ?, 1)").run(key, connection, config);
    return conn;
  }

  const work = "SELECT integration_key, connection_id, config_json FROM project_integrations WHERE area = 'work'";

  test('migration-064-work-binding moves explicit GitHub over default local and preserves issue settings', () => {
    const conn = project('github', 'relay-local');
    const { db } = conn;
    expect(migrate(conn, through064)).toBe(1);
    expect(migrate(conn, through064)).toBe(0);
    expect(db.prepare(work).all()).toEqual([{ integration_key: 'github', connection_id: null, config_json: '{}' }]);
    expect(db.prepare('SELECT id, github_pr_alerts, github_issue_filter_json FROM project_settings').all())
      .toEqual([{ id: 1, github_pr_alerts: 0, github_issue_filter_json: filter }]);
    expect(() => db.exec("UPDATE project_integrations SET updated_at = 'bad'")).toThrow(/INTEGER/);
    expect(db.prepare(`EXPLAIN QUERY PLAN ${work}`).get()?.detail).toMatch(/SEARCH project_integrations USING INDEX/);
    expect(db.prepare('PRAGMA integrity_check').all()).toEqual([{ integrity_check: 'ok' }]);
    expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
  });

  test.each([
    ['local', undefined, undefined],
    ['jira', undefined, 'jira'],
    ['local', 'jira', 'jira'],
    ['github', 'github', 'github'],
  ] as const)('legacy %s with binding %s keeps the default or saved configuration', (source, key, expected) => {
    const conn = project(source, key, 'saved', '{"scope":1}');
    migrate(conn, through064);
    expect(conn.prepare(work).get()).toEqual(expected && {
      integration_key: expected, connection_id: key ? 'saved' : null, config_json: key ? '{"scope":1}' : '{}',
    });
  });

  test.each([
    ['relay-local', null, '{"scope":1}'],
    ['relay-local', 'saved', '{}'],
    ['jira', null, '{}'],
  ] as const)('a conflicting %s binding (%s, %s) leaves both choices intact', (key, connection, config) => {
    const conn = project('github', key, connection, config);
    expect(() => migrate(conn, through064)).toThrow(/conflicting_work_binding/);
    expect(conn.prepare('SELECT work_source FROM project_settings').get()).toEqual({ work_source: 'github' });
    expect(conn.prepare(work).get()).toEqual({ integration_key: key, connection_id: connection, config_json: config });
    expect(conn.prepare('SELECT max(version) AS version FROM schema_migrations').get()).toEqual({ version: 63 });
  });
});

test('project-065-schema preserves live work and validates indexed standards, owners and settled rounds', () => {
  const db = migratedProjectDb(PROJECT_MIGRATIONS.slice(0, 64));
  onTestFinished(() => db.close());
  seedProject(db);
  db.exec("UPDATE project_settings SET house_rules = ' keep me '");
  expect(migrate(plainConnection(db), PROJECT_MIGRATIONS.slice(0, 65))).toBe(1);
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
  expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
});

test('retire-prose-066 rolls back archive collisions and retires only the final saved rules and setup note', () => {
  const db = migratedProjectDb(PROJECT_MIGRATIONS.slice(0, 65));
  onTestFinished(() => db.close());
  const upgrade = () => migrate(plainConnection(db), PROJECT_MIGRATIONS.slice(0, 66));
  const insert = db.prepare('INSERT INTO standing_consents (key, label, value, created_at) VALUES (?, ?, ?, 1)');
  const records = db.prepare('SELECT key, value, created_at FROM standing_consents ORDER BY key');
  const note = JSON.stringify({ state: 'done', note: '  Keep this\r\nexactly.  ' });
  insert.run('setup:rules', 'Rules', note);
  insert.run('setup:checks', 'Checks', 'untouched');
  db.exec("UPDATE project_settings SET house_rules = 'earlier'");
  for (const key of ['archive:setup:rules', 'archive:house_rules']) {
    insert.run(key, 'Unrelated', 'occupied');
    const before = records.all();
    expect(upgrade).toThrow(/UNIQUE constraint failed: standing_consents.key/);
    expect(records.all()).toEqual(before);
    expect(db.prepare('SELECT house_rules FROM project_settings').get()).toEqual({ house_rules: 'earlier' });
    db.prepare('DELETE FROM standing_consents WHERE key = ?').run(key);
  }

  const final = '  café\r\n'.repeat(1024);
  db.prepare('UPDATE project_settings SET house_rules = ?').run(final);
  expect(upgrade()).toBe(1);
  expect(records.all()).toEqual([
    { key: 'archive:house_rules', value: final, created_at: 0 },
    { key: 'archive:setup:rules', value: note, created_at: 1 },
    { key: 'setup:checks', value: 'untouched', created_at: 1 },
  ]);
  expect(db.prepare("SELECT 1 FROM pragma_table_info('project_settings') WHERE name = 'house_rules'").get()).toBeUndefined();
  expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
});

describe('067 system audit', () => {
  const previous = PROJECT_MIGRATIONS.slice(0, 66);
  const through067 = PROJECT_MIGRATIONS.slice(0, 67);
  const milestone = '{"event":"milestone_completed","mode":"event"}';
  const settings = `SELECT architecture_auto_refresh AS auto, architecture_schedule_json AS notice,
    architecture_schedule_updated_at AS rev FROM project_settings`;

  function fixture(fresh = false) {
    const db = migratedProjectDb(fresh ? [] : previous);
    onTestFinished(() => db.close());
    return plainConnection(db);
  }

  test('fresh and previously disabled projects start manual without a notice', () => {
    for (const fresh of [true, false]) {
      const conn = fixture(fresh);
      if (!fresh) conn.db.exec('UPDATE project_settings SET architecture_auto_refresh=0');
      expect(migrate(conn, through067)).toBe(fresh ? 67 : 1);
      expect(migrate(conn, through067)).toBe(0);
      expect(conn.prepare(settings).get()).toEqual({ auto: 0, notice: null, rev: null });
      expect(conn.prepare("SELECT name, strict FROM pragma_table_list WHERE name GLOB 'architecture_*' ORDER BY name").all())
        .toEqual([{ name: 'architecture_issues', strict: 1 }, { name: 'architecture_run_records', strict: 1 }]);
      expect(conn.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
    }
  });

  test('only active exact milestone choices survive and only obsolete receipts settle', () => {
    const conn = fixture();
    conn.prepare(`UPDATE project_settings SET architecture_enabled=1, architecture_schedule_json=?,
      architecture_schedule_updated_at=7`).run(milestone);
    conn.db.exec(`INSERT INTO domain_events(event_id,kind,schema_version,subject,occurrence,occurred_at,payload_json)
      VALUES ('e','milestone.completed',1,'m','m',1,'{}')`);
    for (const [event, listener, revision, destination] of [
      ['e','audit:milestone_completed',7,'architecture'], ['e','audit:after_merge',7,'architecture'],
      ['e','audit:release_shipped',7,'architecture'], ['e','trigger',1,'architecture'],
      ['e','audit:after_merge',7,'other'],
    ] as const) conn.prepare(`INSERT INTO event_deliveries(event_id,listener,config_revision,destination,due_at)
      VALUES (?,?,?,?,1)`).run(event, listener, revision, destination);
    conn.db.exec(`INSERT INTO domain_events(event_id,kind,schema_version,subject,occurrence,occurred_at,payload_json)
      VALUES ('old','milestone.completed',1,'m','old',1,'{}');
      INSERT INTO event_deliveries(event_id,listener,config_revision,destination,due_at,state,attempts)
      VALUES ('old','audit:milestone_completed',6,'architecture',1,'claimed',1)`);
    migrate(conn, through067);
    expect(conn.prepare(settings).get()).toEqual({ auto: 1, notice: null, rev: 7 });
    expect(conn.prepare(`SELECT listener FROM event_deliveries WHERE state='skipped' AND due_at IS NULL
      AND terminal_at IS NOT NULL AND reason IS NOT NULL ORDER BY listener`).all().map(row => row.listener))
      .toEqual(['audit:after_merge','audit:milestone_completed','audit:release_shipped']);
    expect(conn.prepare("SELECT count(*) AS n FROM event_deliveries WHERE state='pending'").get()).toEqual({ n: 3 });
    expect(conn.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
  });

  test('disabled, dormant, malformed and ambiguous schedules cannot opt in', () => {
    const conn = fixture();
    const update = conn.prepare(`UPDATE project_settings SET architecture_enabled=?, architecture_auto_refresh=?,
      architecture_schedule_json=?, architecture_schedule_updated_at=?`);
    for (const values of [
      [0,1,milestone,1], [1,0,milestone,1], [1,1,milestone,null], [1,1,milestone,-1],
      [1,1,'{',1], [1,1,milestone+'\0',1], [1,1,'{"mode":"event",'+milestone.slice(1),1],
      [1,1,'{"extra":true,'+milestone.slice(1),1], [1,1,'{"mode":"event","event":"after_merge"}',1],
    ] as const) {
      conn.db.exec('SAVEPOINT scenario');
      update.run(...values);
      conn.db.exec(PROJECT_MIGRATIONS[66]!.sql);
      expect(conn.prepare(settings).get()).toMatchObject({ auto: 0, notice: expect.any(String) });
      conn.db.exec('ROLLBACK TO scenario; RELEASE scenario');
    }
  });

  test('archive preserves nullable bytes and any collision rolls the entire upgrade back', () => {
    const conn = fixture();
    const notes = [null, '', 'é\0tail'];
    notes.forEach((note,i) => conn.prepare('INSERT INTO architecture_suppressions VALUES (?,?,?,?,?)').run('a\0'+i,i%2,note,1,2));
    conn.db.exec("INSERT INTO standing_consents(key,label,value,created_at) VALUES ('archive:architecture:suppression:610032','x','x',1)");
    expect(() => migrate(conn, through067)).toThrow(/UNIQUE/);
    expect(conn.prepare('SELECT count(*) AS n FROM architecture_suppressions').get()).toEqual({ n: 3 });
    conn.db.exec("DELETE FROM standing_consents WHERE key='archive:architecture:suppression:610032'");
    migrate(conn, through067);
    const rows = conn.prepare("SELECT value FROM standing_consents WHERE key GLOB 'archive:architecture:suppression:*' ORDER BY key").all();
    expect(rows.map(r => JSON.parse(String(r.value)))).toEqual(notes.map((note,i) => ({
      keyHex: '61003'+i, kept: i%2, noteHex: note === null ? null : Buffer.from(note).toString('hex').toUpperCase(),
      createdAt: 1, updatedAt: 2,
    })));
  });
});

test('fresh and existing databases gain an empty Lead lock on prototypes, once', () => {
  const through068 = PROJECT_MIGRATIONS.slice(0, 68);
  for (const fresh of [true, false]) {
    const db = migratedProjectDb(fresh ? [] : PROJECT_MIGRATIONS.slice(0, 67));
    onTestFinished(() => db.close());
    const conn = plainConnection(db);
    if (!fresh) {
      seedProject(db);
      db.exec("INSERT INTO sessions (id, agent_name, runner_kind, state, created_at, updated_at) VALUES ('s1', 'Pair', 'claude', 'open', 1, 1)");
      db.exec("INSERT INTO worktree_sessions (session_id, created_at) VALUES ('s1', 1)");
    }
    expect(migrate(conn, through068)).toBe(fresh ? 68 : 1);
    expect(migrate(conn, through068)).toBe(0);
    expect(conn.prepare('SELECT locked_for_lead_at FROM worktree_sessions').all())
      .toEqual(fresh ? [] : [{ locked_for_lead_at: null }]);
    expect(conn.prepare("SELECT type FROM pragma_table_info('worktree_sessions') WHERE name = 'locked_for_lead_at'").get()).toEqual({ type: 'INTEGER' });
  }
});

test('070 keeps every saved check, unnamed, and accepts a name that is not blank', () => {
  const db = migratedProjectDb(PROJECT_MIGRATIONS.slice(0, 69));
  db.exec("INSERT INTO project_checks (position, cwd, command) VALUES (0, '.', 'npm run lint'), (1, 'game', 'cargo test')");

  migrate(plainConnection(db), PROJECT_MIGRATIONS);

  expect(readProjectChecks(plainConnection(db))).toEqual([{ cwd: '.', command: 'npm run lint' }, { cwd: 'game', command: 'cargo test' }]);
  expect(() => db.exec("UPDATE project_checks SET name = '  ' WHERE position = 0")).toThrow(/CHECK/);
  db.exec("UPDATE project_checks SET name = 'lint' WHERE position = 0");
  expect(readProjectChecks(plainConnection(db))[0]).toEqual({ cwd: '.', command: 'npm run lint', name: 'lint' });
});
