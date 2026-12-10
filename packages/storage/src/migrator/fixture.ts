// Test-only: never imported by a program. A synthetic v2 home (`~/.relay/`) in the live v78 layout, carrying every
// shape the migrator must translate or heal: model tiers and efforts, agent routing keys, retired settings, hex and
// UUID slice ids, a New Core slice whose `state` lags its `core_state`, a retried review, folder-linked milestones,
// dispatch sessions, `'relay'` mail and mail to no session, a dangling `runs.spec_path`, the
// unclosed M19/06 put-back event, the 8 empty and 4 shadow tables, and a table this core leaves uncarried.
import { createHash } from 'node:crypto';
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';

const USAGE_TABLE = `CREATE TABLE usage_limits (runner_kind TEXT NOT NULL, label TEXT NOT NULL, used_percent REAL NOT NULL, resets_at INTEGER,
  status TEXT, updated_at INTEGER NOT NULL, read_at INTEGER, PRIMARY KEY (runner_kind, label));`;

const SCHEMA = `
CREATE TABLE plan_milestones (project TEXT NOT NULL, position INTEGER NOT NULL, id TEXT NOT NULL, title TEXT NOT NULL, status TEXT,
  sub_roadmap TEXT, meta_json TEXT NOT NULL DEFAULT '{}', summary_json TEXT NOT NULL DEFAULT '[]', line INTEGER NOT NULL, section TEXT NOT NULL,
  PRIMARY KEY (project, position));
CREATE TABLE plan_slices (project TEXT NOT NULL, list_path TEXT NOT NULL, position INTEGER NOT NULL, slice_id TEXT NOT NULL, spec_file TEXT NOT NULL,
  spec_path TEXT NOT NULL, title TEXT NOT NULL, checked INTEGER NOT NULL, depends_json TEXT NOT NULL DEFAULT '[]', lanes_json TEXT NOT NULL DEFAULT '[]',
  line INTEGER NOT NULL, lead TEXT NOT NULL DEFAULT '', line_text TEXT NOT NULL, PRIMARY KEY (project, list_path, position));
CREATE TABLE plan_specs (project TEXT NOT NULL, path TEXT NOT NULL, title TEXT NOT NULL DEFAULT '', milestone TEXT, front TEXT NOT NULL DEFAULT '',
  body TEXT NOT NULL DEFAULT '', created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, PRIMARY KEY (project, path));
CREATE TABLE plan_tasks (project TEXT NOT NULL, spec_path TEXT NOT NULL, position INTEGER NOT NULL, text TEXT NOT NULL, checked INTEGER NOT NULL,
  PRIMARY KEY (project, spec_path, position));
CREATE TABLE plan_checks (project TEXT NOT NULL, spec_path TEXT NOT NULL, position INTEGER NOT NULL, check_id TEXT NOT NULL, text TEXT NOT NULL,
  kind TEXT, checked INTEGER NOT NULL, PRIMARY KEY (project, spec_path, position));
CREATE TABLE slices (id TEXT PRIMARY KEY, project TEXT NOT NULL, spec_path TEXT NOT NULL, state TEXT NOT NULL, run_id TEXT, created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL, tier TEXT, core_state TEXT, UNIQUE (project, spec_path));
CREATE TABLE releases (id TEXT PRIMARY KEY, project TEXT NOT NULL, milestone TEXT NOT NULL, title TEXT NOT NULL, state TEXT NOT NULL, version TEXT,
  notes TEXT NOT NULL DEFAULT '', runs TEXT NOT NULL DEFAULT '', slices_json TEXT NOT NULL DEFAULT '[]', commit_id TEXT, created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL, released_at INTEGER, UNIQUE (project, milestone));
CREATE TABLE sessions (id TEXT PRIMARY KEY, agent_name TEXT NOT NULL, runner_kind TEXT NOT NULL, runner_session_id TEXT, parent_session_id TEXT,
  dispatch_id TEXT, state TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, done_at INTEGER, first_line TEXT);
CREATE TABLE project_chats (project TEXT PRIMARY KEY, session_id TEXT NOT NULL, created_at INTEGER NOT NULL);
CREATE TABLE runs (id TEXT PRIMARY KEY, objective TEXT NOT NULL, coordinator_session_id TEXT NOT NULL, spec_path TEXT, state TEXT NOT NULL,
  created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, ended_at INTEGER);
CREATE TABLE tasks (id TEXT PRIMARY KEY, run_id TEXT NOT NULL, title TEXT NOT NULL, role TEXT NOT NULL, state TEXT NOT NULL, result_json TEXT,
  created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
CREATE TABLE dispatches (id TEXT PRIMARY KEY, task_id TEXT NOT NULL, attempt INTEGER NOT NULL, agent_name TEXT NOT NULL, session_id TEXT,
  state TEXT NOT NULL, outcome TEXT, last_error TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, ended_at INTEGER, UNIQUE (task_id, attempt));
CREATE TABLE turns (id TEXT PRIMARY KEY, session_id TEXT NOT NULL, ordinal INTEGER NOT NULL, source TEXT NOT NULL, state TEXT NOT NULL,
  stop_reason TEXT, created_at INTEGER NOT NULL, started_at INTEGER, ended_at INTEGER, input_tokens INTEGER, cache_read_tokens INTEGER,
  output_tokens INTEGER, cache_write_tokens INTEGER, UNIQUE (session_id, ordinal));
CREATE TABLE items (session_id TEXT NOT NULL, item_id TEXT NOT NULL, turn_id TEXT, ordinal INTEGER NOT NULL, revision INTEGER NOT NULL,
  kind TEXT NOT NULL, payload_json TEXT NOT NULL, hidden INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
  PRIMARY KEY (session_id, item_id), UNIQUE (session_id, ordinal));
CREATE TABLE messages (sequence INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL UNIQUE, run_id TEXT NOT NULL, sender TEXT NOT NULL,
  recipient TEXT NOT NULL, type TEXT NOT NULL, subject TEXT NOT NULL, body TEXT NOT NULL, read INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL, delivered_at INTEGER);
CREATE TABLE slice_events (seq INTEGER PRIMARY KEY AUTOINCREMENT, slice_id TEXT NOT NULL, run_id TEXT, at INTEGER NOT NULL, kind TEXT NOT NULL,
  state TEXT, text TEXT NOT NULL DEFAULT '', actor TEXT NOT NULL DEFAULT 'relay');
CREATE TABLE investigations (id TEXT NOT NULL, project TEXT NOT NULL, milestone TEXT NOT NULL, n INTEGER NOT NULL, question TEXT NOT NULL,
  mode TEXT NOT NULL, task_id TEXT, agent TEXT, answer TEXT, short_answer TEXT, report_path TEXT, created_at INTEGER NOT NULL, answered_at INTEGER,
  PRIMARY KEY (project, id));
CREATE TABLE decisions (id TEXT NOT NULL, project TEXT NOT NULL, milestone TEXT NOT NULL, n INTEGER NOT NULL, sentence TEXT NOT NULL,
  reason TEXT NOT NULL, investigation_id TEXT, created_at INTEGER NOT NULL, PRIMARY KEY (project, id));
CREATE TABLE proposals (id TEXT PRIMARY KEY, kind TEXT NOT NULL, agent TEXT NOT NULL, session_id TEXT, payload_json TEXT NOT NULL,
  state TEXT NOT NULL, created_at INTEGER NOT NULL, resolved_at INTEGER);
CREATE TABLE standing_answers (key TEXT PRIMARY KEY, label TEXT NOT NULL, value TEXT NOT NULL, created_at INTEGER NOT NULL);
CREATE TABLE knowledge_deliveries (session_id TEXT NOT NULL, pack_name TEXT NOT NULL, pack_hash TEXT NOT NULL, delivered_at INTEGER NOT NULL,
  PRIMARY KEY (session_id, pack_name, pack_hash));
CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, applied_at INTEGER NOT NULL);
${USAGE_TABLE}
CREATE TABLE git_actions (id INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER NOT NULL, kind TEXT NOT NULL, text TEXT NOT NULL);
CREATE TABLE drafts (session_id TEXT PRIMARY KEY, text TEXT NOT NULL, updated_at INTEGER NOT NULL);
CREATE TABLE gates (id TEXT PRIMARY KEY, task_id TEXT NOT NULL);
CREATE TABLE loops (id TEXT PRIMARY KEY, run_id TEXT NOT NULL);
CREATE TABLE milestones (id TEXT PRIMARY KEY, project TEXT NOT NULL, key TEXT NOT NULL);
CREATE TABLE review_findings (id INTEGER PRIMARY KEY AUTOINCREMENT, run_id TEXT NOT NULL);
CREATE TABLE reviews (id TEXT PRIMARY KEY, run_id TEXT NOT NULL);
CREATE TABLE slice_checks (slice_id TEXT NOT NULL, check_id TEXT NOT NULL, PRIMARY KEY (slice_id, check_id));
CREATE TABLE slice_prs (run_id TEXT PRIMARY KEY, spec_path TEXT NOT NULL);
CREATE TABLE plan_exports (project TEXT NOT NULL, path TEXT NOT NULL, hash TEXT NOT NULL, PRIMARY KEY (project, path));
CREATE TABLE plan_lists (project TEXT NOT NULL, path TEXT NOT NULL, title TEXT NOT NULL DEFAULT '', PRIMARY KEY (project, path));
CREATE TABLE milestone_tags (project TEXT NOT NULL, milestone_id TEXT NOT NULL, n INTEGER NOT NULL, created_at INTEGER NOT NULL,
  PRIMARY KEY (project, milestone_id));
CREATE TABLE delivered_seen (slice_id TEXT PRIMARY KEY, seen_at INTEGER NOT NULL);
PRAGMA user_version = 78;
`;

const P = '/work/p1';
const M1 = '.relay/milestones/M1';
const M19 = '.relay/milestones/M19';

const DATA = `
INSERT INTO plan_milestones (project, position, id, title, line, section) VALUES
  ('${P}', 0, 'M1', 'Fast tests', 3, '## M1: Fast tests\n\n- Status: active\n- Purpose: Green in two minutes.\n'),
  ('${P}', 1, 'M19', 'A responsive engine', 9, '## M19: A responsive engine\n');
INSERT INTO plan_slices (project, list_path, position, slice_id, spec_file, spec_path, title, checked, depends_json, lanes_json, line, line_text) VALUES
  ('${P}', '${M1}/roadmap.md', 0, '045bdb1c076e6e80', '01-fix.md', '${M1}/01-fix.md', 'Fix tests', 1, '[]', '["src/**"]', 1, '- [x] Fix'),
  ('${P}', '${M1}/roadmap.md', 1, '7b96e5ff9fc05f98', '02-speed.md', '${M1}/02-speed.md', 'Speed up', 0, '["01-fix.md","99-gone.md"]', '[]', 2, '- [ ] Speed'),
  ('${P}', '${M19}/roadmap.md', 0, '5e675a4d5a2618d7', '06-views.md', '${M19}/06-views.md', 'No view rebuilt for nothing', 1, '[]', '[]', 1, '- [x] Views');
INSERT INTO plan_specs (project, path, title, front, body, created_at, updated_at) VALUES
  ('${P}', '${M1}/01-fix.md', 'Fix tests', 'kind: bugfix', '# Fix tests', 10, 10),
  ('${P}', '${M1}/02-speed.md', 'Speed up', '', '# Speed up', 10, 10),
  ('${P}', '${M19}/06-views.md', 'Views', 'kind: feature', '# Views', 10, 10);
INSERT INTO plan_tasks VALUES ('${P}', '${M1}/01-fix.md', 0, 'Fix the failing test', 1), ('${P}', '${M1}/02-speed.md', 0, 'Profile', 0);
INSERT INTO plan_checks VALUES ('${P}', '${M1}/01-fix.md', 0, 'suite-green', 'The suite is green', 'tests', 1),
  ('${P}', '${M1}/01-fix.md', 1, 'suite-green', 'Said twice', 'tests', 0), ('${P}', '${M19}/06-views.md', 0, 'no-rebuild', 'Nothing rebuilt', NULL, 0);
INSERT INTO slices VALUES ('5dd9ae54-baa8-4e04-b8fa-b8c4316f2c49', '${P}', '${M1}/01-fix.md', 'done', 'run-1', 20, 900, 'risky', 'merged'),
  ('2e775a9d-82eb-41d8-8d56-a393fb6b9afa', '${P}', '${M19}/06-views.md', 'building', 'run-2', 30, 950, 'normal', 'merged');
INSERT INTO releases (id, project, milestone, title, state, version, runs, slices_json, created_at, updated_at, released_at) VALUES
  ('rel-1', '${P}', 'M1', 'M1 release', 'released', 'v2.2.1', 'Builds the image', '["${M1}/01-fix.md"]', 960, 970, 980);
INSERT INTO sessions VALUES ('lead', 'Lead', 'claude', 'th-1', NULL, NULL, 'idle', 1, 5000, NULL, 'Lead'),
  ('coder', 'Coder', 'Claude Code', NULL, 'lead', 'd-build', 'ended', 900, 3000, 3000, 'Build'),
  ('rev', 'Reviewer', 'antigravity', NULL, 'lead', 'd-review', 'ended', 2050, 3000, 3000, 'Review'),
  ('odd', 'Writer', 'cursor', NULL, NULL, NULL, 'ended', 50, 60, 60, NULL);
INSERT INTO project_chats VALUES ('${P}', 'lead', 1);
INSERT INTO runs VALUES ('run-1', 'Build the slice ${M1}/01-fix.md', 'lead', '${M1}/01-fix.md', 'completed', 900, 3100, 3100),
  ('run-2', 'Build the slice ${M19}/06-views.md', 'lead', '${M19}/06-views.md', 'stopped', 400, 450, 450),
  ('run-3', 'Build the slice ${M19}/02-settle.md', 'lead', '${M19}/02-settle.md', 'stopped', 500, 550, 550);
INSERT INTO tasks VALUES ('t-build', 'run-1', 'Fix tests', 'build', 'completed', '{"summary":"done"}', 950, 2000),
  ('t-review', 'run-1', 'Check: Fix tests', 'review', 'completed', '{"summary":"ok","verdict":"approved_with_fixes"}', 2050, 3000);
INSERT INTO dispatches VALUES ('d-build', 't-build', 1, 'Coder', 'coder', 'succeeded', 'succeeded', NULL, 1000, 2000, 2000),
  ('d-crash', 't-review', 1, 'Reviewer', 'rev', 'failed', 'failed', 'crashed', 2060, 2080, 2080),
  ('d-review', 't-review', 2, 'Reviewer', 'rev', 'succeeded', 'succeeded', NULL, 2100, 3000, 3000);
INSERT INTO turns VALUES ('tn-lead', 'lead', 1, 'user', 'ended', NULL, 100, 100, 200, 5, 0, 7, 0),
  ('tn-build', 'coder', 1, 'dispatch', 'ended', NULL, 1500, 1500, 1900, 100, 50, 30, 0),
  ('tn-late', 'coder', 2, 'mail', 'ended', NULL, 2500, 2500, 2600, NULL, NULL, NULL, NULL),
  ('tn-review', 'rev', 1, 'dispatch', 'ended', NULL, 2200, 2200, 2900, 40, 0, 9, 0);
INSERT INTO items VALUES ('coder', 'i-1', 'tn-build', 1, 1, 'text', '{"text":"small"}', 0, 1500, 1500),
  ('coder', 'i-2', 'tn-build', 2, 1, 'tool', json_object('out', printf('%.6000c', 'x')), 0, 1600, 1600);
INSERT INTO messages (id, run_id, sender, recipient, type, subject, body, read, created_at, delivered_at) VALUES
  ('mail-1', 'run-1', 'coder', 'lead', 'report', 'Done', 'Built it', 1, 2000, 2001),
  ('mail-2', 'run-1', 'relay', 'lead', 'escalation', 'Ended without reporting', 'The reviewer stopped', 0, 2900, NULL),
  ('mail-3', 'run-1', 'ghost', 'nobody', 'note', '', 'Lost', 0, 2950, NULL);
INSERT INTO slice_events (slice_id, run_id, at, kind, state, text) VALUES
  ('5dd9ae54-baa8-4e04-b8fa-b8c4316f2c49', 'run-1', 900, 'state', 'building', ''),
  ('5dd9ae54-baa8-4e04-b8fa-b8c4316f2c49', 'run-1', 3100, 'state', 'done', ''),
  ('2e775a9d-82eb-41d8-8d56-a393fb6b9afa', 'run-2', 400, 'state', 'building', ''),
  ('2e775a9d-82eb-41d8-8d56-a393fb6b9afa', 'run-2', 440, 'state', 'failed', 'it was stopped before it was built'),
  ('2e775a9d-82eb-41d8-8d56-a393fb6b9afa', 'run-2', 450, 'state', NULL, 'put back to Planned');
INSERT INTO investigations VALUES ('M19/i1', '${P}', 'M19', 1, 'Why is it slow?', 'research', 't-review', 'Researcher', 'Rebuilds', 'Rebuilds', NULL, 300, 350);
INSERT INTO decisions VALUES ('M19/d1', '${P}', 'M19', 1, 'Rebuild only what changed', 'Cheaper', 'M19/i1', 360);
INSERT INTO proposals VALUES ('pr-1', 'note', 'Coder', 'coder', '{}', 'accepted', 2000, 2100);
INSERT INTO standing_answers VALUES ('push', 'Push to main', 'no', 5);
INSERT INTO knowledge_deliveries VALUES ('coder', 'v3-architecture', 'abc', 950), ('gone', 'v3-architecture', 'abc', 950);
INSERT INTO schema_migrations VALUES (78, 1);
INSERT INTO usage_limits VALUES ('claude', 'Weekly limit', 60, 9000, NULL, 2000, 2000), ('antigravity', 'Gemini · 5-hour limit', 12, 0, 'ok', 2000, 2000),
  ('claude', 'Opus · Weekly limit', 30, 9000, NULL, 1500, 1500);
INSERT INTO git_actions (at, kind, text) VALUES (1, 'merge', 'merged run-1');
INSERT INTO plan_exports VALUES ('${P}', '${M1}/roadmap.md', 'h'); INSERT INTO plan_lists VALUES ('${P}', '${M1}/roadmap.md', 'M1');
INSERT INTO milestone_tags VALUES ('${P}', 'M1', 1, 980); INSERT INTO delivered_seen VALUES ('5dd9ae54-baa8-4e04-b8fa-b8c4316f2c49', 990);
`;

const SETTINGS = {
  theme: 'graphite',
  notify: false,
  notifyEvents: { failures: false, sliceCompleted: true },
  'modelTiers.fast': 'Claude Code/haiku, Antigravity/gemini-4-hydrogen, Cursor/composer',
  'modelTiers.standard': 'Claude Code/opus, Antigravity/gemini-4-neon',
  'modelTiers.deep': 'Antigravity/gemini-4-neon, Claude Code/fable, Codex/',
  'modelTiers.standardEffort': 'medium',
  'modelTiers.deepEffort': 'high',
  'fallbacks.switchAtPercent': 90,
  agents: {
    'Claude Code': { command: 'npx', args: ['@agentclientprotocol/claude-agent-acp@0.113.0'], env: {} },
    'Open Code': { command: 'npx', args: ['-y', 'opencode-ai', 'acp'], env: { OPENCODE_MODE: 'acp' } },
    'Shell Tool': { command: 'sh -c "x; y"', args: [], env: {} },
    'Open Code!': { command: 'opencode', args: ['acp'], env: {} },
    'Loose Args': { command: 'tool', args: 'acp' },
  },
  'knowledge.checkSources': true, 'knowledge.deepWhenShareFlagged': true, 'knowledge.deepPerDay': 0,
  'knowledge.deepBelowUsagePercent': 50, 'knowledge.quickRunsOn': 'Claude Code/haiku', 'knowledge.deepRunsOn': 'Claude Code/opus',
};

const AGENTS: Record<string, string> = {
  'Coder.agent.md': '---\nname: Coder\ndescription: Builds features\neffort: medium\ntier: standard\n---\nYou are the Coder.\n',
  'Auditor.agent.md': '---\nname: Auditor\ndescription: "Audits data flows"\nagent: Claude Code\nmodel: fable\naccess: read-only\n'
    + 'fallbacks: [Antigravity/gemini-4-carbon]\nknowledge: [security, v3-architecture]\ntier: deep\n---\nYou audit.\n',
};

/** Writes the synthetic v2 home under `root` (a fresh temporary folder) and returns its path. */
export function writeV2Home(root: string): string {
  const home = join(root, 'v2');
  mkdirSync(join(home, 'agents'), { recursive: true });
  mkdirSync(join(home, 'global'), { recursive: true });
  mkdirSync(join(home, 'projects', 'p1'), { recursive: true });
  writeFileSync(join(home, 'settings.json'), JSON.stringify(SETTINGS, null, 2));
  writeFileSync(join(home, 'projects.json'), JSON.stringify([{ id: 'p1', root: P, name: 'p1', addedAt: 1 }]));
  writeFileSync(join(home, 'push-subscriptions.json'), JSON.stringify([{ endpoint: 'https://push.example/1', keys: { p256dh: 'k', auth: 'a' } }]));
  for (const [name, text] of Object.entries(AGENTS)) writeFileSync(join(home, 'agents', name), text);
  const global = new DatabaseSync(join(home, 'global', 'relay.db'));
  global.exec(`${USAGE_TABLE} INSERT INTO usage_limits VALUES ('claude', ' Weekly limit ', 40, 8000, NULL, 1000, 1000);`);
  global.close();
  const project = new DatabaseSync(join(home, 'projects', 'p1', 'relay.db'));
  project.exec(`BEGIN; ${SCHEMA} ${DATA} COMMIT;`);
  project.close();
  return home;
}

// Verbatim from the live v2 Relay project's records/knowledge/foundation-register/README.md.
export const V2_FOUNDATION_DESCRIPTION = 'The 51 numbered issues from the December 2026 foundation reviews (M19/i2), each with its severity and '
  + 'the milestone that owns it. Read before planning any slice in M15, M16, M19, M21, M22, M23 or M24.';
const FOUNDATION_README = `---\ntitle: Foundation register\ndescription: ${V2_FOUNDATION_DESCRIPTION}\ninclude: []\n---\n# Foundation register\n\n`
  + `${V2_FOUNDATION_DESCRIPTION}\n\n<!-- Contents below are kept up to date by Relay -->\n\n## Contents\n\n- \`notes.md\`: Notes (~1.8k tokens)\n`
  + '- `register.md`: Foundation register (~2.6k tokens)\n\nAbout 4.4k tokens in all.\n';
// The live architecture-and-layer-boundaries README's head, with a quoted description, a ./ path, a folder/ and a home path.
const LAYERS_README = '---\ntitle: Architecture and layer boundaries\ndescription: "Relay\'s layered architecture: boundaries."\n'
  + 'include: [src/shared, ./webpack.config.js, docs/, ~/shared]\neveryone: true\n---\n# Layers\n\n<!-- Contents below are kept up to date by Relay -->\n\n## Contents\n';

/**
 * v2 knowledge areas (folder name to `name: text` files) in every README shape the migrator converts: a description,
 * `include` paths, `include: []`, `everyone: true`, a date and a commit `verified`, the contents list, a non-`.md` file.
 */
export const V2_PACKS: Record<string, Record<string, string>> = {
  'foundation-register': { 'README.md': FOUNDATION_README, 'notes.md': '# Notes\n', 'register.md': '# Register\n' },
  layers: { 'README.md': LAYERS_README, 'overview.md': '# Overview\n', 'diagram.png': 'png' },
  dated: { 'README.md': '---\ntitle: "Dated \\"pack\\""\ninclude: [backend]\nverified: 2026-12-04\n---\n# Dated\n', 'a.md': '---\nverified: 2026-12-02\n---\n# A\n' },
  checked: { 'README.md': '---\ntitle: Checked\ninclude: [src]\nverified: 0114675\n---\n# Checked\n' },
};

/** Writes pack folders of `name: text` files under `dir`. */
export function writeV2Packs(dir: string, packs: Record<string, Record<string, string>>): void {
  for (const [pack, files] of Object.entries(packs)) {
    mkdirSync(join(dir, pack), { recursive: true });
    for (const [file, text] of Object.entries(files)) writeFileSync(join(dir, pack, file), text);
  }
}

/** Every file under `dir` with the SHA-256 of its bytes, so any write, new file or removal shows. */
export function snapshot(dir: string): Record<string, string> {
  const files = readdirSync(dir, { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile());
  return Object.fromEntries(files.map((entry) => {
    const path = join(entry.parentPath, entry.name);
    return [path, createHash('sha256').update(readFileSync(path)).digest('hex')];
  }));
}
