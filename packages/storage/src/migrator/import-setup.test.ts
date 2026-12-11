// The v2 → preview set-up importer, run on a synthetic v2 home whose records and `project_state` row are shaped
// verbatim as the live v2 Relay's, against a real git repository for the packs' `verified` commits.
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, expect, test } from 'vitest';
import { snapshot, V2_PACKS, writeV2Home, writeV2Packs } from './fixture';
import { importV2Setup } from './import-setup';
import { backfillV2Setup, migrateV2ToV3 } from './index';

const SCRIPT = join(dirname(fileURLToPath(import.meta.url)), '../../../../scripts/import-v2-setup.mjs');
const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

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
/** The recipe as v3's build recipe keeps it: every key but v2's own `source`. */
const BUILD = Object.fromEntries(Object.entries(RECIPE).filter(([key]) => key !== 'source'));
// The live v3-architecture README's head, its body quoting a `verified:` line as an example.
const V3_ARCHITECTURE = '---\ntitle: v3-architecture\ndescription: "Relay v3\'s locked architecture."\ninclude: [relay-v3]\neveryone: true\n---\n'
  + '# v3-architecture\n\nRelay v3\'s locked architecture.\nverified: 0114675\n\n<!-- Contents below are kept up to date by Relay -->\n\n## Contents\n';
const RULES = '# Rules\n\n- Keep it small.\n';

const git = (repo: string, ...args: string[]): string =>
  spawnSync('git', ['-C', repo, ...args], { encoding: 'utf8', env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' } }).stdout.trim();

/** A v2 home with project `p1`'s full set-up, a repository with one commit, and the v3 home to import into. */
function setup(): { v2: string; v3: string; repo: string; head: string; records: string } {
  const root = mkdtempSync(join(tmpdir(), 'relay-import-setup-'));
  roots.push(root);
  const repo = join(root, 'repo');
  mkdirSync(repo);
  git(repo, 'init', '-q');
  git(repo, 'commit', '-q', '--allow-empty', '-m', 'first');
  const head = git(repo, 'rev-parse', 'HEAD');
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
    fresh: { 'README.md': `---\ntitle: Fresh\ninclude: [src]\nverified: ${head}\n---\n# Fresh\n` },
    pinned: { 'README.md': `---\ntitle: Pinned\ninclude: [src]\nverified_at_commit: ${head}\n---\n# Pinned\n` },
    topical: { 'README.md': '---\ntitle: Topical\ninclude: [src]\n---\n# Topical\n', 'a.md': '---\nverified: 2026-12-02\n---\n# A\n', 'b.md': `---\nverified: ${head}\n---\n# B\n` },
  });
  const store = new DatabaseSync(join(v2, 'projects', 'p1', 'relay.db'));
  store.exec(`${PROJECT_STATE} ${BASELINES}`);
  store.close();
  return { v2, v3: join(root, 'v3'), repo, head, records };
}

const projectDb = (v3: string): DatabaseSync => new DatabaseSync(join(v3, 'projects', 'p1', 'project.db'), { readOnly: true });
const SETUP_ROW = `SELECT house_rules, check_command, release_target, release_by_itself, merge_pull_requests FROM project_settings`;
const consentsOf = (db: DatabaseSync): Record<string, unknown> =>
  Object.fromEntries(db.prepare('SELECT key, value FROM standing_consents ORDER BY key').all().map((row) => [row['key'], row['value']]));

test('imports the house rules, packs, check and recipes read-only, marking unverifiable packs stale and carrying no agents, chats or secrets', () => {
  const { v2, v3, repo, head } = setup();
  const before = snapshot(v2);
  const report = importV2Setup({ v2Home: v2, v3Home: v3, projectId: 'p1', repoDir: repo, now: () => 5000 });

  expect(snapshot(v2)).toEqual(before);
  expect(readFileSync(join(v3, 'rules.md'), 'utf8')).toBe('# House rules\n\n- Be plain.\n');
  const db = projectDb(v3);
  expect(db.prepare('SELECT house_rules, check_command, release_target, release_by_itself FROM project_settings').get())
    .toEqual({ house_rules: RULES, check_command: RECIPE.test, release_target: '{"kind":"tag"}', release_by_itself: 0 });
  const consents = Object.fromEntries(db.prepare('SELECT key, value FROM standing_consents').all().map((row) => [row['key'], row['value']]));
  db.close();
  expect(consents).toEqual({ 'import:v2': '5000', 'import:v2:merge_pull_requests': '5000', 'import:v2:release_by_itself': '5000', 'recipe:run': JSON.stringify(RUN), 'recipe:build': JSON.stringify(BUILD) });

  const knowledge = join(v3, 'projects', 'p1', 'knowledge');
  expect(readdirSync(knowledge).sort()).toEqual(['checked', 'dated', 'foundation-register', 'fresh', 'layers', 'pinned', 'topical', 'v3-architecture']);
  expect(readFileSync(join(knowledge, 'v3-architecture', 'pack.md'), 'utf8')).toBe('---\ntitle: v3-architecture\npaths: [relay-v3]\neveryone: true\n---\n# v3-architecture\n\nRelay v3\'s locked architecture.\nverified: 0114675\n');
  expect(readFileSync(join(knowledge, 'fresh', 'pack.md'), 'utf8')).toContain(`verified: ${head}\n`);
  // v2's `verified_at_commit`, or failing a README commit the first topic front matter's, carries; a date never does.
  expect(readFileSync(join(knowledge, 'pinned', 'pack.md'), 'utf8')).toBe(`---\ntitle: Pinned\npaths: [src]\nverified: ${head}\n---\n# Pinned\n`);
  expect(readFileSync(join(knowledge, 'topical', 'pack.md'), 'utf8')).toBe(`---\ntitle: Topical\npaths: [src]\nverified: ${head}\n---\n# Topical\n`);
  expect(readFileSync(join(knowledge, 'dated', 'pack.md'), 'utf8')).not.toContain('verified');
  expect(readFileSync(join(knowledge, 'checked', 'pack.md'), 'utf8')).toBe('---\ntitle: Checked\npaths: [src]\n---\n# Checked\n');

  expect(existsSync(join(v3, 'agents')) || existsSync(join(v3, 'global.db')) || existsSync(join(v3, 'vapid.json'))).toBe(false);
  expect(report.skipped).toEqual(expect.arrayContaining(['agents (standalone agents are retired)', 'vapid.json (a secret key)',
    'push-subscriptions.json (secrets)', 'chats and runs (the preview starts its own)',
    "knowledge pack checked: verified 0114675 is not in the repository's history, marked stale"]));
  expect(report.unmapped).toEqual(expect.arrayContaining(['settings.json plan.buildAtOnce', 'knowledge pack layers: diagram.png not carried (only top-level .md files are)']));
  expect(report.copied).toEqual(expect.arrayContaining(['app house rules', 'project house rules', 'project check', 'release recipe', 'run recipe', 'build recipe', 'knowledge pack v3-architecture']));
});

test('a second import replaces the first outright: no baseline falls back to the rules line, a dropped v2 file or recipe goes', () => {
  const { v2, v3, repo, records } = setup();
  importV2Setup({ v2Home: v2, v3Home: v3, projectId: 'p1', repoDir: repo, now: () => 5000 });
  rmSync(join(records, 'knowledge', 'foundation-register', 'notes.md'));
  rmSync(join(records, 'run.json'));
  writeFileSync(join(records, 'rules.md'), '# Rules\n\ncheck-command: npm run check\n');
  const store = new DatabaseSync(join(v2, 'projects', 'p1', 'relay.db'));
  store.exec("UPDATE baselines SET state = 'none'");
  store.close();
  const second = importV2Setup({ v2Home: v2, v3Home: v3, projectId: 'p1', repoDir: repo, now: () => 9000 });

  expect(second.skipped).toContain('run recipe (v2 has none)');
  const db = projectDb(v3);
  expect(db.prepare('SELECT key, value FROM standing_consents ORDER BY key').all().map((row) => [row['key'], row['value']])).toEqual([
    ['import:v2', '9000'], ['import:v2:merge_pull_requests', '9000'], ['import:v2:release_by_itself', '9000'], ['recipe:build', JSON.stringify({ ...WORKTREES, test: 'npm run check' })],
  ]);
  expect(db.prepare('SELECT check_command FROM project_settings').get()).toEqual({ check_command: 'npm run check' });
  db.close();
  expect(readdirSync(join(v3, 'projects', 'p1', 'knowledge', 'foundation-register')).sort()).toEqual(['pack.md', 'register.md']);
});

test('the import-v2-setup script imports with its overrides and prints what it copied, skipped and left unmapped', () => {
  const { v2, v3 } = setup();
  const usage = spawnSync(process.execPath, [SCRIPT, '--nope'], { encoding: 'utf8' });
  expect(usage.status).toBe(2);
  expect(usage.stderr).toContain('usage: import-v2-setup');

  // No `--project`: the v2 project whose root (`projects.json`) is the `--repo` given.
  const result = spawnSync(process.execPath, [SCRIPT, '--v2', v2, '--v3', v3, '--repo', '/work/p1'], { encoding: 'utf8' });
  expect(result.stderr).not.toContain('import-v2-setup:');
  expect(result.status).toBe(0);
  expect(result.stdout).toMatch(/^Imported p1 from .+ into .+\nCopied \(\d+\)\n {2}- app house rules\n/);
  expect(result.stdout).toMatch(/\nSkipped \(\d+\)\n[\s\S]*\nUnmapped \(\d+\)\n {2}- settings\.json plan\.buildAtOnce\n/);
  expect(existsSync(join(v3, 'projects', 'p1', 'knowledge', 'v3-architecture', 'pack.md'))).toBe(true);
});

test('the full migration carries the whole v2 set-up: house rules, check, release recipe and settings, run and build recipes', async () => {
  const { v2, v3 } = setup();
  const before = snapshot(v2);
  const report = await migrateV2ToV3(v2, v3, () => 5000);

  expect(snapshot(v2)).toEqual(before);
  expect(readFileSync(join(v3, 'rules.md'), 'utf8')).toBe('# House rules\n\n- Be plain.\n');
  const db = projectDb(v3);
  expect(db.prepare(SETUP_ROW).get()).toEqual({ house_rules: RULES, check_command: RECIPE.test, release_target: '{"kind":"tag"}',
    release_by_itself: 0, merge_pull_requests: 1 });
  expect(consentsOf(db)).toEqual({ 'import:v2': '5000', 'import:v2:merge_pull_requests': '5000', 'import:v2:release_by_itself': '5000', push: 'no', 'recipe:build': JSON.stringify(BUILD), 'recipe:run': JSON.stringify(RUN) });
  db.close();
  // The set-up's own v2 tables are read, not reported as left behind; settings v3 does not carry are named.
  expect(report.projects[0]?.notCarried).not.toEqual(expect.arrayContaining(['baselines']));
  expect(report.projects[0]?.notCarried).not.toEqual(expect.arrayContaining(['project_state']));
  expect(report.anomalies).toContain('project p1 set-up: settings.json plan.buildAtOnce not carried');
});

test('--setup-only fills only what the v3 home lacks, keeps what was edited in v3, and changes nothing when run again', async () => {
  const { v2, v3 } = setup();
  await migrateV2ToV3(v2, v3, () => 5000);
  // A v3 home migrated before the set-up was carried, then edited in v3: its check and run recipe are the owner's.
  writeFileSync(join(v3, 'rules.md'), '# Edited in v3\n');
  const edit = new DatabaseSync(join(v3, 'projects', 'p1', 'project.db'));
  edit.exec(`UPDATE project_settings SET house_rules = NULL, check_command = 'npm test', release_target = NULL, release_by_itself = 0,
    merge_pull_requests = 0; DELETE FROM standing_consents WHERE key IN ('import:v2', 'recipe:build') OR key LIKE 'import:v2:%';
    UPDATE standing_consents SET value = '{"start":"edited"}' WHERE key = 'recipe:run';`);
  edit.close();
  const before = snapshot(v2);

  const first = backfillV2Setup(v2, v3, () => 7000);

  expect(snapshot(v2)).toEqual(before);
  expect(readFileSync(join(v3, 'rules.md'), 'utf8')).toBe('# Edited in v3\n');
  expect(first.app.skipped).toEqual(['app house rules (v3 already has them)']);
  expect(first.projects['p1']?.copied).toEqual(expect.arrayContaining(['project house rules', 'release recipe', 'merge pull requests', 'build recipe']));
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
  expect(filled.settings).toEqual({ house_rules: RULES, check_command: 'npm test', release_target: '{"kind":"tag"}', release_by_itself: 0, merge_pull_requests: 1 });
  expect(filled.consents).toEqual({ 'import:v2': '7000', 'import:v2:merge_pull_requests': '7000', 'import:v2:release_by_itself': '7000', push: 'no', 'recipe:build': JSON.stringify(BUILD), 'recipe:run': '{"start":"edited"}' });

  // Once imported, a flag turned off in v3 stays off; every field is held, so a second run changes nothing but the stamp.
  const off = new DatabaseSync(join(v3, 'projects', 'p1', 'project.db'));
  off.exec('UPDATE project_settings SET merge_pull_requests = 0');
  off.close();
  backfillV2Setup(v2, v3, () => 9000);
  expect(read()).toEqual({ settings: { ...filled.settings as object, merge_pull_requests: 0 }, consents: { ...filled.consents, 'import:v2': '9000' } });
});

test('--setup-only backfills merge pull requests into a home an older import already stamped (import:v2 kept)', async () => {
  const { v2, v3 } = setup();
  await migrateV2ToV3(v2, v3, () => 5000);
  const edit = new DatabaseSync(join(v3, 'projects', 'p1', 'project.db'));
  edit.exec(`UPDATE project_settings SET merge_pull_requests = 0; DELETE FROM standing_consents WHERE key LIKE 'import:v2:%';`);
  edit.close();

  const report = backfillV2Setup(v2, v3, () => 7000);

  expect(report.projects['p1']?.copied).toContain('merge pull requests');
  const db = projectDb(v3);
  try {
    expect(db.prepare('SELECT merge_pull_requests FROM project_settings').get()).toEqual({ merge_pull_requests: 1 });
  } finally {
    db.close();
  }
});
