import { legacyRecipeToConfig, RPC_CATALOG, workflowProblems } from '@relay-v3/contract';
import { mkdtempSync, rmSync } from 'node:fs';
import type { DatabaseSync } from 'node:sqlite';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, onTestFinished, test } from 'vitest';
import { migratedGlobalDb, plainConnection, storeAt } from '../../src/global/fixture';
import { GLOBAL_MIGRATIONS, migrate, openGlobalStore } from '../../src/index';

const readStandards = 'SELECT position, do_text, dont_text FROM engineering_standards WHERE position >= 0 ORDER BY position';
const originalDefaults = [
  [0, 'Keep one source for each fact.', 'Store the same fact twice.'],
  [1, 'Use public interfaces.', 'Reach into module internals.'],
  [2, 'Reuse existing helpers.', 'Copy logic between features.'],
  [3, 'Remove unused files and exports.', 'Leave dead code behind.'],
  [4, 'Page results at the source.', 'Load all rows to count them.'],
].map(([position, do_text, dont_text]) => ({ position, do_text, dont_text }));

const defaults = [
  [0, 'Keep one canonical owner for state, data, events, and implementations; fix root causes at the owner.', 'Bolt parallel copies, duplicate filters, or sticky plasters beside an existing owner.'],
  [1, 'Build features and integrations behind narrow plug-and-play interfaces with pure cores and I/O at the edges.', 'Reach into module internals or leak I/O, provider logic, or wall clocks into core code.'],
  [2, 'Search existing symbols first and reuse or extend shared helpers, queries, and components.', 'Copy-paste logic between features or reinvent existing primitives.'],
  [3, 'Place code in tidy, well-owned folders and delete dead files, exports, flags, and expired shims cleanly.', 'Dump cross-cutting code into misc folders or leave dead code and undated workarounds behind.'],
  [4, 'Index hot queries, push filtering and paging to storage, and bound every loop, queue, cache, and timeout.', 'Query in loops, load full tables to count, add arbitrary caps, or block the hot path.'],
  [5, 'Prefer one clean, uniform rule over special cases, extra modes, or speculative abstractions.', 'Add conditional workarounds, extra flags, or clever overrides for unrequested edge cases.'],
  [6, 'Commit related writes atomically, handle errors explicitly, and clean up timers, handles, and child processes.', 'Swallow errors silently, keep crash-critical state only in memory, or leak background resources.'],
  [7, 'Inject clocks, OS, and I/O in tests and base external parsers on real captured outputs.', 'Use real sleeps, invent fake API payloads, or write brittle tests asserting mocks or styling.'],
].map(([position, do_text, dont_text]) => ({ position, do_text, dont_text }));

/** One host's database at `version`, which a test carries forward with `upgrade`, adding rows as an older program would have. */
function hostAt(version: number): DatabaseSync {
  const db = migratedGlobalDb(GLOBAL_MIGRATIONS.slice(0, version));
  onTestFinished(() => db.close());
  return db;
}

const upgrade = (db: DatabaseSync, version = GLOBAL_MIGRATIONS.length): number => migrate(plainConnection(db), GLOBAL_MIGRATIONS.slice(0, version));

const healthy = (db: DatabaseSync): void => {
  expect(db.prepare('PRAGMA integrity_check').all()).toEqual([{ integrity_check: 'ok' }]);
  expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
};

const plan = (db: DatabaseSync, sql: string): string => db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all().map((row) => String(row['detail'])).join('\n');

const addProject = (db: DatabaseSync, ...ids: string[]): void => {
  for (const id of ids) db.prepare('INSERT INTO projects (id, name, path, position, created_at, title, updated_at) VALUES (?, ?, ?, 0, 1, ?, 1)').run(id, id, `/w/${id}`, id);
};

/** Tries `change`, then migration `version`'s own SQL, against `db` as it stands, and puts `db` back. */
function trial(db: DatabaseSync, version: number, change: () => void, check: () => void): void {
  db.exec('SAVEPOINT trial');
  change();
  db.exec(GLOBAL_MIGRATIONS[version - 1]!.sql);
  check();
  db.exec('ROLLBACK TO trial; RELEASE trial');
}

/** The built-in agent texts migration `version` replaces: whose, the shipped text it matches on and the next one. */
const agentTexts = (version: number): { name: string; next: string; shipped: string }[] =>
  Array.from(
    GLOBAL_MIGRATIONS[version - 1]!.sql.matchAll(/SET instructions = '((?:[^']|'')*)'\s+WHERE name = '(\w+)' AND custom = 0 AND instructions = '((?:[^']|'')*)'/g),
    (match) => ({ name: match[2]!, next: match[1]!.replaceAll("''", "'"), shipped: match[3]!.replaceAll("''", "'") }),
  );

test('an empty global.db migrates once, idempotently, into strict, fully indexed tables and refuses a history it does not hold', () => {
  const replayed = hostAt(0); // every migration in turn, not the copied template
  expect(upgrade(replayed)).toBe(GLOBAL_MIGRATIONS.length);
  expect(upgrade(replayed)).toBe(0);
  healthy(replayed);

  const dir = mkdtempSync(join(tmpdir(), 'relay-global-'));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'global.db');

  const fresh = openGlobalStore(path).conn.db;
  expect(fresh.prepare(readStandards).all()).toEqual(defaults);
  fresh.exec("UPDATE engineering_standards SET do_text = 'Edited' WHERE position = 0; UPDATE settings SET standards_rev = 1");
  fresh.close();
  const { conn } = openGlobalStore(path); // reopening applies nothing and keeps the one settings row
  expect(migrate(conn, GLOBAL_MIGRATIONS)).toBe(0);

  const { db } = conn;
  expect(db.prepare(readStandards).all()).toEqual([{ ...defaults[0], do_text: 'Edited' }, ...defaults.slice(1)]);
  expect(db.prepare('SELECT standards_rev FROM settings').get()).toEqual({ standards_rev: 1 });
  expect(db.prepare(`EXPLAIN QUERY PLAN ${readStandards}`).get()?.['detail']).toMatch(/^SEARCH engineering_standards USING INTEGER PRIMARY KEY/);
  expect(() => db.exec('UPDATE settings SET standards_rev = -1')).toThrow(/CHECK/);
  const insert = db.prepare('INSERT INTO engineering_standards VALUES (?, ?, ?)');
  expect(() => insert.run(-1, 'a', 'b')).toThrow(/CHECK/);
  expect(() => insert.run(8, ' ', 'b')).toThrow(/CHECK/);
  expect(() => insert.run(8, 'a', '')).toThrow(/CHECK/);
  expect(() => insert.run(8, 'a\nb', 'b')).toThrow(/CHECK/);
  expect(() => insert.run(8, 'a', 'é'.repeat(513))).toThrow(/CHECK/);

  expect(db.prepare('SELECT version, name FROM schema_migrations').all()).toEqual([
    { version: 1, name: 'initial' },
    { version: 2, name: 'unified_workflows' },
    { version: 3, name: 'theme_highlight' },
    { version: 4, name: 'subscriptions' },
    { version: 5, name: 'lead_readonly_workspace' },
    { version: 6, name: 'verdict_carries_findings' },
    { version: 7, name: 'drop_agent_read_only' },
    { version: 8, name: 'repair_builtin_agent_roles' },
    { version: 9, name: 'governor_partition' },
    { version: 10, name: 'consolidated_tool_names' },
    { version: 11, name: 'drop_agent_knowledge_packs' },
    { version: 12, name: 'workflow_step_playbooks' },
    { version: 13, name: 'trim_builtin_workflows' },
    { version: 14, name: 'uidesigner_visual_qa' },
    { version: 15, name: 'uidesigner_responsive_preview' },
    { version: 16, name: 'integrations' },
    { version: 17, name: 'retire_coord_workers' },
    { version: 18, name: 'lean_workflows_retire_agents' },
    { version: 19, name: 'retire_midnight_and_highlight' },
    { version: 20, name: 'preview_config' },
    { version: 21, name: 'parallel_reviewers' },
    { version: 22, name: 'subscription_secrets' },
    { version: 23, name: 'trigger_wake_hints' },
    { version: 24, name: 'mcp_servers' },
    { version: 25, name: 'theme_tints_and_accent' },
    { version: 26, name: 'host_access_and_onboarding' },
    { version: 27, name: 'token_usage_ledger' },
    { version: 28, name: 'quota_window_units' },
    { version: 29, name: 'subscription_tool_bridge' },
    { version: 30, name: 'codex_acp_package' },
    { version: 31, name: 'mcp_oauth_granted_at' },
    { version: 32, name: 'notify_high_load' },
    { version: 33, name: 'project_architecture_enabled' },
    { version: 34, name: 'architecture_models' },
    { version: 35, name: 'project_icon' },
    { version: 36, name: 'governor_max_parallel_slices' },
    { version: 37, name: 'revoked_sessions' },
    { version: 38, name: 'architecture_reader_model' },
    { version: 39, name: 'inbox_head' },
    { version: 40, name: 'priority_inbox' },
    { version: 41, name: 'inbox_head_priority_only' },
    { version: 42, name: 'workers' },
    { version: 43, name: 'retire_inbox_types' },
    { version: 44, name: 'worker_paused' },
    { version: 45, name: 'flat_usage_costs' },
    { version: 46, name: 'worker_labels' },
    { version: 47, name: 'worker_ignored_tools' },
    { version: 48, name: 'parallel_models' },
    { version: 49, name: 'optional_step_timeout' },
    { version: 50, name: 'merge_check_flag' },
    { version: 51, name: 'drop_delivery_check_steps' },
    { version: 52, name: 'github_pulls' },
    { version: 53, name: 'github_pull_ownership' },
    { version: 54, name: 'github_webhooks' },
    { version: 55, name: 'pending_handoffs' },
    { version: 56, name: 'github_pulls_active' },
    { version: 57, name: 'github_pulls_linked' },
    { version: 58, name: 'engineering_standards' },
    { version: 59, name: 'default_engineering_standards' },
    { version: 60, name: 'system_audit' },
    { version: 61, name: 'workflow_step_checks' },
  ]);
  // the historical agents table stays, retired from use: a fresh host seeds no rows and the dropped column stays dropped
  expect(db.prepare("SELECT name FROM pragma_table_info('agents') WHERE name = 'read_only'").all()).toEqual([]);
  expect(db.prepare('SELECT name FROM agents').all()).toEqual([]);
  healthy(db);
  const tables = db.prepare("SELECT name, strict FROM pragma_table_list WHERE schema = 'main' AND name NOT LIKE 'sqlite_%' ORDER BY name").all();
  expect(tables).toEqual(
    [
      'agents', 'concurrency_leases', 'engineering_standards', 'github_project_repos', 'github_pulls', 'github_webhooks', 'host_access', 'host_inbox_state', 'inbox_head', 'inbox_head_meta', 'integration_connections', 'mcp_oauth', 'mcp_server_secrets', 'mcp_servers', 'pending_handoffs', 'previews', 'project_mcp_servers', 'projects', 'push_subscriptions', 'revoked_sessions', 'schema_migrations', 'settings',
      'subscription_quota_windows', 'subscription_secrets', 'subscriptions', 'token_usage_daily', 'token_usage_inflight_turns', 'token_usage_watermarks', 'trigger_wake_hints', 'worker_projects', 'workers', 'workflow_step_models', 'workflow_steps', 'workflows',
    ].map((name) => ({ name, strict: 1 })),
  );
  expect(db.prepare('SELECT count(*) AS rows FROM settings').get()).toEqual({ rows: 1 });

  db.exec("INSERT INTO projects (id, name, path, position, created_at, title, updated_at) VALUES ('p-arch', 'Arch', '/tmp/arch', 0, 1, 'Arch', 1)");
  expect(db.prepare("SELECT architecture_enabled AS enabled FROM projects WHERE id = 'p-arch'").get()).toEqual({ enabled: 0 });
  expect(() => db.exec("UPDATE projects SET architecture_enabled = 2 WHERE id = 'p-arch'")).toThrow(/CHECK/);
  db.exec("UPDATE projects SET architecture_enabled = 1 WHERE id = 'p-arch'");
  expect(db.prepare("SELECT architecture_enabled AS enabled FROM projects WHERE id = 'p-arch'").get()).toEqual({ enabled: 1 });
  db.exec("DELETE FROM projects WHERE id = 'p-arch'");

  // Every foreign key leads a non-partial index (or is the primary key), so a parent's delete never scans its children.
  const unindexed = db
    .prepare(
      `SELECT t.name AS tbl, fk."from" AS col FROM pragma_table_list AS t, pragma_foreign_key_list(t.name) AS fk
     WHERE t.schema = 'main' AND NOT EXISTS (
       SELECT 1 FROM pragma_index_list(t.name) AS il, pragma_index_info(il.name) AS ii
       WHERE il.partial = 0 AND ii.seqno = 0 AND ii.name = fk."from")
     AND NOT EXISTS (SELECT 1 FROM pragma_table_info(t.name) AS c WHERE c.name = fk."from" AND c.pk = 1)`,
    )
    .all();
  expect(unindexed).toEqual([]);

  // Forward-only: a history this code does not hold (a renamed migration, or a gap) is refused, not overwritten,
  // and opening such a file closes it again.
  db.prepare("UPDATE schema_migrations SET name = 'renamed' WHERE version = 1").run();
  expect(() => migrate(conn, GLOBAL_MIGRATIONS)).toThrow(/001_renamed/);
  db.prepare('DELETE FROM schema_migrations WHERE version = 1').run();
  expect(() => migrate(conn, GLOBAL_MIGRATIONS)).toThrow(/has migration 002_unified_workflows where this program expects 001_initial/);
  db.close();
  expect(() => openGlobalStore(path)).toThrow(/002_unified_workflows/);
});

test('MCP servers, settings, usage and workers hold their rules on the latest schema', () => {
  const db = migratedGlobalDb();
  onTestFinished(() => db.close());
  addProject(db, 'p1', 'p2');
  const server = (id: string, slug: string, transport: string, url: string | null, command: string | null, auth = 'none') =>
    db
      .prepare('INSERT INTO mcp_servers (id, name, slug, transport, url, command, auth_mode, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, 1, 1)')
      .run(id, id, slug, transport, url, command, auth);
  server('s1', 'docs', 'http', 'https://x.test/mcp', null, 'headers');
  server('s2', 'local', 'stdio', null, 'npx');
  db.exec(`INSERT INTO mcp_server_secrets (server_id, kind, key, secret_blob, secret_hint, created_at, updated_at) VALUES ('s1', 'header', 'Authorization', x'00', '…ab', 1, 1);
  INSERT INTO mcp_oauth (server_id, auth_status, updated_at) VALUES ('s1', 'connected', 1);
  INSERT INTO project_mcp_servers (project_id, server_id, scope, created_at, updated_at) VALUES ('p1', 's1', 'all_agents', 1, 1), ('p1', 's2', 'all_agents', 1, 1)`);
  expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);

  expect(() => server('s3', 'relay', 'stdio', null, 'x')).toThrow(/CHECK/);
  expect(() => server('s3', 'relay-x', 'stdio', null, 'x')).toThrow(/CHECK/);
  expect(() => server('s3', 'a', 'http', 'https://x.test', 'cmd')).toThrow(/CHECK/);
  expect(() => server('s3', 'b', 'stdio', null, 'cmd', 'headers')).toThrow(/CHECK/);
  expect(() => server('s3', 'docs', 'stdio', null, 'cmd')).toThrow(/UNIQUE/);

  db.exec("DELETE FROM mcp_servers WHERE id = 's1'");
  for (const table of ['mcp_server_secrets', 'mcp_oauth']) expect(db.prepare(`SELECT count(*) AS n FROM ${table}`).get()).toEqual({ n: 0 });
  expect(db.prepare('SELECT server_id FROM project_mcp_servers').all()).toEqual([{ server_id: 's2' }]);
  db.exec("DELETE FROM projects WHERE id = 'p1'");
  expect(db.prepare('SELECT count(*) AS n FROM project_mcp_servers').get()).toEqual({ n: 0 });

  expect(db.prepare('SELECT theme, accent, notify_high_load AS highLoad FROM settings').get()).toEqual({ theme: 'original', accent: 'violet', highLoad: 1 });
  db.exec("UPDATE settings SET theme = 'forest', accent = 'silver'");
  expect(db.prepare('SELECT onboarding_dismissed_at AS at FROM host_access').get()).toEqual({ at: null }); // a fresh host still onboards
  db.prepare("INSERT INTO workers (id, name, credential_hash, created_at) VALUES ('w1', 'box', ?, 1)").run('a'.repeat(64));
  const usage = (day: string, role: string) => `INSERT INTO token_usage_daily (day_utc, project_id, subscription_id, runner, role) VALUES ('${day}', 'p2', 's', 'claude', '${role}')`;
  db.exec(usage('2026-12-14', 'lead'));
  for (const sql of [
    "UPDATE settings SET accent = 'pink'", 'UPDATE settings SET notify_high_load = 2', "UPDATE host_access SET listen_mode = 'network'",
    "UPDATE workers SET paused = 2", "UPDATE workers SET labels_json = 'xcode'", "UPDATE workers SET ignored_tools_json = 'claude'",
    usage('2026-1-1', 'lead'), usage('2026-12-14', 'qa'),
  ]) expect(() => db.exec(sql), sql).toThrow(/CHECK/);
  expect(() => db.exec("INSERT INTO token_usage_inflight_turns (project_id, turn_id) VALUES ('nope', 1)")).toThrow(/FOREIGN KEY/);

  expect(plan(db, "DELETE FROM worker_projects WHERE project_id = 'p2'")).toContain('worker_projects_project');
  expect(plan(db, "SELECT id FROM workers WHERE credential_hash = 'x'")).toContain('(credential_hash=?)');
  expect(plan(db, "DELETE FROM host_inbox_state WHERE project_id = 'p2'")).toContain('host_inbox_state_project');
  expect(plan(db, "SELECT config_json FROM previews WHERE project_id = 'p2'")).toMatch(/^SEARCH previews USING (INDEX sqlite_autoindex_previews_1|PRIMARY KEY)/);
  expect(plan(db, "SELECT env_key, secret_hint, updated_at FROM subscription_secrets WHERE subscription_id = 'claude'")).toMatch(/^SEARCH subscription_secrets USING (INDEX sqlite_autoindex_subscription_secrets_1|PRIMARY KEY)/);
  healthy(db);
});

test('pull requests, webhooks and handoffs hold their rules and read by index on the latest schema', () => {
  const db = migratedGlobalDb();
  onTestFinished(() => db.close());
  addProject(db, 'p');
  const pull = (kind: string | null, local: string | null, summary = '{}') =>
    db.prepare("INSERT INTO github_pulls (project_id, repo, pr_number, pr_kind, local_id, title, url, branch, summary_json) VALUES ('p', 'o/r', 1, ?, ?, 't', 'u', 'b', ?)").run(kind, local, summary);
  expect(() => pull('other', 's')).toThrow(/CHECK/);
  expect(() => pull('slice', 's', 'not json')).toThrow(/CHECK/);
  expect(() => pull('slice', null)).toThrow(/CHECK/); // linked as a pair or not at all
  expect(() => pull(null, 's')).toThrow(/CHECK/);
  pull(null, null);
  expect(() => pull('milestone', 'm')).toThrow(/UNIQUE|PRIMARY/);
  expect(plan(db, 'SELECT project_id, repo, pr_number, failures FROM github_pulls WHERE resolved_at IS NULL AND next_at <= 5 ORDER BY next_at, project_id, pr_number LIMIT 10'))
    .toMatch(/USING INDEX github_pulls_due.*$/);

  expect(() => db.exec("UPDATE host_access SET public_url = 'http://x.example.com'")).toThrow(/CHECK/);
  db.exec("UPDATE host_access SET public_url = 'https://x.example.com'");

  const insert = (repo: string, state: string, hookId: number | null, secret: Uint8Array | null, version: number | null, next = 0) =>
    db
      .prepare(`INSERT INTO github_webhooks (repo, state, hook_id, hook_url, secret_blob, secret_key_version, next_sync_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, 1)`)
      .run(repo, state, hookId, hookId === null ? null : 'https://api.github.com/h', secret, version, next);
  const secret = new Uint8Array([1, 2]);
  expect(() => insert('o/a', 'odd', null, null, null)).toThrow(/CHECK/);
  expect(() => insert('o/a', 'pending', 1, secret, 1)).not.toThrow();
  expect(() => insert('o/b', 'pending', null, secret, null)).toThrow(/CHECK/);
  expect(() => insert('o/b', 'verified', null, secret, 1)).toThrow(/CHECK/);
  expect(() => insert('o/b', 'registered', 2, null, null)).toThrow(/CHECK/);
  expect(() => insert('o/b', 'verified', 1, secret, 1)).toThrow(/UNIQUE/);
  insert('o/b', 'verified', 2, secret, 1, 5);
  insert('o/c', 'pending', null, null, null);
  expect(plan(db, "SELECT repo FROM github_webhooks WHERE state <> 'removed' AND next_sync_at <= 9 ORDER BY next_sync_at, repo")).toContain('github_webhooks_due');
  expect(plan(db, "SELECT repo FROM github_webhooks WHERE state = 'verified'")).toContain('github_webhooks_verified');
  expect(plan(db, 'SELECT repo FROM github_webhooks WHERE hook_id = 2')).toContain('github_webhooks_hook');

  db.exec("INSERT INTO previews (project_id, state) VALUES ('p', 'failed'); INSERT INTO trigger_wake_hints (project_id, has_preview_trigger) VALUES ('p', 1)");
  const enqueue = db.prepare('INSERT INTO pending_handoffs (project_id, occurred_at, detail, due_at) VALUES (?, 1, ?, 1)');
  expect(() => enqueue.run('missing', 'failed')).toThrow(/FOREIGN KEY/);
  expect(() => enqueue.run('p', 'é'.repeat(1025))).toThrow(/CHECK/);
  const first = enqueue.run('p', 'failed').lastInsertRowid;
  expect(() => db.exec("UPDATE pending_handoffs SET detail = 'changed'")).toThrow(/immutable/);
  db.exec('DELETE FROM pending_handoffs');
  const second = enqueue.run('p', 'failed').lastInsertRowid;
  expect(second).toBeGreaterThan(first);
  const stamp = db.prepare('UPDATE previews SET failure_occurrence = ?');
  stamp.run(second);
  expect(() => stamp.run(first)).toThrow(/cannot decrease/);

  expect(() => db.exec('UPDATE github_pulls SET sync_due_at = 1')).toThrow(/CHECK/);
  db.exec('UPDATE github_pulls SET sync_generation = 1, sync_due_at = 1');
  expect(() => db.exec('UPDATE trigger_wake_hints SET child_generation = 1, unclean_since = 1')).toThrow(/CHECK/);
  db.exec('UPDATE trigger_wake_hints SET next_schedule_at = 2, child_generation = 1, unclean_since = 1');
  expect(() => db.exec('UPDATE trigger_wake_hints SET child_generation = NULL')).toThrow(/CHECK/);
  const indexed = (index: string, sql: string) => {
    expect(plan(db, `${sql} LIMIT 10`)).toMatch(new RegExp(`^SEARCH .* USING (COVERING )?INDEX ${index} .*$`));
  };
  indexed('pending_handoffs_project', "SELECT sequence, detail FROM pending_handoffs WHERE project_id = 'p' AND sequence > 0 ORDER BY sequence");
  indexed('pending_handoffs_due', 'SELECT project_id FROM pending_handoffs WHERE due_at <= 5 ORDER BY due_at, project_id, sequence');
  indexed('github_pulls_sync_due', 'SELECT project_id, pr_number, sync_generation FROM github_pulls WHERE sync_due_at <= 5 ORDER BY sync_due_at, project_id, pr_number');
  indexed('trigger_wake_unclean', 'SELECT project_id FROM trigger_wake_hints WHERE unclean_since <= 5 ORDER BY unclean_since, project_id');
  healthy(db);
  db.exec("DELETE FROM projects WHERE id = 'p'");
  for (const table of ['github_pulls', 'pending_handoffs']) expect(db.prepare(`SELECT count(*) AS n FROM ${table}`).get()).toEqual({ n: 0 });
});

test('001–017 carry agents and settings over, giving shipped text its next version and keeping owner text', () => {
  const db = hostAt(1);
  db.exec(`INSERT INTO agents (name, role, instructions, updated_at) VALUES ('Coder', 'Builds features', 'My Coder.', 10), ('Lead', 'lead', 'Plan.', 10);
    INSERT INTO model_pools (tier, position, entry) VALUES ('fast', 0, 'claude/haiku');
    UPDATE settings SET effort_deep = 'high', theme = 'carbon'`);

  expect(upgrade(db, 3)).toBe(2);
  // read as stored: the settings store reads columns later migrations add
  expect(db.prepare('SELECT theme, highlight, lead_default_runner, spill_watermark_percent FROM settings').get()).toEqual({
    theme: 'carbon', highlight: 'tint', lead_default_runner: null, spill_watermark_percent: 80,
  });
  expect(db.prepare("SELECT name FROM sqlite_schema WHERE name = 'model_pools'").all()).toEqual([]);

  // an old verdict paragraph and an old tool name, each in a built-in agent and in a custom one
  const verdict = `Review.

End the way your task says. A check Relay gave you ends with one call of verdict, whose only argument is the verdict:
"approve", "approve_with_fixes", "changes_needed" or "needs_decision". Each point, with its file and line, goes in your
reply, not in verdict. Any other task a coordinator gave you is reported once with report_done (points in its summary),
even when you could not do it.`;
  const report = 'Save reports with write_report and end.';
  const insert = db.prepare('INSERT INTO agents (name, role, instructions, tools_json, custom, updated_at) VALUES (?, ?, ?, ?, ?, 10)');
  insert.run('Reviewer', 'reviewer', verdict, '["read"]', 0);
  insert.run('Helper', 'Helps out', verdict, '[]', 1);
  insert.run('Writer', 'writer', report, '[]', 0);
  insert.run('Scribe', 'writer', report, '[]', 1);

  upgrade(db, 5); // the built-in Lead turns read-only, and nobody else
  expect(db.prepare('SELECT name FROM agents WHERE read_only = 1').all()).toEqual([{ name: 'Lead' }]);
  upgrade(db, 11); // the two columns go; every row, its tools and the name index stay
  expect(db.prepare("SELECT name FROM pragma_table_info('agents') WHERE name IN ('read_only', 'knowledge_packs_json')").all()).toEqual([]);
  expect(db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'agents_name_lower'").all()).toEqual([{ name: 'agents_name_lower' }]);
  expect(db.prepare('SELECT name, role, tools_json AS tools, custom FROM agents ORDER BY name').all()).toEqual([
    { name: 'Coder', role: 'coder', tools: '[]', custom: 0 }, // a built-in is back on its shipped role
    { name: 'Helper', role: 'Helps out', tools: '[]', custom: 1 },
    { name: 'Lead', role: 'lead', tools: '[]', custom: 0 },
    { name: 'Reviewer', role: 'reviewer', tools: '["read"]', custom: 0 },
    { name: 'Scribe', role: 'writer', tools: '[]', custom: 1 },
    { name: 'Writer', role: 'writer', tools: '[]', custom: 0 },
  ]);
  const text = (name: string) => db.prepare('SELECT instructions FROM agents WHERE name = ?').get(name)?.['instructions'];
  expect(text('Reviewer')).toBe(`Review.

End the way your task says. A check Relay gave you ends with one call of verdict: the verdict ("approve",
"approve_with_fixes", "changes_needed" or "needs_decision"), a short summary, each finding (text, file, line, severity)
and your ruling on each acceptance check (checkId, met, reason). Any other task a coordinator gave you is reported once with report_done (points in its summary),
even when you could not do it.`);
  expect(text('Writer')).toBe('Save reports with artifact "write_report" and end.');
  expect([text('Coder'), text('Helper'), text('Scribe')]).toEqual(['My Coder.', verdict, report]);

  // 014, 015 and 017: a shipped text moves on; the same text in a custom agent, or with an owner's line added, does not
  for (const version of [14, 15, 17]) {
    upgrade(db, version - 1);
    const texts = agentTexts(version);
    expect(texts.map(({ name }) => name).sort()).toEqual(version === 17 ? ['Architect', 'Coder', 'Lead', 'Researcher', 'Reviewer', 'Security', 'UIDesigner', 'Writer'] : ['UIDesigner']);
    for (const { name, shipped, next } of texts) {
      for (const [custom, before, after] of [[0, shipped, next], [1, shipped, shipped], [0, `${shipped}\nAlways use teal.`, `${shipped}\nAlways use teal.`]] as const) {
        trial(db, version, () => {
          db.exec('DELETE FROM agents');
          insert.run(name, 'x', before, '[]', custom);
        }, () => expect(text(name), `${version} ${name}`).toBe(after));
      }
    }
  }
  healthy(db);
});

test('012–018 retire unused built-in workflows, keeping every customisation and owner-written instruction', () => {
  const db = hostAt(11);
  db.exec(`INSERT INTO workflows (id, slug, title, kind, built_in, updated_at) VALUES
  ('w-ui', 'ui_design', 'UI Design', 'thinking', 1, 1), ('w-spike', 'spike', 'Spike', 'thinking', 1, 1),
  ('w-feature', 'feature', 'Feature', 'delivery', 1, 1), ('w-mine', 'notes', 'Notes', 'thinking', 0, 1)`);
  db.exec(`INSERT INTO workflow_steps (workflow_id, position, step_name, step_type, role, timeout_ms) VALUES
  ('w-ui', 0, 'design', 'agent', 'ui-designer', 1), ('w-spike', 0, 'work', 'agent', 'researcher', 1),
  ('w-spike', 1, 'report', 'agent', 'researcher', 1), ('w-feature', 0, 'build', 'agent', 'coder', 1),
  ('w-mine', 0, 'design', 'agent', 'architect', 1)`);

  expect(upgrade(db, 12)).toBe(1); // only the built-in thinking steps take their template outputs
  expect(db.prepare('SELECT workflow_id, step_name, brief, output FROM workflow_steps ORDER BY workflow_id, position').all()).toEqual([
    { workflow_id: 'w-feature', step_name: 'build', brief: null, output: null },
    { workflow_id: 'w-mine', step_name: 'design', brief: null, output: null },
    { workflow_id: 'w-spike', step_name: 'work', brief: null, output: 'code' },
    { workflow_id: 'w-spike', step_name: 'report', brief: null, output: 'report' },
    { workflow_id: 'w-ui', step_name: 'design', brief: null, output: 'design' },
  ]);

  // 013 keeps a customised spike, unlocked: each owner change is tried against the migration's own SQL
  db.exec('DELETE FROM workflows');
  addProject(db, 'p1');
  db.exec(`INSERT INTO workflows (id, slug, title, kind, uses_worktree, built_in, updated_at) VALUES ('w-spike', 'spike', 'Spike', 'thinking', 1, 1, 1)`);
  db.exec(`INSERT INTO workflow_steps (workflow_id, position, step_name, step_type, role, max_retries, timeout_ms, idle_timeout_ms, output) VALUES
  ('w-spike', 0, 'work', 'agent', 'researcher', 1, 5400000, 900000, 'code'), ('w-spike', 1, 'report', 'agent', 'researcher', 1, 1800000, 600000, 'report')`);
  for (const [name, change] of [
    ['a project override', "INSERT INTO workflows (id, project_id, slug, title, kind, built_in, updated_at) VALUES ('w-over', 'p1', 'spike', 'Spike', 'thinking', 0, 1)"],
    ['an edited step brief', "UPDATE workflow_steps SET brief = 'Be brief.' WHERE step_name = 'report'"],
    ['an edited step role', "UPDATE workflow_steps SET role = 'coder' WHERE step_name = 'work'"],
    ['an edited step output', "UPDATE workflow_steps SET output = 'report' WHERE step_name = 'work'"],
    ['a disabled step', "UPDATE workflow_steps SET enabled = 0 WHERE step_name = 'work'"],
    ['an added step', "INSERT INTO workflow_steps (workflow_id, position, step_name, step_type, role, timeout_ms) VALUES ('w-spike', 2, 'extra', 'agent', 'coder', 1)"],
  ] as const) {
    trial(db, 13, () => db.exec(change), () => expect(db.prepare("SELECT built_in FROM workflows WHERE id = 'w-spike'").get(), name).toEqual({ built_in: 0 }));
  }
  // ... while untouched built-ins go, with their steps and auto-seeded models
  db.exec(`INSERT INTO workflows (id, slug, title, kind, uses_worktree, built_in, updated_at) VALUES ('w-audit', 'security_audit', 'Security Audit', 'thinking', 0, 1, 1),
    ('w-research', 'research', 'Research', 'thinking', 0, 1, 1), ('w-mine', 'notes', 'Notes', 'thinking', 0, 0, 1);
    INSERT INTO workflow_steps (workflow_id, position, step_name, step_type, role, max_retries, timeout_ms, idle_timeout_ms, output) VALUES
    ('w-audit', 0, 'audit', 'agent', 'security', 1, 2700000, 600000, 'report'),
    ('w-research', 0, 'investigate', 'agent', 'researcher', 1, 1800000, 600000, 'report'), ('w-mine', 0, 'notes', 'agent', 'researcher', 1, 1, 1, NULL);
    INSERT INTO workflow_step_models (step_id, position, runner, model) SELECT id, 0, 'claude', 'opus' FROM workflow_steps`);
  expect(upgrade(db, 13)).toBe(1);
  expect(db.prepare('SELECT slug, built_in FROM workflows ORDER BY slug').all()).toEqual([{ slug: 'notes', built_in: 0 }, { slug: 'research', built_in: 1 }]);
  for (const table of ['workflow_steps', 'workflow_step_models']) expect(db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get()).toEqual({ n: 2 });

  // 018 keeps owner-written agent instructions as step briefs, backfills built-in briefs and drops the disabled dead steps
  db.exec('DELETE FROM workflows');
  upgrade(db, 17);
  const unedited = agentTexts(17).find(({ name }) => name === 'Reviewer')!.next;
  const insertAgent = db.prepare('INSERT INTO agents (name, role, instructions, custom, updated_at) VALUES (?, ?, ?, ?, 1)');
  insertAgent.run('Coder', 'coder', '  My Coder rules.\n', 0); // a built-in the owner rewrote
  insertAgent.run('Reviewer', 'reviewer', unedited, 0); // a built-in left as 017 shipped it: nothing to keep
  insertAgent.run('Researcher', 'researcher', `\n${'x'.repeat(5000)}`, 0);
  insertAgent.run('Architect', 'architect', ' \n\t', 0); // blank: nothing to keep
  insertAgent.run('Scribe', 'writer', 'Write notes warmly.', 1);
  insertAgent.run('Stylist', 'ui-designer', 'Use teal.', 1);

  db.exec(`INSERT INTO workflows (id, slug, title, kind, uses_worktree, on_failure, built_in, updated_at) VALUES
  ('feature', 'feature', 'Feature', 'delivery', 1, 'repair_then_replan', 1, 1), ('bugfix', 'bugfix', 'Bug fix', 'delivery', 1, 'repair_then_replan', 1, 1),
  ('release', 'release', 'Release', 'release', 0, 'pause_owner', 1, 1), ('research', 'research', 'Research', 'thinking', 0, 'pause_owner', 1, 1),
  ('architecture', 'architecture', 'Architecture', 'thinking', 0, 'pause_owner', 1, 1), ('mine', 'mine', 'Mine', 'delivery', 1, 'repair_only', 0, 1)`);
  db.exec(`INSERT INTO workflow_steps (workflow_id, position, step_name, step_type, role, adapter, enabled, timeout_ms, brief, output) VALUES
  ('feature', 0, 'build', 'agent', 'coder', NULL, 1, 1, NULL, NULL), ('feature', 1, 'test', 'command', NULL, 'project-check', 1, 1, NULL, NULL),
  ('feature', 2, 'review', 'review', 'reviewer', NULL, 1, 1, NULL, NULL), ('feature', 3, 'repair', 'repair', 'coder', NULL, 1, 1, 'Own repair.', NULL),
  ('feature', 4, 'knowledge', 'agent', 'writer', NULL, 0, 1, NULL, NULL), ('feature', 5, 'human_gate', 'gate', NULL, 'owner-gate', 0, 1, NULL, NULL),
  ('feature', 6, 'merge', 'merge', NULL, 'merge-queue', 1, 1, NULL, NULL),
  ('bugfix', 0, 'build', 'agent', 'coder', NULL, 1, 1, NULL, NULL), ('bugfix', 1, 'test', 'command', NULL, 'project-check', 1, 1, NULL, NULL),
  ('bugfix', 2, 'repair', 'repair', 'coder', NULL, 1, 1, NULL, NULL), ('bugfix', 3, 'knowledge', 'agent', 'writer', NULL, 1, 1, NULL, NULL),
  ('bugfix', 4, 'merge', 'merge', NULL, 'merge-queue', 1, 1, NULL, NULL),
  ('release', 0, 'release_notes', 'agent', 'writer', NULL, 1, 1, NULL, NULL), ('release', 1, 'post_release_verify', 'command', NULL, 'post-release-check', 0, 1, NULL, NULL),
  ('release', 2, 'release_gate', 'gate', NULL, 'release-gate', 1, 1, NULL, NULL), ('release', 3, 'publish', 'command', NULL, 'release-publish', 1, 1, NULL, NULL),
  ('research', 0, 'investigate', 'agent', 'researcher', NULL, 1, 1, NULL, 'report'), ('architecture', 0, 'design', 'agent', 'architect', NULL, 1, 1, NULL, 'report'),
  ('mine', 0, 'build', 'agent', 'STYLIST', NULL, 1, 1, NULL, NULL), ('mine', 1, 'test', 'command', NULL, 'project-check', 1, 1, NULL, NULL),
  ('mine', 2, 'repair', 'repair', 'coder', NULL, 1, 1, NULL, NULL), ('mine', 3, 'knowledge', 'agent', 'writer', NULL, 0, 1, NULL, NULL),
  ('mine', 4, 'merge', 'merge', NULL, 'merge-queue', 1, 1, NULL, NULL)`);
  db.exec("INSERT INTO workflow_step_models (step_id, position, runner, model) SELECT id, 0, 'claude', 'opus' FROM workflow_steps WHERE step_name = 'knowledge' AND workflow_id = 'feature'");
  const before = db.prepare('SELECT name, role, instructions, custom, updated_at FROM agents ORDER BY name').all();

  expect(upgrade(db, 18)).toBe(1);

  const steps = db.prepare('SELECT workflow_id AS wf, position, step_name AS step, brief FROM workflow_steps ORDER BY workflow_id, position').all() as
    { wf: string; position: number; step: string; brief: string | null }[];
  const brief = (wf: string, step: string): string | null => steps.find((row) => row.wf === wf && row.step === step)!.brief;
  expect(brief('feature', 'build')).toBe('My Coder rules.'); // owner's rewrite wins over the template brief, trimmed
  expect(brief('feature', 'review')).toMatch(/^Read the whole diff/); // an unedited built-in agent keeps nothing: the template's brief
  expect(brief('feature', 'repair')).toBe('Own repair.'); // a brief already there is never replaced
  expect(brief('bugfix', 'repair')).toBe('My Coder rules.');
  expect(brief('research', 'investigate')).toBe('x'.repeat(4000));
  expect(brief('architecture', 'design')).toMatch(/^Never write implementation code/); // a blank rewrite keeps nothing
  expect(brief('release', 'release_notes')).toBe('Write notes warmly.'); // a custom agent's text, found by role
  expect(brief('mine', 'build')).toBe('Use teal.'); // ... or by name, in a workflow that is not built in
  expect(brief('mine', 'repair')).toBe('My Coder rules.');
  expect(brief('feature', 'test')).toBeNull();

  // the untouched disabled dead steps go; an owner-enabled one and any outside the built-ins stay; positions stay 0..N-1
  const names = (wf: string): string[] => steps.filter((row) => row.wf === wf).map((row) => `${row.position}:${row.step}`);
  expect(names('feature')).toEqual(['0:build', '1:test', '2:review', '3:repair', '4:human_gate', '5:merge']);
  expect(names('bugfix')).toEqual(['0:build', '1:test', '2:repair', '3:knowledge', '4:merge']);
  expect(names('release')).toEqual(['0:release_notes', '1:release_gate', '2:publish']);
  expect(names('mine')).toEqual(['0:build', '1:test', '2:repair', '3:knowledge', '4:merge']);
  expect(db.prepare('SELECT COUNT(*) AS n FROM workflow_step_models').get()).toEqual({ n: 0 });

  // the agents table is history: untouched
  expect(db.prepare('SELECT name, role, instructions, custom, updated_at FROM agents ORDER BY name').all()).toEqual(before);
  upgrade(db);
  healthy(db);
  for (const { workflow } of storeAt(db, { now: 1 }).workflows.list()) expect(workflowProblems(workflow)).toEqual([]);
});

test('003–061 carry AI accounts, themes, previews, sign-ins and spending over on one populated host', () => {
  const db = hostAt(3);
  db.exec(`INSERT INTO usage_limits (id, runner, label, signed_in, used_percent, resets_at, polled_at) VALUES
  ('s-old', 'claude', 'Weekly limit', 0, 10, 100, 1000),
  ('claude:Weekly limit', 'claude', 'Weekly limit', 1, 60, 9000, 2000),
  ('claude:Claude & GPT · 5-hour limit', 'claude', ' Claude & GPT · 5-hour limit', 1, 30, NULL, 1500),
  ('codex:', 'codex', '', 0, NULL, NULL, NULL)`);
  expect(upgrade(db, 4)).toBe(1);
  // read as stored: the subscriptions store queries `subscription_secrets` added in 022
  expect(db.prepare(`SELECT id, label, provider_key AS providerKey, status, launch_command AS command, launch_args_json AS argsJson,
  signed_in AS signedIn, sign_in_command AS signInCommand, version_package_name AS packageName, version_update_kind AS updateKind
  FROM subscriptions ORDER BY id`).all()).toEqual([
    {
      id: 'claude', label: 'Claude Code', providerKey: 'claude', status: 'ready', command: 'npx',
      argsJson: '["-y","@agentclientprotocol/claude-agent-acp"]', signedIn: 1, signInCommand: 'claude',
      packageName: '@agentclientprotocol/claude-agent-acp', updateKind: 'npm',
    },
    {
      id: 'codex', label: 'Codex', providerKey: 'codex', status: 'ready', command: 'npx',
      argsJson: '["-y","@zed-industries/codex-acp"]', signedIn: 0, signInCommand: 'codex login',
      packageName: '@zed-industries/codex-acp', updateKind: 'npm',
    },
  ]);
  expect(db.prepare(`SELECT subscription_id AS subscriptionId, window_key AS id, label, scope, used_percent AS usedPercent,
  resets_at AS resetsAt, polled_at AS polledAt FROM subscription_quota_windows ORDER BY subscription_id, label, window_key`).all()).toEqual([
    { subscriptionId: 'claude', id: 'Claude & GPT · 5-hour limit', label: 'Claude & GPT · 5-hour limit', scope: 'Claude & GPT', usedPercent: 30, resetsAt: null, polledAt: 1500 },
    { subscriptionId: 'claude', id: 'Weekly limit', label: 'Weekly limit', scope: null, usedPercent: 60, resetsAt: 9000, polledAt: 2000 },
  ]);
  expect(db.prepare("SELECT name FROM sqlite_schema WHERE name = 'usage_limits'").all()).toEqual([]);

  upgrade(db, 18); // a retired theme goes back to the original; one that stays is kept
  trial(db, 19, () => db.exec("UPDATE settings SET theme = 'graphite'"), () => expect(db.prepare('SELECT theme FROM settings').get()).toEqual({ theme: 'graphite' }));
  db.exec("UPDATE settings SET theme = 'midnight', highlight = 'teal'");
  upgrade(db, 19);
  expect(db.prepare('SELECT theme FROM settings').get()).toEqual({ theme: 'original' });
  expect(db.prepare("SELECT name FROM pragma_table_info('settings') WHERE name = 'highlight'").all()).toEqual([]);

  const recipes: [string, string | null][] = [
    ['dev', 'npm run dev'], ['stack', 'docker compose up'], ['file', 'compose.yaml'], ['dash', 'docker-compose up -d'], ['none', null], ['blank', ''], ['spaces', '   '],
  ];
  for (const [id, recipe] of recipes) {
    addProject(db, id);
    db.prepare('INSERT INTO previews (project_id, recipe) VALUES (?, ?)').run(id, recipe);
  }
  expect(upgrade(db, 20)).toBe(1);

  const rows = db.prepare('SELECT project_id AS id, recipe, config_json AS configJson FROM previews ORDER BY project_id').all() as { id: string; recipe: string | null; configJson: string | null }[];
  expect(rows.map(({ id, recipe, configJson }) => [id, recipe, configJson === null ? null : JSON.parse(configJson)])).toEqual([
    ['blank', '', null],
    ['dash', 'docker-compose up -d', { kind: 'web-compose', composeFile: 'docker-compose.yml', devBridge: false }],
    ['dev', 'npm run dev', { kind: 'web-process', services: [{ name: 'web', command: 'npm run dev', port: 'auto', entry: true }], devBridge: false }],
    ['file', 'compose.yaml', { kind: 'web-compose', composeFile: 'compose.yaml', devBridge: false }],
    ['none', null, null],
    ['spaces', '   ', null],
    ['stack', 'docker compose up', { kind: 'web-compose', composeFile: 'docker-compose.yml', devBridge: false }],
  ]);
  // what SQL wrote is what the contract's own reading of the recipe gives
  for (const { id, recipe, configJson } of rows) if (configJson !== null) expect(JSON.parse(configJson), id).toEqual(legacyRecipeToConfig(recipe ?? ''));

  // 022 refreshes untouched built-in sign-in commands; 030 repoints Codex adapters, pinned or not, clearing their stale version probe
  const account = db.prepare(`INSERT INTO subscriptions (id, label, provider_key, launch_command, launch_args_json, sign_in_command, version_package_name, version_available, version_trying, version_note_json)
    VALUES (?, ?, ?, 'npx', ?, ?, ?, '0.17.0', '0.17.0', '{"note":"x"}')`);
  account.run('agy', 'Antigravity', 'agy', '[]', 'agy', null);
  account.run('claude-work', 'Claude Work', 'claude', '["-y","@agentclientprotocol/claude-agent-acp"]', 'claude --profile work', '@agentclientprotocol/claude-agent-acp');
  account.run('codex-pinned', 'Pinned', 'codex', '["-y","@zed-industries/codex-acp@0.16.0","--flag"]', 'codex login', '@zed-industries/codex-acp');
  upgrade(db, 30);
  expect(db.prepare(`SELECT id, sign_in_command AS signIn, launch_args_json AS args, version_package_name AS pkg, version_available AS available,
    version_trying AS trying, version_note_json AS note FROM subscriptions ORDER BY id`).all()).toEqual([
    { id: 'agy', signIn: 'agy acp --login', args: '[]', pkg: null, available: '0.17.0', trying: '0.17.0', note: '{"note":"x"}' },
    { id: 'claude', signIn: 'claude auth login', args: '["-y","@agentclientprotocol/claude-agent-acp"]', pkg: '@agentclientprotocol/claude-agent-acp', available: null, trying: null, note: null },
    { id: 'claude-work', signIn: 'claude --profile work', args: '["-y","@agentclientprotocol/claude-agent-acp"]', pkg: '@agentclientprotocol/claude-agent-acp', available: '0.17.0', trying: '0.17.0', note: '{"note":"x"}' },
    { id: 'codex', signIn: 'codex login --device-auth', args: '["-y","@agentclientprotocol/codex-acp"]', pkg: '@agentclientprotocol/codex-acp', available: null, trying: null, note: null },
    { id: 'codex-pinned', signIn: 'codex login --device-auth', args: '["-y","@agentclientprotocol/codex-acp","--flag"]', pkg: '@agentclientprotocol/codex-acp', available: null, trying: null, note: null },
  ]);

  // 031 takes when access was granted from when the token was obtained, if known
  for (const [id, obtained] of [['a', 1234], ['b', null]] as const) {
    db.prepare("INSERT INTO mcp_servers (id, name, slug, transport, url, auth_mode, created_at, updated_at) VALUES (?, ?, ?, 'http', 'https://mcp.example', 'oauth', 1, 1)").run(id, id, id);
    db.prepare("INSERT INTO mcp_oauth (server_id, auth_status, obtained_at, updated_at) VALUES (?, 'connected', ?, 1)").run(id, obtained);
  }

  // 045 reprices the daily ledger from saved tokens, leaving tokens and unlisted models alone
  upgrade(db, 44);
  db.exec(`INSERT INTO token_usage_daily (day_utc, project_id, subscription_id, runner, model, role, turns, input_tokens, output_tokens,
    cache_read_tokens, cache_write_tokens, cost_usd) VALUES
    ('2026-10-01', 'dev', 's', 'codex', 'gpt-6.3-astra', 'delivery', 1, 1000000, 100000, 10000000, 2000000, 900),
    ('2026-10-01', 'dev', 's', 'claude', 'claude-provider/Claude-Opus-5-5-20261101[1m]', 'lead', 1, 1000000, 0, 0, 0, 900),
    ('2026-10-01', 'dev', 's', 'claude', 'sonnet', 'other', 1, 1000000, 0, 0, 0, 900),
    ('2026-10-01', 'dev', 's', 'claude', 'mystery', 'delivery', 1, 1000000, 0, 0, 0, 5),
    ('2026-10-01', 'dev', 's', 'claude', 'opus', 'playbook', 1, 0, 0, 0, 0, 3)`);
  const tokens = 'SELECT model, turns, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens FROM token_usage_daily ORDER BY model';
  const before = db.prepare(tokens).all();

  upgrade(db);

  expect(db.prepare('SELECT model, round(cost_usd, 9) AS usd FROM token_usage_daily ORDER BY model').all()).toEqual([
    { model: 'claude-provider/Claude-Opus-5-5-20261101[1m]', usd: 4 },
    { model: 'gpt-6.3-astra', usd: 36 }, // 8 input + 4 output + 4 cached read + 20 cache write
    { model: 'mystery', usd: 5 },
    { model: 'opus', usd: 3 },
    { model: 'sonnet', usd: 2 },
  ]);
  expect(db.prepare(tokens).all()).toEqual(before);
  expect(db.prepare('SELECT server_id AS id, granted_at AS grantedAt FROM mcp_oauth ORDER BY server_id').all()).toEqual([{ id: 'a', grantedAt: 1234 }, { id: 'b', grantedAt: null }]);
  expect(db.prepare('SELECT onboarding_dismissed_at AS at FROM host_access').get()).toEqual({ at: expect.any(Number) }); // a host already in use skips onboarding
  expect(db.prepare('SELECT DISTINCT remote_mode AS mode, remote_needs_json AS needs FROM projects').all()).toEqual([{ mode: 'local', needs: '[]' }]);
  healthy(db);
});

test('039–061 carry the Inbox and workers over, dropping only retired alerts and heads in an old shape', () => {
  const db = hostAt(39);
  addProject(db, 'p1', 'current');
  db.exec("INSERT INTO inbox_head_meta (project_id, synced_at, needs_count) VALUES ('p1', 5, 2)");
  const insert = db.prepare(`INSERT INTO inbox_head (project_id, kind, entity_id, bucket, occurrence, occurred_at, title, snoozed_until)
  VALUES ('p1', 'question', ?, ?, '1', 1, 't', ?)`);
  insert.run('a', 'needs_you', null);
  insert.run('b', 'needs_you', 900);
  insert.run('c', 'ready_to_land', null);
  insert.run('d', 'activity', null);

  upgrade(db, 40);
  expect(db.prepare('SELECT entity_id AS id, priority FROM inbox_head ORDER BY id').all()).toEqual([
    { id: 'a', priority: 'high' }, { id: 'b', priority: 'high' }, { id: 'c', priority: 'normal' }, { id: 'd', priority: 'low' },
  ]);
  expect(db.prepare('SELECT needs_count AS needs, high_count AS high FROM inbox_head_meta').all()).toEqual([{ needs: 2, high: null }]);

  // 041 and 043: a head in the current shape stays; one saved before it, or for a retired alert, goes
  const card = (alertKey: string) => JSON.stringify({ badge: 'Question', canDismiss: false, canSnooze: true, alertKey, actions: [{ verb: 'open', label: 'Open' }] });
  const current = db.prepare(`INSERT INTO inbox_head (project_id, kind, entity_id, bucket, priority, occurrence, occurred_at, title, capability_json)
    VALUES ('current', 'question', ?, 'needs_you', ?, '1', 1, 't', ?)`);
  db.exec("INSERT INTO inbox_head_meta (project_id, synced_at, high_count) VALUES ('current', 5, 1)");
  current.run('q', 'high', card('highQuestion'));
  current.run('gone', 'normal', card('normalReply'));
  upgrade(db, 42);
  expect(db.prepare('SELECT entity_id AS id FROM inbox_head ORDER BY id').all()).toEqual([{ id: 'gone' }, { id: 'q' }]);
  expect(db.prepare("SELECT name FROM pragma_table_info('inbox_head') WHERE name = 'bucket'").all()).toEqual([]);
  db.prepare('UPDATE settings SET notify_inbox_json = ?').run(JSON.stringify({ normalReply: true, lowShipped: true, highQuestion: false }));
  db.prepare("INSERT INTO workers (id, name, credential_hash, created_at) VALUES ('w1', 'box', ?, 1)").run('a'.repeat(64));

  upgrade(db);

  const { inboxHead, settings } = storeAt(db, { now: 0 });
  expect(inboxHead.listAll(0)).toMatchObject([{ projectId: 'current', counts: { high: 1 }, items: [{ entityId: 'q', priority: 'high', badge: 'Question' }] }]);
  expect(db.prepare('SELECT entity_id AS id FROM inbox_head').all()).toEqual([{ id: 'q' }]);
  const upgraded = settings.get();
  expect(RPC_CATALOG['global.settings.get'].output.safeParse({ settings: upgraded }).ok).toBe(true);
  expect(upgraded.notifyEvents).toMatchObject({ highQuestion: false, highApproval: true, highSignIn: true });
  expect(upgraded.notifyEvents).not.toHaveProperty('normalReply');
  settings.set({ notify: false });
  expect(JSON.parse((db.prepare('SELECT notify_inbox_json AS json FROM settings').get() as { json: string }).json)).toEqual({ highQuestion: false });
  expect(db.prepare('SELECT paused, labels_json AS labels, ignored_tools_json AS tools FROM workers').all()).toEqual([{ paused: 0, labels: '[]', tools: '[]' }]);
  healthy(db);
});

test('047–061 convert saved workflow steps without losing models, links or order', () => {
  const db = hostAt(47);
  addProject(db, 'p1');
  const workflow = db.prepare("INSERT INTO workflows (id, project_id, slug, title, kind, uses_worktree, on_failure, built_in, updated_at) VALUES (?, ?, ?, ?, ?, 1, 'pause_owner', 0, 1)");
  for (const [id, kind, step, parallel] of [['think', 'thinking', 10, 2], ['ship', 'delivery', 20, 2], ['plain', 'delivery', 30, null]] as const) {
    workflow.run(id, null, id, id, kind);
    db.prepare("INSERT INTO workflow_steps (id, workflow_id, position, step_name, step_type, timeout_ms, parallel_reviewers) VALUES (?, ?, 0, 'review', 'review', 1000, ?)").run(step, id, parallel);
    db.prepare("INSERT INTO workflow_step_models (step_id, position, runner, model, effort) VALUES (?, 0, 'claude', 'opus', 'high')").run(step);
  }
  upgrade(db, 48); // a thinking step's legacy 2 becomes 1; delivery steps keep theirs
  expect(db.prepare('SELECT id, parallel_models AS p FROM workflow_steps ORDER BY id').all()).toEqual([{ id: 10, p: 1 }, { id: 20, p: 2 }, { id: 30, p: null }]);

  // 049 uncaps AI steps and raises short idle limits, leaving command, gate and merge limits
  workflow.run('w', null, 'custom', 'Custom', 'delivery');
  db.exec(`INSERT INTO workflow_steps (id, workflow_id, position, step_name, step_type, timeout_ms, idle_timeout_ms) VALUES
    (40, 'w', 0, 'build', 'agent', 3600000, 600000), (41, 'w', 1, 'review', 'review', 900000, NULL), (42, 'w', 2, 'repair', 'repair', 900000, 1800000),
    (43, 'w', 3, 'test', 'command', 900000, 300000), (44, 'w', 4, 'approve', 'gate', 86400000, NULL), (45, 'w', 5, 'merge', 'merge', 600000, NULL)`);
  upgrade(db, 49);
  expect(db.prepare("SELECT id, timeout_ms AS wall, idle_timeout_ms AS idle FROM workflow_steps WHERE workflow_id = 'w' ORDER BY id").all()).toEqual([
    { id: 40, wall: null, idle: 1_200_000 },
    { id: 41, wall: null, idle: null },
    { id: 42, wall: null, idle: 1_800_000 },
    { id: 43, wall: 900_000, idle: 300_000 },
    { id: 44, wall: 86_400_000, idle: null },
    { id: 45, wall: 600_000, idle: null },
  ]);

  // 050 lifts merge limits to cover the check step and renames clashing custom steps
  for (const id of ['a', 'b', 'c']) workflow.run(id, null, id, id, 'delivery');
  db.exec(`INSERT INTO workflow_steps (id, workflow_id, position, step_name, step_type, adapter, enabled, timeout_ms) VALUES
      (1, 'a', 0, 'test', 'command', 'project-check', 0, 1800000),
      (2, 'a', 1, 'merge', 'merge', 'merge-queue', 1, 600000),
      (3, 'b', 0, 'test', 'command', 'project-check', 1, NULL),
      (4, 'b', 1, 'merge', 'merge', 'merge-queue', 1, 600000),
      (5, 'c', 0, 'check_repair', 'repair', NULL, 1, NULL),
      (6, 'c', 1, 'post_rebase_repair', 'repair', NULL, 1, NULL),
      (7, 'c', 2, 'merge', 'merge', 'merge-queue', 1, 600000);`);
  upgrade(db, 50);
  expect(db.prepare("SELECT id, timeout_ms AS wall FROM workflow_steps WHERE step_type = 'merge' AND workflow_id IN ('a', 'b', 'c') ORDER BY id").all())
    .toEqual([{ id: 2, wall: 1_800_000 }, { id: 4, wall: null }, { id: 7, wall: 1_200_000 }]);

  // 051 drops delivery check steps from host workflows and project overrides, closes positions up and leaves release and thinking alone
  for (const [id, project, slug, kind] of [['d', null, 'd', 'delivery'], ['d-p1', 'p1', 'd', 'delivery'], ['r', null, 'r', 'release'], ['t', null, 't', 'thinking']] as const) workflow.run(id, project, slug, slug, kind);
  db.exec(`INSERT INTO workflow_steps (id, workflow_id, position, step_name, step_type, adapter, enabled) VALUES
    (51, 'd', 0, 'build', 'agent', NULL, 1), (52, 'd', 1, 'test', 'command', 'project-check', 1), (53, 'd', 2, 'merge', 'merge', 'merge-queue', 1),
    (61, 'd-p1', 0, 'test', 'command', 'project-check', 1), (62, 'd-p1', 1, 'build', 'agent', NULL, 1), (63, 'd-p1', 2, 'merge', 'merge', 'merge-queue', 1),
    (71, 'r', 0, 'verify', 'command', 'project-check', 1), (81, 't', 0, 'think', 'agent', NULL, 1), (82, 't', 1, 'check', 'command', 'project-check', 1)`);

  upgrade(db);

  const steps = (id: string) => db.prepare('SELECT position, step_name AS step FROM workflow_steps WHERE workflow_id = ? ORDER BY position').all(id).map((row) => `${row['position']}:${row['step']}`);
  expect([steps('d'), steps('d-p1'), steps('r'), steps('t')]).toEqual([['0:build', '1:merge'], ['0:build', '1:merge'], ['0:verify'], ['0:think', '1:check']]);
  expect(steps('c')).toEqual(['0:check_repair_step', '1:post_rebase_repair_step', '2:merge']);
  expect(db.prepare("SELECT step_id FROM workflow_step_models WHERE effort = 'high' ORDER BY step_id").all()).toEqual([{ step_id: 10 }, { step_id: 20 }, { step_id: 30 }]);
  const { workflows } = storeAt(db, { now: 1 });
  const delivery = [...workflows.list(), ...workflows.list('p1')].map((scoped) => scoped.workflow).filter(({ slug }) => slug === 'd');
  expect(delivery.some(({ id }) => id === 'd-p1')).toBe(true);
  for (const each of delivery) expect(workflowProblems(each)).toEqual([]);
  // 061: a saved check step still runs every check
  const verify = workflows.list().find((scoped) => scoped.workflow.id === 'r')!.workflow.steps[0]!;
  expect([verify.step_name, 'checkNames' in verify]).toEqual(['verify', false]);
  db.exec('UPDATE workflow_steps SET parallel_models = 3 WHERE id = 20');
  for (const change of ['parallel_models = 4', 'timeout_ms = 0', "check_names_json = 'lint'"]) expect(() => db.exec(`UPDATE workflow_steps SET ${change} WHERE id = 20`), change).toThrow(/CHECK/);
  healthy(db);
});

test('052–061 keep pull requests, dismissals, host access and wake state', () => {
  const db = hostAt(52);
  addProject(db, 'p1', 'p2');
  const insert = (project: string, repo: string, n: number, resolvedAt: number | null) =>
    db
      .prepare(`INSERT INTO github_pulls (project_id, repo, pr_number, pr_kind, local_id, title, url, branch, ci_fingerprint, ci_dismissed, next_at, resolved_at)
      VALUES (?, ?, ?, 'slice', 's', 't', 'u', 'b', 'red', 'red', 7, ?)`)
      .run(project, repo, n, resolvedAt);
  insert('p1', 'Owner/Repo', 1, null);
  insert('p1', 'Owner/Repo', 2, 5);
  insert('p2', 'Other/Thing', 3, 5);
  upgrade(db, 53); // repos are lower-cased, and only a project with an unresolved pull request is watched
  expect(db.prepare('SELECT project_id AS p, repo FROM github_project_repos').all()).toEqual([{ p: 'p1', repo: 'owner/repo' }]);
  db.exec(`UPDATE host_access SET preview_domain = 'p.example.com';
    INSERT INTO previews (project_id, state) VALUES ('p1', 'failed'); INSERT INTO trigger_wake_hints (project_id, has_preview_trigger) VALUES ('p1', 1)`);
  const access = db.prepare('SELECT * FROM host_access').get();

  upgrade(db);

  expect(db.prepare(`SELECT project_id AS p, repo, pr_number AS n, pr_kind AS kind, adopted_at AS adopted, ci_dismissed AS d, next_at AS next,
    sync_generation AS sync, sync_due_at AS due FROM github_pulls ORDER BY pr_number`).all()).toEqual([
    { p: 'p1', repo: 'owner/repo', n: 1, kind: 'slice', adopted: null, d: 'red', next: 7, sync: 0, due: null },
    { p: 'p1', repo: 'owner/repo', n: 2, kind: 'slice', adopted: null, d: 'red', next: 7, sync: 0, due: null },
    { p: 'p2', repo: 'other/thing', n: 3, kind: 'slice', adopted: null, d: 'red', next: 7, sync: 0, due: null },
  ]);
  expect(db.prepare('SELECT * FROM host_access').get()).toEqual({ ...access, public_url: null });
  expect(db.prepare('SELECT state, failure_occurrence FROM previews').get()).toEqual({ state: 'failed', failure_occurrence: 0 });
  expect(db.prepare('SELECT has_preview_trigger, child_generation, unclean_since FROM trigger_wake_hints').get())
    .toEqual({ has_preview_trigger: 1, child_generation: null, unclean_since: null });
  healthy(db);
  db.exec("DELETE FROM projects WHERE id = 'p1'");
  expect(db.prepare('SELECT count(*) AS n FROM github_project_repos').get()).toEqual({ n: 0 });
});

test('037–061 keep settings and owner standards and settle on one architecture model', () => {
  const db = hostAt(37);
  db.exec("UPDATE settings SET theme = 'ash', architecture_deep_model_runner = 'claude', architecture_deep_model_model = 'opus'");
  const before = db.prepare('SELECT * FROM settings').get();

  upgrade(db, 58);
  expect(db.prepare(readStandards).all()).toEqual(originalDefaults);

  // 059 replaces only untouched defaults: each owner change is tried against the same host
  for (const change of [
    'UPDATE settings SET standards_rev = 1',
    "UPDATE engineering_standards SET dont_text = dont_text || ' ' WHERE position = 2",
    "INSERT INTO engineering_standards VALUES (5, 'Extra', 'Custom')",
    'DELETE FROM engineering_standards',
  ]) {
    let customized: unknown;
    trial(db, 59, () => {
      db.exec(change);
      customized = db.prepare(readStandards).all();
    }, () => expect(db.prepare(readStandards).all(), change).toEqual(customized));
  }
  upgrade(db, 59);
  expect(db.prepare(readStandards).all()).toEqual(defaults);
  expect(db.prepare('SELECT * FROM settings').get()).toEqual({
    ...before,
    architecture_reader_model_runner: null, architecture_reader_model_model: null,
    architecture_reader_model_effort: null, architecture_reader_model_speed: null,
    notify_inbox_json: '{}',
    local_labels_json: '[]',
    local_ignored_tools_json: '[]',
    standards_rev: 0,
  });

  // 060 promotes the deep model only when it is complete, and drops the retired columns
  const model = `SELECT architecture_model_runner AS runner, architecture_model_model AS model, architecture_model_effort AS effort, architecture_model_speed AS speed FROM settings`;
  for (const [deep, kept] of [[null, { runner: 'general', model: 'old', effort: 'low', speed: 'fast' }], ['new', { runner: 'deep', model: 'new', effort: 'high', speed: null }]] as const) {
    trial(db, 60, () => {
      db.prepare(`UPDATE settings SET architecture_model_runner = 'general', architecture_model_model = 'old', architecture_model_effort = 'low', architecture_model_speed = 'fast',
        architecture_deep_model_runner = 'deep', architecture_deep_model_model = ?, architecture_deep_model_effort = 'high',
        architecture_reader_model_runner = 'reader', architecture_reader_model_model = 'other'`).run(deep);
    }, () => expect(db.prepare(model).get()).toEqual(kept));
  }
  expect(upgrade(db)).toBe(2);
  expect(db.prepare("SELECT name FROM pragma_table_info('settings') WHERE name LIKE 'architecture_%' ORDER BY name").all().map((row) => row['name']))
    .toEqual(['effort', 'model', 'runner', 'speed'].map((field) => `architecture_model_${field}`));
  const { settings } = storeAt(db, { now: 1 });
  const current = settings.get();
  expect(current).toMatchObject({ theme: 'ash', architectureModel: { runner: 'claude', model: 'opus' } });

  const chosen = { runner: 'codex', model: 'gpt-5', effort: 'low', speed: 'fast' } as const;
  settings.set({ architectureModel: chosen });
  settings.set({ notify: false });
  expect(settings.get()).toEqual({ ...current, notify: false, architectureModel: chosen });

  settings.set({ architectureModel: null });
  expect(settings.get()).toEqual({ ...current, notify: false, architectureModel: null });
  healthy(db);
});
