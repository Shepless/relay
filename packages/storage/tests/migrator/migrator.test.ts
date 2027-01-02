import { spawnSync } from 'node:child_process';
import { isId } from '@relay-v3/contract';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { afterEach, expect, test } from 'vitest';
import { plainConnection } from '../../src/global/fixture';
import { migrate, migrateV2ToV3, PROJECT_MIGRATIONS } from '../../src/index';
import type { MigrationReport } from '../../src/migrator/report';
import { parseMigratorArgs } from '../../src/migrator/cli-args';
import { importV2Setup } from '../../src/migrator/import-setup';
import { backfillV2Setup } from '../../src/migrator/index';
import { snapshot, V2_FOUNDATION_DESCRIPTION, V2_PACKS, writeV2Home, writeV2Packs } from '../../src/migrator/fixture';
import { migratedProjectDb } from '../../src/project/fixture';

const NOW = () => 1_000_000;
const roots: string[] = [];

function tempRoot(): string {
  const root = mkdtempSync(join(tmpdir(), 'relay-migrator-'));
  roots.push(root);
  return root;
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function open(path: string): DatabaseSync {
  return new DatabaseSync(path, { readOnly: true });
}

const rows = (db: DatabaseSync, sql: string): unknown[] => db.prepare(sql).all().map((row) => ({ ...row }));

/** Every milestone and slice id with its v2 milestone code, and every row that names one. */
const ROADMAP_IDS = `SELECT 'milestone' AS kind, id, code FROM milestones UNION ALL
  SELECT 'slice', s.id, m.code FROM slices AS s JOIN milestones AS m ON m.id = s.milestone_id ORDER BY kind, code, id`;
const MILESTONE_LINKS = `SELECT 'release' AS kind, r.id, m.code FROM releases AS r JOIN milestones AS m ON m.id = r.milestone_id UNION ALL
  SELECT 'investigation', i.id, m.code FROM investigations AS i JOIN milestones AS m ON m.id = i.milestone_id UNION ALL
  SELECT 'decision', d.id, m.code FROM decisions AS d JOIN milestones AS m ON m.id = d.milestone_id ORDER BY kind`;

/** The host's workflows as slug, step and ordered models: what the tier translation decides. */
const WORKFLOW_SLOTS = `SELECT w.slug, w.kind, w.on_failure AS onFailure, s.step_name AS step, s.enabled,
    (SELECT group_concat(m.runner || '/' || m.model || coalesce(':' || m.effort, ''), ', ')
      FROM (SELECT * FROM workflow_step_models WHERE step_id = s.id ORDER BY position) AS m) AS models
  FROM workflows AS w JOIN workflow_steps AS s ON s.workflow_id = w.id ORDER BY w.slug, s.position`;

// The set-up importer runs on a synthetic v2 home whose records and `project_state` row are shaped verbatim as the
// live v2 Relay's.

// Verbatim from the live v2 project's records (run.json's start and stop commands shortened).
const SETTINGS = { 'tests.fullRunBudget': 2, 'release.byItself': false, 'merge.pullRequests': true, 'review.effortFollowsSize': true, 'plan.buildAtOnce': 4 };
const WORKTREES = { link: ['relay-v3/node_modules', 'relay-v3/packages/web/node_modules'], copy: [] };
const RUN = {
  start: 'set -e; env -u NODE_ENV npm --prefix relay-v3 run -s build', stop: 'pkill -f "^node relay-v3/dist/relay-server" 2>/dev/null || true',
  url: 'http://127.0.0.1:4171', refresh: [{ when: 'relay-v3/**', restart: 'all', what: 'rebuilt and restarted Relay v3 staging on port 4171' }],
};
// Verbatim from the live v2 project's relay.db `project_state` (its schema and its release recipe row).
const PROJECT_STATE = `CREATE TABLE project_state (key TEXT PRIMARY KEY, json TEXT NOT NULL, at INTEGER NOT NULL);
INSERT INTO project_state VALUES ('release.recipe:/home/relay/Development/relay', '{"recipe":{"kind":"tag"},"from":"Lead set it","savedAt":1796588182079,"proved":{"proven":["GitHub can be reached.","The tag v2.11.7 is free."],"unproven":[],"problems":[]}}', 1796588182079);
INSERT INTO project_state VALUES ('relay.home', '"/home/relay/.relay"', 1);`;
// Verbatim from the live v2 project's relay.db `baselines` (its schema, `src/runtime/store/migrations.ts` version 40, and
// its one row's state and recipe; the check command shortened).
const RECIPE = {
  install: ['env -u NODE_ENV ELECTRON_SKIP_BINARY_DOWNLOAD=1 npm ci --include=dev --no-audit --no-fund', 'cd relay-v3 && env -u NODE_ENV npm ci --include=dev --no-audit --no-fund'],
  test: '(cd relay-v3 && env -u NODE_ENV npm run check)', link: [], copy: [], ports: [{ name: 'RELAY_PRODUCT_PORT', port: 4171 }], data: [], source: 'set',
};
const BASELINES = `CREATE TABLE baselines (project TEXT PRIMARY KEY, state TEXT NOT NULL, recipe_json TEXT, inputs TEXT, commit_sha TEXT, at INTEGER,
  took_ms INTEGER, tail TEXT, missing_json TEXT NOT NULL DEFAULT '[]', hooks_json TEXT NOT NULL DEFAULT '[]', running_since INTEGER);
INSERT INTO baselines (project, state, recipe_json, at) VALUES ('/home/relay/Development/relay', 'passed', '${JSON.stringify(RECIPE)}', 1796588182079);`;
/** The recipe's install commands as the project's Workspace setup: joined, as the importer states it. */
const WORKSPACE = `( ${RECIPE.install[0]} ) && ( ${RECIPE.install[1]} )`;
// The live v3-architecture README's head, its body quoting a `verified:` line as an example.
const V3_ARCHITECTURE = '---\ntitle: v3-architecture\ndescription: "Relay v3\'s locked architecture."\ninclude: [relay-v3]\neveryone: true\n---\n'
  + '# v3-architecture\n\nRelay v3\'s locked architecture.\nverified: 0114675\n\n<!-- Contents below are kept up to date by Relay -->\n\n## Contents\n';
const RULES = '# Rules\n\n- Keep it small.\ncheck-command: npm run check\n';

/** A v2 home with project `p1`'s full set-up, and the v3 home to import into. */
function setupHome(): { v2: string; v3: string; records: string } {
  const root = tempRoot();
  const v2 = writeV2Home(root);
  writeFileSync(join(v2, 'rules.md'), '# House rules\n\n- Be plain.\n');
  writeFileSync(join(v2, 'vapid.json'), '{"privateKey":"secret"}');
  const records = join(v2, 'projects', 'p1', 'records');
  mkdirSync(records);
  writeFileSync(join(records, 'rules.md'), RULES);
  writeFileSync(join(records, 'settings.json'), JSON.stringify(SETTINGS, null, 2));
  writeFileSync(join(records, 'worktrees.json'), JSON.stringify(WORKTREES, null, 2));
  writeFileSync(join(records, 'run.json'), JSON.stringify(RUN, null, 2));
  writeV2Packs(join(records, 'knowledge'), {
    ...V2_PACKS, 'v3-architecture': { 'README.md': V3_ARCHITECTURE, 'architecture.md': '# Architecture\n' },
  });
  const store = new DatabaseSync(join(v2, 'projects', 'p1', 'relay.db'));
  store.exec(`${PROJECT_STATE} ${BASELINES}`);
  store.close();
  return { v2, v3: join(root, 'v3'), records };
}

const projectDb = (v3: string): DatabaseSync => new DatabaseSync(join(v3, 'projects', 'p1', 'project.db'), { readOnly: true });
/** The project check is the root row of `project_checks`, read beside the settings it was once a column of. */
const CHECK = '(SELECT command FROM project_checks WHERE position = 0 AND cwd = \'.\') AS check_';
const SETUP_ROW = `SELECT ${CHECK}, release_target, release_by_itself, release_policy,
  merge_pull_requests, delivery_mode FROM project_settings`;
/** What the import saved, without the private archive row migration 067 leaves in every project. */
const consentsOf = (db: DatabaseSync): Record<string, unknown> =>
  Object.fromEntries(db.prepare("SELECT key, value FROM standing_consents WHERE key <> 'archive:architecture:settings' ORDER BY key").all().map((row) => [row['key'], row['value']]));

// The built `relay-migrate-v2-to-v3` program (`dist/`, made by `npm run build` before the tests in `npm run check`),
// run as the owner runs it.
const PROGRAM = join(dirname(fileURLToPath(import.meta.url)), '../../../../dist/relay-migrate-v2-to-v3.mjs');
const run = (...args: string[]) => spawnSync(process.execPath, [PROGRAM, ...args], { encoding: 'utf8' });


test('migrates a v2 home read-only into whole v3 stores with nine workflows and every known anomaly healed', async () => {
  {
    const root = tempRoot();
    const v2 = writeV2Home(root);
    const legacy = new DatabaseSync(join(v2, 'projects', 'p1', 'relay.db'));
    legacy.exec(`INSERT INTO sessions VALUES ('extra', ' LeAd ', 'claude', NULL, NULL, NULL, 'idle', 1, 6000, NULL, 'Extra');
      INSERT INTO turns (id, session_id, ordinal, source, state, created_at) VALUES ('pending', 'extra', 1, 'system', 'queued', 6000)`);
    legacy.close();
    const before = snapshot(v2);

    const report = await migrateV2ToV3(v2, join(root, 'v3'), NOW);

    expect(snapshot(v2)).toEqual(before);
    const global = open(join(root, 'v3', 'global.db'));
    const project = open(join(root, 'v3', 'projects', 'p1', 'project.db'));
    for (const db of [global, project]) {
      expect(rows(db, 'PRAGMA integrity_check')).toEqual([{ integrity_check: 'ok' }]);
      expect(rows(db, 'PRAGMA foreign_key_check')).toEqual([]);
    }

    // Tiers → all nine built-in workflows; unknown tools and blank models are skipped and reported.
    expect(report.workflows).toBe(9);
    const slots = rows(global, WORKFLOW_SLOTS) as { slug: string; step: string; models: string | null }[];
    const modelsOf = (slug: string, step: string): string | null | undefined => slots.find((row) => row.slug === slug && row.step === step)?.models;
    expect(modelsOf('feature', 'build')).toBe('claude/opus:medium, agy/gemini-4-neon:medium');
    expect(modelsOf('feature', 'repair')).toBe('claude/opus:medium, agy/gemini-4-neon:medium, agy/gemini-4-neon:high, claude/fable:high');
    expect(modelsOf('bugfix', 'repair')).toBe('agy/gemini-4-neon:high, claude/fable:high, claude/opus:medium, agy/gemini-4-neon:medium');
    expect(modelsOf('release', 'release_notes')).toBe('claude/haiku, agy/gemini-4-hydrogen, claude/opus:medium, agy/gemini-4-neon:medium');
    expect(modelsOf('feature', 'merge')).toBeNull();
    expect(slots.some((row) => row.step === 'knowledge')).toBe(false);
    expect(new Set(slots.map((row) => row.slug)).size).toBe(9);
    expect(report.anomalies).toEqual(expect.arrayContaining([expect.stringContaining('"Cursor/composer" skipped'), expect.stringContaining('"Codex/" skipped')]));

    // Settings: graphite carried forward as ash, notification choices kept, Lead default from the standard tier, the explicit spill override
    // kept, retired settings dropped.
    expect(rows(global, `SELECT theme, notify, notify_failures AS failures, notify_slice_completed AS sliceCompleted,
      notify_questions AS questions, lead_default_runner AS runner, lead_default_model AS model, lead_default_effort AS effort,
      spill_watermark_percent AS spill FROM settings`)).toEqual([{ theme: 'ash', notify: 0, failures: 0, sliceCompleted: 1, questions: 1,
      runner: 'claude', model: 'opus', effort: 'medium', spill: 90 }]);
    expect(report.droppedSettings).toEqual(expect.arrayContaining(['knowledge.checkSources', 'knowledge.deepRunsOn', 'modelTiers.deep']));
    expect(report.droppedSettings).toHaveLength(6 + 5);

    // v2's agent files are not carried: standalone agents are retired.
    expect(rows(global, 'SELECT name FROM agents')).toEqual([]);

    // v2's AI tools become subscriptions: a built-in by its runner keeping the launch v2 pinned, a custom ACP tool by a
    // free slug with its own launch (one v3 would refuse, or one not shaped as a launch, is reported); a runner with
    // readings but no tool gets its built-in subscription. Each window keeps its own reading time and status, and a
    // label repeated with stray spaces is one window, the freshest.
    expect(rows(global, `SELECT s.id, s.provider_key AS provider, s.launch_command AS command, s.launch_args_json AS args, s.launch_env_json AS env,
      s.signed_in AS signedIn, w.window_key AS window, w.scope, w.used_percent AS used, w.status, w.polled_at AS polledAt
      FROM subscriptions AS s LEFT JOIN subscription_quota_windows AS w ON w.subscription_id = s.id ORDER BY s.id, w.window_key`)).toEqual([
      { id: 'agy', provider: 'agy', command: 'agy', args: '["acp"]', env: '{}', signedIn: 1, window: 'Gemini · 5-hour limit', scope: 'Gemini', used: 12,
        status: 'ok', polledAt: 2000 },
      { id: 'claude', provider: 'claude', command: 'npx', args: '["@agentclientprotocol/claude-agent-acp@0.113.0"]', env: '{}', signedIn: 1,
        window: 'Opus · Weekly limit', scope: 'Opus', used: 30, status: null, polledAt: 1500 },
      { id: 'claude', provider: 'claude', command: 'npx', args: '["@agentclientprotocol/claude-agent-acp@0.113.0"]', env: '{}', signedIn: 1,
        window: 'Weekly limit', scope: null, used: 60, status: null, polledAt: 2000 },
      { id: 'open-code', provider: 'acp', command: 'npx', args: '["-y","opencode-ai","acp"]', env: '{"OPENCODE_MODE":"acp"}', signedIn: 0,
        window: null, scope: null, used: null, status: null, polledAt: null },
      { id: 'open-code-2', provider: 'acp', command: 'opencode', args: '["acp"]', env: '{}', signedIn: 0,
        window: null, scope: null, used: null, status: null, polledAt: null },
    ]);
    expect(report.anomalies).toEqual(expect.arrayContaining([expect.stringMatching(/^AI tool "Shell Tool" skipped: /),
      expect.stringMatching(/^AI tool "Loose Args" skipped: /)]));

    // One canonical id per milestone (its v2 code kept) and slice (the UUID once built, else one derived from the plan's
    // hex id), each slice linked by folder to its milestone and released; every milestone link joins by that id. A v2
    // decision id (`M19/d1`) is hashed to its canonical one, the same on every re-run.
    const ids = rows(project, ROADMAP_IDS) as { kind: 'milestone' | 'slice'; id: string; code: string }[];
    expect(ids.every((row) => isId(row.kind, row.id))).toBe(true);
    expect(ids.map((row) => row.code)).toEqual(['M1', 'M19', 'M1', 'M1', 'M19']);
    expect(rows(project, MILESTONE_LINKS)).toEqual([
      { kind: 'decision', id: '7ea6088a-d143-8670-b808-79d3a12fa943', code: 'M19' }, { kind: 'investigation', id: 'M19/i1', code: 'M19' }, { kind: 'release', id: 'rel-1', code: 'M1' },
    ]);
    const planned = ids.find((row) => row.kind === 'slice' && row.code === 'M1' && row.id !== '5dd9ae54-baa8-4e04-b8fa-b8c4316f2c49')?.id;
    expect(rows(project, `SELECT s.id, m.code, s.slice_kind, s.state, s.release_id FROM slices AS s JOIN milestones AS m ON m.id = s.milestone_id
      ORDER BY m.position, s.position`)).toEqual([
      { id: '5dd9ae54-baa8-4e04-b8fa-b8c4316f2c49', code: 'M1', slice_kind: 'bugfix', state: 'released', release_id: 'rel-1' },
      { id: planned, code: 'M1', slice_kind: 'feature', state: 'planned', release_id: null },
      { id: '2e775a9d-82eb-41d8-8d56-a393fb6b9afa', code: 'M19', slice_kind: 'feature', state: 'completed', release_id: null },
    ]);
    expect(rows(project, 'SELECT slice_id, depends_on_id FROM slice_dependencies')).toEqual([
      { slice_id: planned, depends_on_id: '5dd9ae54-baa8-4e04-b8fa-b8c4316f2c49' },
    ]);
    expect(rows(project, 'SELECT DISTINCT slice_id FROM slice_checklist UNION SELECT DISTINCT slice_id FROM acceptance_checks ORDER BY 1'))
      .toEqual([{ slice_id: '2e775a9d-82eb-41d8-8d56-a393fb6b9afa' }, { slice_id: '5dd9ae54-baa8-4e04-b8fa-b8c4316f2c49' }, { slice_id: planned }]
        .sort((a, b) => String(a.slice_id).localeCompare(String(b.slice_id))));

    // Provenance, verdict and heartbeat backfilled (the verdict on the review attempt that succeeded only); each turn's
    // dispatch matched once by time.
    expect(rows(project, `SELECT id, slice_id, workflow_slug, workflow_kind FROM runs ORDER BY id`)).toEqual([
      { id: 'run-1', slice_id: '5dd9ae54-baa8-4e04-b8fa-b8c4316f2c49', workflow_slug: 'bugfix', workflow_kind: 'delivery' },
      { id: 'run-2', slice_id: '2e775a9d-82eb-41d8-8d56-a393fb6b9afa', workflow_slug: 'feature', workflow_kind: 'delivery' },
      { id: 'run-3', slice_id: null, workflow_slug: null, workflow_kind: null },
    ]);
    expect(rows(project, `SELECT id, step_name, attempt, runner_kind, workflow_slug, verdict, required_repair, last_heartbeat_at
      FROM step_dispatches ORDER BY id`)).toEqual([
      { id: 'd-build', step_name: 'build', attempt: 1, runner_kind: 'claude', workflow_slug: 'bugfix', verdict: null, required_repair: 0,
        last_heartbeat_at: 2000 },
      { id: 'd-crash', step_name: 'review', attempt: 1, runner_kind: 'agy', workflow_slug: 'bugfix', verdict: null, required_repair: 0,
        last_heartbeat_at: 2080 },
      { id: 'd-review', step_name: 'review', attempt: 2, runner_kind: 'agy', workflow_slug: 'bugfix', verdict: 'approve_with_fixes',
        required_repair: 1, last_heartbeat_at: 3000 },
    ]);
    expect(rows(project, "SELECT id, agent_name, external_thread_id FROM sessions WHERE agent_name = 'Lead history' ORDER BY id"))
      .toEqual([{ id: 'extra', agent_name: 'Lead history', external_thread_id: null }, { id: 'lead', agent_name: 'Lead history', external_thread_id: 'th-1' }]);
    expect(rows(project, 'SELECT id FROM sessions WHERE is_primary_lead = 1 OR ended_at IS NULL')).toEqual([]);
    expect(rows(project, "SELECT id FROM turns WHERE state IN ('queued', 'running')")).toEqual([]);
    expect(rows(project, 'SELECT id FROM agent_mail WHERE read_at IS NULL')).toEqual([]);
    expect(rows(project, 'SELECT t.session_id, t.ordinal, t.dispatch_id FROM turns AS t ORDER BY t.id')).toEqual([
      { session_id: 'lead', ordinal: 1, dispatch_id: null },
      { session_id: 'coder', ordinal: 1, dispatch_id: 'd-build' },
      { session_id: 'rev', ordinal: 1, dispatch_id: 'd-review' },
      { session_id: 'coder', ordinal: 2, dispatch_id: null },
      { session_id: 'extra', ordinal: 1, dispatch_id: null },
    ]);

    // Known live anomalies healed and reported: 'relay' mail, mail to no session, the dangling spec_path, the unclosed
    // M19/06 event.
    expect(rows(project, 'SELECT sender_session_id AS sender, kind FROM agent_mail ORDER BY id')).toEqual([
      { sender: 'coder', kind: 'report' }, { sender: null, kind: 'escalation' },
    ]);
    expect(rows(project, `SELECT to_state FROM pipeline_events WHERE slice_id = '2e775a9d-82eb-41d8-8d56-a393fb6b9afa' ORDER BY id`))
      .toEqual([{ to_state: 'building' }, { to_state: 'failed' }, { to_state: 'planned' }]);
    expect(report.anomalies).not.toContain('mail mail-3 from "ghost" carried as a system note (no sender session)');
    expect(report.anomalies).toEqual(expect.arrayContaining([
      'mail mail-2 from "relay" carried as a system note (no sender session)',
      'mail mail-3 to "nobody" skipped (no recipient session)',
      'run run-3: spec_path .relay/milestones/M19/02-settle.md names no slice, cleared',
      expect.stringMatching(/^slice 2e775a9d-82eb-41d8-8d56-a393fb6b9afa: unclosed state event \d+ closed as planned$/),
      '1 sessions name unknown runner "cursor"',
    ]));

    // Large payloads live in blobs/, their items keeping v2's times; 8 empty + 4 shadow tables retired; what is left
    // uncarried is named.
    expect(rows(project, `SELECT item_key, payload_json IS NULL AS external, size_bytes, updated_at FROM items
      LEFT JOIN item_blobs ON item_id = id ORDER BY id`)).toEqual([
      { item_key: 'i-1', external: 0, size_bytes: null, updated_at: 1500 }, { item_key: 'i-2', external: 1, size_bytes: 6010, updated_at: 1600 },
    ]);
    expect(report.retiredTables).toHaveLength(12);
    expect(report.projects).toEqual([expect.objectContaining({ id: 'p1', v2SchemaVersion: 78, notCarried: ['git_actions', 'project_chats'] })]);
    global.close();
    project.close();
  }
});

test('keeps secrets out of every imported launch and report', async () => {
  // names the field of a refused tool launch in the report, never its values
  {
    const root = tempRoot();
    const v2 = writeV2Home(root);
    writeFileSync(join(v2, 'settings.json'), JSON.stringify({ agents: {
      Shape: { command: 'x', args: ['--key', 'sk-secret-arg', 1], env: { TOKEN: 'sk-secret-env' } },
      Unsafe: { command: 'x;y', args: ['sk-secret-arg'], env: { 'TOKEN=sk-secret-key': '' } },
      Scalar: 'sk-secret-entry',
    } }));

    const report = await migrateV2ToV3(v2, join(root, 'v3'), NOW);

    expect(JSON.stringify(report)).not.toContain('sk-secret');
    expect(report.anomalies).toEqual(expect.arrayContaining([
      'AI tool "Shape" skipped: args is not a list of strings',
      'AI tool "Unsafe" skipped: command has a shell metacharacter; env has a variable name that is invalid or may not be set',
      'AI tool "Scalar" skipped: the entry is not an object',
    ]));
  }
  // leaves secret env vars out of every imported launch, naming them in the report without their values
  {
    const root = tempRoot();
    const v2 = writeV2Home(root);
    writeFileSync(join(v2, 'settings.json'), JSON.stringify({ agents: {
      'Claude Code': { command: 'npx', env: { ANTHROPIC_API_KEY: 'sk-secret-1', ANTHROPIC_AUTH_TOKEN: 'sk-secret-2', CLAUDE_CONFIG_DIR: '/c' } },
      Custom: { command: 'x', env: { OPENAI_API_KEY: 'sk-secret-3', CLIENT_SECRET: 'sk-secret-4', DB_PASSWORD: 'sk-secret-5', MODE: 'acp' } },
    } }));

    const report = await migrateV2ToV3(v2, join(root, 'v3'), NOW);

    const global = new DatabaseSync(join(root, 'v3', 'global.db'), { readOnly: true });
    expect(rows(global, "SELECT id, launch_env_json AS env FROM subscriptions WHERE id IN ('claude', 'custom') ORDER BY id")).toEqual([
      { id: 'claude', env: '{"CLAUDE_CONFIG_DIR":"/c"}' }, { id: 'custom', env: '{"MODE":"acp"}' },
    ]);
    global.close();
    expect(JSON.stringify(report)).not.toContain('sk-secret');
    expect(report.anomalies).toEqual(expect.arrayContaining([
      'AI tool "Claude Code": secret environment variables not carried (ANTHROPIC_API_KEY, ANTHROPIC_AUTH_TOKEN); add them again in Subscriptions',
      'AI tool "Custom": secret environment variables not carried (CLIENT_SECRET, DB_PASSWORD, OPENAI_API_KEY); add them again in Subscriptions',
    ]));
  }
});

test('a re-run gives the same result, and a failed or occupied destination is left as it was', async () => {
  // migrates the same v2 home to the same workflows, counts and roadmap ids every time
  {
    const root = tempRoot();
    const v2 = writeV2Home(root);

    const first = await migrateV2ToV3(v2, join(root, 'first'), NOW);
    const second = await migrateV2ToV3(v2, join(root, 'second'), NOW);

    expect(second.projects).toEqual(first.projects);
    expect(first.projects[0]?.counts).toEqual({ milestones: 2, slices: 3, releases: 1, runs: 3, dispatches: 3, turns: 4, items: 2, blobs: 1, knowledgePacks: 0 });
    expect(second.anomalies).toEqual(first.anomalies);
    const slotsOf = (dir: string): unknown[] => {
      const db = open(join(root, dir, 'global.db'));
      try {
        return rows(db, WORKFLOW_SLOTS);
      } finally {
        db.close();
      }
    };
    expect(slotsOf('second')).toEqual(slotsOf('first'));
    const idsOf = (dir: string): unknown[] => {
      const db = open(join(root, dir, 'projects', 'p1', 'project.db'));
      try {
        return rows(db, ROADMAP_IDS);
      } finally {
        db.close();
      }
    };
    expect(idsOf('second')).toEqual(idsOf('first'));
    await expect(migrateV2ToV3(v2, join(root, 'first'), NOW)).rejects.toThrow(/not empty/);
  }
  // removes a destination it created on failure, but only its own files from one that already existed
  {
    const root = tempRoot();
    const v2 = writeV2Home(root);
    // Fail after global.db has been written.
    writeFileSync(join(v2, 'projects', 'p1', 'relay.db'), 'not a database');
    const existing = join(root, 'existing');
    mkdirSync(existing);

    await expect(migrateV2ToV3(v2, join(root, 'created'), NOW)).rejects.toThrow(/database/);
    await expect(migrateV2ToV3(v2, existing, NOW)).rejects.toThrow(/database/);

    expect(existsSync(join(root, 'created'))).toBe(false);
    expect(readdirSync(existing)).toEqual([]);

    // another run's claim is refused and left alone
    writeFileSync(join(existing, '.migrating'), '');
    await expect(migrateV2ToV3(v2, existing, NOW)).rejects.toThrow(/not empty/);
    expect(readdirSync(existing)).toEqual(['.migrating']);
  }
});

test('carries knowledge areas and large tool calls over, read-only', async () => {
  // converts v2 knowledge areas read-only into Living Docs: front matter reduced to title, summary and alwaysInclude, every topic file kept
  {
    const root = tempRoot();
    const v2 = writeV2Home(root);
    writeV2Packs(join(v2, 'projects', 'p1', 'records', 'knowledge'), {
      ...V2_PACKS,
      native: { 'pack.md': '---\ntitle: Native\nroles: [coder]\n---\nAlready v3.\n', 'README.md': '# stale contents page\n' },
      blank: { 'README.md': '\uFEFF---\ntitle: "   "\neveryone: true\n---\n# Blank\n' },
      'layers_': { 'README.md': '---\ntitle: Same slug\n---\n# Same\n' },
    });
    const before = snapshot(v2);

    const report = await migrateV2ToV3(v2, join(root, 'v3'), NOW);

    expect(snapshot(v2)).toEqual(before);
    expect(report.projects[0]?.counts.knowledgePacks).toBe(7);
    const project = join(root, 'v3', 'projects', 'p1');
    const docs = join(project, 'records', 'docs');
    const doc = (slug: string): string => readFileSync(join(docs, `${slug}.md`), 'utf8');
    expect(existsSync(join(project, 'knowledge'))).toBe(false);
    expect(readdirSync(docs).sort()).toEqual(['blank.md', 'checked.md', 'dated.md', 'foundation-register.md', 'layers-2.md', 'layers.md', 'native.md']);
    expect(doc('foundation-register')).toBe(`---\ntitle: Foundation register\nsummary: ${V2_FOUNDATION_DESCRIPTION.slice(0, 160).trim()}\nalwaysInclude: false\n---\n\n`
      + `# Foundation register\n\n${V2_FOUNDATION_DESCRIPTION}\n\n---\n\n# Notes\n\n---\n\n# Register\n`);
    expect(doc('layers')).toBe('---\ntitle: Architecture and layer boundaries\nsummary: ""\nalwaysInclude: true\n---\n\n# Layers\n\n---\n\n# Overview\n');
    expect(doc('layers-2')).toBe('---\ntitle: Same slug\nsummary: ""\nalwaysInclude: false\n---\n\n# Same\n');
    // A topic file's own front matter is content, kept whole.
    expect(doc('dated')).toBe('---\ntitle: "Dated \\"pack\\""\nsummary: ""\nalwaysInclude: false\n---\n\n# Dated\n\n---\n\n---\nverified: 2026-12-02\n---\n# A\n');
    expect(doc('checked')).toBe('---\ntitle: Checked\nsummary: ""\nalwaysInclude: false\n---\n\n# Checked\n');
    expect(doc('native')).toBe('---\ntitle: Native\nsummary: Already v3.\nalwaysInclude: false\n---\n\nAlready v3.\n');
    expect(doc('blank')).toBe('---\ntitle: blank\nsummary: ""\nalwaysInclude: true\n---\n\n# Blank\n');
    expect(report.anomalies).toContain('knowledge pack layers: diagram.png not carried (only top-level .md files are)');
  }
  // reads knowledge from the project's .relay folder, read-only, when its records folder holds none
  {
    const root = tempRoot();
    const v2 = writeV2Home(root);
    const project = join(root, 'project');
    writeFileSync(join(v2, 'projects.json'), JSON.stringify([{ id: 'p1', root: project, name: 'p1', addedAt: 1 }]));
    mkdirSync(join(v2, 'projects', 'p1', 'records'), { recursive: true });
    writeFileSync(join(v2, 'projects', 'p1', 'records', 'knowledge'), 'not a folder');
    writeV2Packs(join(project, '.relay', 'knowledge'), { area: { 'README.md': '---\ntitle: Area\ninclude: []\n---\n# Area\n' } });
    const before = snapshot(project);

    const report = await migrateV2ToV3(v2, join(root, 'v3'), NOW);

    expect(snapshot(project)).toEqual(before);
    expect(report.projects[0]?.counts.knowledgePacks).toBe(1);
    expect(readFileSync(join(root, 'v3', 'projects', 'p1', 'records', 'docs', 'area.md'), 'utf8')).toBe('---\ntitle: Area\nsummary: ""\nalwaysInclude: false\n---\n\n# Area\n');
  }
  // keeps an inline summary for a v2 tool call moved to blobs/, with the times v2 gave it
  {
    const root = tempRoot();
    const v2 = writeV2Home(root);
    const store = new DatabaseSync(join(v2, 'projects', 'p1', 'relay.db'));
    // As v2's Timeline writes one: `callId`, `toolKind` and `state` under its own names, the full input and output kept.
    const call = { callId: 'tc-1', title: 'Read big.ts', toolKind: 'read', state: 'completed', rawInput: { path: 'big.ts' }, rawOutput: 'y'.repeat(5000) };
    store.prepare("INSERT INTO items VALUES ('coder', 'tool:tc-1', 'tn-build', 3, 2, 'tool_call', ?, 0, 1700, 1800)").run(JSON.stringify(call));
    store.close();

    await migrateV2ToV3(v2, join(root, 'v3'), NOW);

    const project = open(join(root, 'v3', 'projects', 'p1', 'project.db'));
    const row = project.prepare(`SELECT payload_json AS summary, updated_at AS updatedAt, size_bytes AS sizeBytes FROM items
      JOIN item_blobs ON item_id = id WHERE item_key = 'tool:tc-1'`).get() as { summary: string; updatedAt: number; sizeBytes: number };
    const backfilled = project.prepare('SELECT tool_call_summaries_backfilled AS done FROM project_settings').get();
    project.close();
    expect(backfilled).toEqual({ done: 1 }); // the engine's backfill has nothing left to do
    expect({ ...row, summary: JSON.parse(row.summary) }).toEqual({
      summary: { callId: 'tc-1', title: 'Read big.ts', toolKind: 'read', state: 'completed', rawOutput: 'y'.repeat(512) },
      updatedAt: 1800, sizeBytes: JSON.stringify(call).length,
    });
  }
});

test('open v2 releases become pending and unversioned, and shipped ones stay verbatim', async () => {
  // migrates an unshipped v2 release as pending, unversioned and "Not yet", keeping a released one verbatim
  {
    const root = tempRoot();
    const v2 = writeV2Home(root);
    const store = new DatabaseSync(join(v2, 'projects', 'p1', 'relay.db'));
    store.exec(`INSERT INTO releases (id, project, milestone, title, state, version, runs, slices_json, created_at, updated_at, released_at)
      SELECT 'rel-2', project, 'M19', 'M19 release', 'ready', 'side-requests.1', '', '[]', 990, 995, NULL FROM releases WHERE id = 'rel-1'`);
    store.close();

    await migrateV2ToV3(v2, join(root, 'v3'), NOW);

    const project = open(join(root, 'v3', 'projects', 'p1', 'project.db'));
    expect(rows(project, 'SELECT id, state, version, released_at AS releasedAt, data_json AS data FROM releases ORDER BY id')).toEqual([
      { id: 'rel-1', state: 'released', version: 'v2.2.1', releasedAt: 980, data: '{"runs":"Builds the image"}' },
      { id: 'rel-2', state: 'pending', version: null, releasedAt: null, data: '{"runs":"","notYet":true,"notYetNote":"Migrated from v2"}' },
    ]);
    project.close();
  }
  // Migration 014 heals legacy, non-semver and runless open releases through releases_open, scanning no table
  {
    const db = migratedProjectDb(PROJECT_MIGRATIONS.slice(0, 13));
    db.exec(`
      INSERT INTO milestones (id, title, position, created_at, updated_at) VALUES ('m1', 'One', 1, 1, 1), ('m2', 'Two', 2, 1, 1),
        ('m3', 'Three', 3, 1, 1), ('m4', 'Four', 4, 1, 1), ('m5', 'Five', 5, 1, 1), ('m6', 'Six', 6, 1, 1);
      INSERT INTO releases (id, milestone_id, idempotency_key, title, target, state, version, data_json, created_at, updated_at, released_at) VALUES
        ('ready', 'm1', 'k1', 'M33', 'v2', 'ready', 'v2.3.0', '{"runs":""}', 1, 1, NULL),
        ('side', 'm2', 'k2', 'Side', 'v2', 'running', 'side-requests.1', NULL, 1, 1, NULL),
        ('runless', 'm3', 'k3', 'Runless', 'tag', 'awaiting_gate', 'v1.2.3', NULL, 1, 1, NULL),
        ('ended-run', 'm6', 'k6', 'Ended', 'tag', 'held', 'v1.2.4', NULL, 1, 1, NULL),
        ('live', 'm4', 'k4', 'Live', 'tag', 'running', 'v1.3.0', NULL, 1, 1, NULL),
        ('shipped', 'm5', 'k5', 'Shipped', 'v2', 'released', 'side-requests.0', NULL, 1, 1, 7);
      INSERT INTO runs (id, objective, pipeline_json, state, release_id, created_at, updated_at, ended_at) VALUES
        ('run-side', 'Release', '[]', 'active', 'side', 1, 1, NULL),
        ('run-live', 'Release', '[]', 'active', 'live', 1, 1, NULL),
        ('run-ended', 'Release', '[]', 'stopped', 'ended-run', 1, 2, 2);
      INSERT INTO step_dispatches (id, run_id, step_name, step_type, state, created_at, updated_at) VALUES
        ('d-side', 'run-side', 'publish', 'command', 'running', 1, 1), ('d-live', 'run-live', 'publish', 'command', 'running', 1, 1);
    `);
    const sql = PROJECT_MIGRATIONS[13]?.sql ?? '';
    const plans = sql.split(';').map((statement) => statement.replace(/--.*$/gm, '').trim()).filter((statement) => statement !== '')
      .flatMap((statement) => db.prepare(`EXPLAIN QUERY PLAN ${statement}`).all().map((row) => String(row['detail'])));
    expect(plans.filter((detail) => detail.startsWith('SCAN') && !/USING (COVERING )?INDEX/.test(detail))).toEqual([]);
    expect(plans.filter((detail) => / releases\b/.test(detail)).every((detail) => detail.includes('releases_open') || detail.includes('PRIMARY KEY'))).toBe(true);

    expect(migrate(plainConnection(db), PROJECT_MIGRATIONS)).toBe(PROJECT_MIGRATIONS.length - 13); // 014 to the latest

    expect(rows(db, `SELECT id, state, version, json_extract(data_json, '$.notYet') AS notYet, json_extract(data_json, '$.notYetNote') AS note, released_at AS releasedAt FROM releases ORDER BY id`)).toEqual([
      { id: 'ended-run', state: 'pending', version: null, notYet: null, note: null, releasedAt: null },
      { id: 'live', state: 'running', version: 'v1.3.0', notYet: null, note: null, releasedAt: null },
      { id: 'ready', state: 'pending', version: null, notYet: 1, note: 'Migrated from v2', releasedAt: null },
      { id: 'runless', state: 'pending', version: null, notYet: null, note: null, releasedAt: null },
      { id: 'shipped', state: 'released', version: 'side-requests.0', notYet: null, note: null, releasedAt: 7 },
      { id: 'side', state: 'pending', version: null, notYet: null, note: null, releasedAt: null },
    ]);
    expect(rows(db, 'SELECT id, state, ended_at IS NOT NULL AS ended FROM runs ORDER BY id')).toEqual([
      { id: 'run-ended', state: 'stopped', ended: 1 }, { id: 'run-live', state: 'active', ended: 0 }, { id: 'run-side', state: 'stopped', ended: 1 },
    ]);
    expect(rows(db, 'SELECT id, outcome FROM step_dispatches ORDER BY id')).toEqual([{ id: 'd-live', outcome: null }, { id: 'd-side', outcome: 'interrupted' }]);
    expect(rows(db, 'PRAGMA foreign_key_check')).toEqual([]);
    db.close();
  }
});

test('imports the v2 set-up without agents, chats or secrets, and a re-import drops what v2 dropped', () => {
  // imports knowledge areas as Living Docs, check and recipes read-only, carrying no agents, chats or secrets
  {
    const { v2, v3 } = setupHome();
    const before = snapshot(v2);
    const report = importV2Setup({ v2Home: v2, v3Home: v3, projectId: 'p1', now: () => 5000 });

    expect(snapshot(v2)).toEqual(before);
    expect(existsSync(join(v3, 'rules.md'))).toBe(false);
    const db = projectDb(v3);
    expect(db.prepare(`SELECT ${CHECK}, release_target, release_by_itself FROM project_settings`).get())
      .toEqual({ check_: RECIPE.test, release_target: '{"kind":"tag"}', release_by_itself: 0 });
    const consents = consentsOf(db);
    expect(db.prepare('SELECT workspace_setup_command AS command FROM project_settings').get()).toEqual({ command: WORKSPACE });
    db.close();
    expect(consents).toEqual({ 'import:v2': '5000', 'import:v2:merge_pull_requests': '5000', 'import:v2:release_by_itself': '5000', 'recipe:run': JSON.stringify(RUN) });

    const docs = join(v3, 'projects', 'p1', 'records', 'docs');
    expect(readdirSync(docs).sort()).toEqual(['checked.md', 'dated.md', 'foundation-register.md', 'layers.md', 'v3-architecture.md']);
    expect(existsSync(join(v3, 'projects', 'p1', 'knowledge'))).toBe(false);
    // The README's page text, then each topic file whole; `include` and `verified` are not carried, `everyone` is `alwaysInclude`.
    expect(readFileSync(join(docs, 'v3-architecture.md'), 'utf8')).toBe(
      '---\ntitle: v3-architecture\nsummary: "Relay v3\'s locked architecture."\nalwaysInclude: true\n---\n\n'
      + '# v3-architecture\n\nRelay v3\'s locked architecture.\nverified: 0114675\n\n---\n\n# Architecture\n');

    expect(existsSync(join(v3, 'agents')) || existsSync(join(v3, 'global.db')) || existsSync(join(v3, 'vapid.json'))).toBe(false);
    expect(report.skipped).toEqual(expect.arrayContaining(['agents (standalone agents are retired)', 'vapid.json (a secret key)',
      'push-subscriptions.json (secrets)', 'chats and runs (the preview starts its own)']));
    expect(report.unmapped).toEqual(expect.arrayContaining(['settings.json plan.buildAtOnce', 'knowledge pack layers: diagram.png not carried (only top-level .md files are)']));
    expect(report.copied).toEqual(expect.arrayContaining(['project check', 'release recipe', 'run recipe', 'build recipe', '5 Living Docs (from knowledge areas)']));
  }
  // reimport without a baseline keeps only the explicit check command from rules and removes dropped topics and recipes
  {
    const { v2, v3, records } = setupHome();
    importV2Setup({ v2Home: v2, v3Home: v3, projectId: 'p1', now: () => 5000 });
    rmSync(join(records, 'knowledge', 'foundation-register', 'notes.md'));
    rmSync(join(records, 'run.json'));
    const store = new DatabaseSync(join(v2, 'projects', 'p1', 'relay.db'));
    store.exec("UPDATE baselines SET state = 'none'");
    store.close();
    const second = importV2Setup({ v2Home: v2, v3Home: v3, projectId: 'p1', now: () => 9000 });

    expect(second.skipped).toContain('run recipe (v2 has none)');
    const db = projectDb(v3);
    expect(consentsOf(db)).toEqual({ 'import:v2': '9000', 'import:v2:merge_pull_requests': '9000', 'import:v2:release_by_itself': '9000' });
    expect(db.prepare('SELECT workspace_setup_command AS command FROM project_settings').get()).toEqual({ command: null });
    expect(Object.values(db.prepare('SELECT * FROM project_settings').get() ?? {})).not.toContain(RULES);
    expect(db.prepare('SELECT cwd, command FROM project_checks').all()).toEqual([{ cwd: '.', command: 'npm run check' }]);
    db.close();
    const register = readFileSync(join(v3, 'projects', 'p1', 'records', 'docs', 'foundation-register.md'), 'utf8');
    expect(register).toContain('# Register');
    expect(register).not.toContain('# Notes');
  }
  // v2 flags opposite to the live ones import as an automatic release policy and direct delivery
  {
    const { v2, v3, records } = setupHome();
    writeFileSync(join(records, 'settings.json'), JSON.stringify({ ...SETTINGS, 'release.byItself': true, 'merge.pullRequests': false }));
    importV2Setup({ v2Home: v2, v3Home: v3, projectId: 'p1', now: () => 5000 });
    const db = projectDb(v3);
    expect(db.prepare('SELECT release_by_itself, release_policy, merge_pull_requests, delivery_mode FROM project_settings').get())
      .toEqual({ release_by_itself: 1, release_policy: 'auto_on_milestone', merge_pull_requests: 0, delivery_mode: 'direct' });
    db.close();
  }
});

test('the full migration carries the set-up, and --setup-only fills only what v3 lacks, once', async () => {
  // the full migration carries the v2 check, release recipe and settings, run and build recipes
  {
    const { v2, v3 } = setupHome();
    const before = snapshot(v2);
    const report = await migrateV2ToV3(v2, v3, () => 5000);

    expect(snapshot(v2)).toEqual(before);
    expect(existsSync(join(v3, 'rules.md'))).toBe(false);
    const db = projectDb(v3);
    expect(Object.values(db.prepare('SELECT * FROM project_settings').get() ?? {})).not.toContain(RULES);
    expect(db.prepare(SETUP_ROW).get()).toEqual({ check_: RECIPE.test, release_target: '{"kind":"tag"}',
      release_by_itself: 0, release_policy: 'manual', merge_pull_requests: 1, delivery_mode: 'pull_request' });
    expect(consentsOf(db)).toEqual({ 'import:v2': '5000', 'import:v2:merge_pull_requests': '5000', 'import:v2:release_by_itself': '5000', push: 'no', 'recipe:run': JSON.stringify(RUN) });
    db.close();
    // The set-up's own v2 tables are read, not reported as left behind; settings v3 does not carry are named.
    expect(report.projects[0]?.notCarried).not.toEqual(expect.arrayContaining(['baselines']));
    expect(report.projects[0]?.notCarried).not.toEqual(expect.arrayContaining(['project_state']));
    expect(report.anomalies).toContain('project p1 set-up: settings.json plan.buildAtOnce not carried');
  }
  // --setup-only fills only what the v3 home lacks, keeps what was edited in v3, and changes nothing when run again
  {
    const { v2, v3 } = setupHome();
    await migrateV2ToV3(v2, v3, () => 5000);
    // A v3 home migrated before the set-up was carried, then edited in v3: its check and run recipe are the owner's.
    writeFileSync(join(v3, 'rules.md'), '# Edited in v3\n');
    const edit = new DatabaseSync(join(v3, 'projects', 'p1', 'project.db'));
    edit.exec(`UPDATE project_settings SET release_target = NULL, release_by_itself = 0,
    release_policy = 'manual', merge_pull_requests = 0, delivery_mode = 'direct'; INSERT OR REPLACE INTO project_checks (position, command) VALUES (0, 'npm test');
    UPDATE project_settings SET workspace_setup_command = NULL;
    DELETE FROM standing_consents WHERE key IN ('import:v2') OR key LIKE 'import:v2:%';
    UPDATE standing_consents SET value = '{"start":"edited"}' WHERE key = 'recipe:run';`);
    edit.close();
    const before = snapshot(v2);

    const first = backfillV2Setup(v2, v3, () => 7000);

    expect(snapshot(v2)).toEqual(before);
    expect(readFileSync(join(v3, 'rules.md'), 'utf8')).toBe('# Edited in v3\n');
    expect(first.projects['p1']?.copied).toEqual(expect.arrayContaining(['release recipe', 'merge pull requests', 'build recipe']));
    expect(first.projects['p1']?.skipped).toEqual(expect.arrayContaining(['project check (v3 already has it)', 'run recipe (v3 already has it)']));
    const read = (): { settings: unknown; consents: Record<string, unknown> } => {
      const db = projectDb(v3);
      try {
        return { settings: db.prepare(SETUP_ROW).get(), consents: consentsOf(db) };
      } finally {
        db.close();
      }
    };
    const filled = read();
    expect(filled.settings).toEqual({ check_: 'npm test', release_target: '{"kind":"tag"}', release_by_itself: 0, release_policy: 'manual',
      merge_pull_requests: 1, delivery_mode: 'pull_request' });
    expect(filled.consents).toEqual({ 'import:v2': '7000', 'import:v2:merge_pull_requests': '7000', 'import:v2:release_by_itself': '7000', push: 'no', 'recipe:run': '{"start":"edited"}' });

    // Once imported, a flag turned off in v3 stays off; every field is held, so a second run changes nothing but the stamp.
    const off = new DatabaseSync(join(v3, 'projects', 'p1', 'project.db'));
    off.exec("UPDATE project_settings SET merge_pull_requests = 0, delivery_mode = 'direct'");
    off.close();
    backfillV2Setup(v2, v3, () => 9000);
    expect(read()).toEqual({ settings: { ...filled.settings as object, merge_pull_requests: 0, delivery_mode: 'direct' }, consents: { ...filled.consents, 'import:v2': '9000' } });
  }
  // --setup-only backfills merge pull requests into a home an older import already stamped (import:v2 kept)
  {
    const { v2, v3 } = setupHome();
    await migrateV2ToV3(v2, v3, () => 5000);
    const edit = new DatabaseSync(join(v3, 'projects', 'p1', 'project.db'));
    edit.exec(`UPDATE project_settings SET merge_pull_requests = 0, delivery_mode = 'direct'; DELETE FROM standing_consents WHERE key LIKE 'import:v2:%';`);
    edit.close();

    const report = backfillV2Setup(v2, v3, () => 7000);

    expect(report.projects['p1']?.copied).toContain('merge pull requests');
    const db = projectDb(v3);
    try {
      expect(db.prepare('SELECT merge_pull_requests, delivery_mode FROM project_settings').get())
        .toEqual({ merge_pull_requests: 1, delivery_mode: 'pull_request' });
    } finally {
      db.close();
    }
  }
});

test('the shipped program reads its arguments, migrates, backfills set-up and refuses a bad home with nothing written', async () => {
  // arguments
  {
    for (const argv of [[], ['only-one'], ['a', 'b', 'c'], ['--setup-only', 'only-one'], ['--nope', 'a', 'b'], ['a', '--nope']]) {
      expect(parseMigratorArgs(argv)).toBeNull();
    }
    expect(parseMigratorArgs(['a', 'b'])).toEqual({ setupOnly: false, v2Home: 'a', v3Home: 'b' });
    expect(parseMigratorArgs(['--setup-only', 'a', 'b'])).toEqual({ setupOnly: true, v2Home: 'a', v3Home: 'b' });
  }
  // the built program
  {
    const root = tempRoot();
    const v2 = writeV2Home(root);
    const v3 = join(root, 'v3');
    const usage = run('only-one');
    expect(usage.status).toBe(2);
    expect(usage.stderr).toMatch(/^usage: relay-migrate-v2-to-v3 /);

    let before = snapshot(v2);
    const migrated = run(v2, v3);
    expect(migrated.status).toBe(0);
    expect((JSON.parse(migrated.stdout) as MigrationReport).projects.map((project) => project.id)).toEqual(['p1']);
    expect(snapshot(v2)).toEqual(before);

    writeFileSync(join(v2, 'rules.md'), '# House rules\n');
    before = snapshot(v2);
    const backfilled = run('--setup-only', v2, v3);
    expect(backfilled.status).toBe(0);
    expect(JSON.parse(backfilled.stdout)).toEqual({ projects: { p1: expect.any(Object) } });
    expect(existsSync(join(v3, 'rules.md'))).toBe(false);
    expect(snapshot(v2)).toEqual(before);

    const refused = run(join(root, 'typo'), join(root, 'a'));
    expect(refused.status).toBe(1);
    expect(refused.stderr).toMatch(/is not a folder/);
    expect(refused.stdout).toBe('');
    expect(existsSync(join(root, 'a'))).toBe(false);
    expect(run('--setup-only', v2, join(root, 'nowhere')).stderr).toMatch(/is not a v3 home/);
  }
});
