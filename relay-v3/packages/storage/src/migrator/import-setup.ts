// The minimum set-up a v3 preview needs from the live v2 Relay, imported again whenever it is run: the house rules (the
// app's and the project's), the knowledge packs, the project check, and the build, run and release recipes. v2 is
// only read (its store attached `mode=ro`); only the v3 home's `rules.md`, the project's `project.db` settings and
// consents, and its `knowledge/` are written. Agents, chats, runs and secrets are never carried.
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import { RPC_CATALOG } from '@relay-v3/contract';
import type { SqlConnection } from '../migrations/runner';
import { openProjectDatabase } from '../project/database';
import { migrateKnowledge } from './knowledge';
import { emptyReport } from './report';
import { attachReadOnly, readJson, tablesOf } from './source';

/** Where the import reads from and writes to. */
interface SetupPlaces {
  /** The v2 home (`~/.relay`), only read. */
  readonly v2Home: string;
  /** The v3 home the preview runs on (`~/.relay-v3-dev`). */
  readonly v3Home: string;
  /** The project's id, the same in both homes. */
  readonly projectId: string;
  /** The project's repository, where a pack's `verified` commit is looked for; without it every pack is stale. */
  readonly repoDir?: string;
  readonly now?: () => number;
}

/** What one import did, one plain line each. */
export interface SetupImport {
  readonly importedAt: number;
  readonly copied: string[];
  readonly skipped: string[];
  readonly unmapped: string[];
}

/** The consent key the import is recorded under; `roadmap.rules` reads it as `importedFromV2At`. */
const PROVENANCE = 'import:v2';
const UPSERT_CONSENT = `INSERT INTO standing_consents (key, label, value, created_at) VALUES (?, ?, ?, ?)
  ON CONFLICT (key) DO UPDATE SET label = excluded.label, value = excluded.value`;
const FORGET_CONSENT = 'DELETE FROM standing_consents WHERE key = ?';
/** v2 keeps one release recipe per project root (`release.recipe:<root>`); the newest saved is the project's. */
const V2_RECIPE = "SELECT json FROM v2.project_state WHERE key >= 'release.recipe:' AND key < 'release.recipe;' ORDER BY at DESC LIMIT 1";
/** v2's proven baseline (`baselines`, one row per project root): its recipe is the project's check and build recipe. */
const V2_BASELINE = 'SELECT state, recipe_json FROM v2.baselines ORDER BY at DESC LIMIT 1';
/** The build recipe's keys, the same in v2's baseline recipe and v3's `build_recipe_save`. */
const BUILD_KEYS = ['install', 'test', 'link', 'copy', 'ports', 'data'] as const;
/** v2's fallback for the project check: an explicit `check-command:` line of the project's rules (`runtime/checks/projectCheck.ts`). */
const CHECK_LINE = /^check-command\s*:\s*(.+)$/i;
const SECRET = /token|secret|password|apikey|api_key|credential/i;
/** v2 home entries that hold secrets or another layer v3 keeps its own way, never carried. */
const NOT_CARRIED: Readonly<Record<string, string>> = {
  agents: 'agents (v3 keeps its own)',
  'vapid.json': 'vapid.json (a secret key)',
  'push-subscriptions.json': 'push-subscriptions.json (secrets)',
};
/** A pack's front matter, at the very start of `pack.md`. */
const HEAD = /^---\r?\n[\s\S]*?\r?\n---\r?\n/;
/** A head's `verified:` line (its commit bare or quoted), with its line end, so taking it out leaves the head whole. */
const VERIFIED = /^verified:[ \t]*(["']?)([0-9a-f]{7,40})\1[ \t]*\r?\n/m;

/** The v2 project's settings the import carries, all read before anything is written. */
interface V2Setup {
  readonly rules: string | null;
  /** The project check; null when v2 has none. */
  readonly check: string | null;
  readonly byItself: boolean | null;
  /** The release recipe as `release_target` keeps it: null for v2's explicit `none`, undefined when v2 saved none at all. */
  readonly recipe: string | null | undefined;
  readonly run: Record<string, unknown> | null;
  readonly build: Record<string, unknown> | null;
}

/** What v2's store holds for the set-up: its release recipe and its baseline's recipe (when one is proven). */
interface V2Store {
  readonly recipe: string | null | undefined;
  readonly baseline: Record<string, unknown> | undefined;
}

/**
 * Imports the v2 project's minimum set-up into the v3 home, replacing what an earlier import wrote: run it as often as
 * wanted, it leaves one copy of each thing. Throws when the v2 project is not there or its set-up does not read;
 * nothing is written then.
 */
export function importV2Setup(places: SetupPlaces): SetupImport {
  const v2Project = join(places.v2Home, 'projects', places.projectId);
  if (!statSync(v2Project, { throwIfNoEntry: false })?.isDirectory()) throw new Error(`${v2Project} is not a v2 project folder`);
  const report: SetupImport = { importedAt: (places.now ?? Date.now)(), copied: [], skipped: [], unmapped: [] };
  const records = join(v2Project, 'records');
  const setup = readV2Setup(records, join(v2Project, 'relay.db'), report);
  const v3Project = join(places.v3Home, 'projects', places.projectId);
  mkdirSync(v3Project, { recursive: true });
  importAppRules(places.v2Home, places.v3Home, report);
  const conn = openProjectDatabase(join(v3Project, 'project.db'), places.now);
  try {
    conn.transaction(() => writeSetup(conn, setup, report));
  } finally {
    conn.db.close();
  }
  importKnowledge(join(records, 'knowledge'), join(v3Project, 'knowledge'), places.repoDir, report);
  for (const [entry, line] of Object.entries(NOT_CARRIED)) if (existsSync(join(places.v2Home, entry))) report.skipped.push(line);
  report.skipped.push('chats and runs (the preview starts its own)');
  return report;
}

function importAppRules(v2Home: string, v3Home: string, report: SetupImport): void {
  const file = join(v2Home, 'rules.md');
  if (!existsSync(file)) return void report.skipped.push('app house rules (v2 has none)');
  writeFileSync(join(v3Home, 'rules.md'), readFileSync(file, 'utf8'));
  report.copied.push('app house rules');
}

/**
 * The project's set-up as v2 itself resolves it: a proven baseline's recipe is the check and the build recipe
 * (`NewCore.testCommand`); without one, the rules' `check-command:` line and `worktrees.json`.
 */
function readV2Setup(records: string, store: string, report: SetupImport): V2Setup {
  const rulesFile = join(records, 'rules.md');
  const rules = existsSync(rulesFile) ? readFileSync(rulesFile, 'utf8') : null;
  const { recipe, baseline } = existsSync(store) ? readStore(store) : { recipe: undefined, baseline: undefined };
  const byItself = releaseByItself(readJson<Record<string, unknown>>(join(records, 'settings.json'), {}), report);
  const run = readJson<Record<string, unknown> | null>(join(records, 'run.json'), null);
  if (baseline !== undefined) {
    const check = typeof baseline['test'] === 'string' ? baseline['test'] : null;
    return { rules, check, byItself, recipe, run, build: baseline };
  }
  const check = rules === null ? null : checkCommand(rules);
  const copies = copiesOf(readJson<Record<string, unknown> | null>(join(records, 'worktrees.json'), null), report);
  const build = copies === null && check === null ? null : { ...copies, ...(check === null ? {} : { test: check }) };
  return { rules, check, byItself, recipe, run, build };
}

/** The project check as v2 read it from the rules; `none` is the owner's word that there is nothing to run. */
function checkCommand(rules: string): string | null {
  for (const line of rules.split(/\r?\n/)) {
    const raw = CHECK_LINE.exec(line.trimEnd())?.[1]?.replace(/\s+#.*$/, '').trim() ?? '';
    const command = /^([`"']).*\1$/.test(raw) ? raw.slice(1, -1).trim() : raw;
    if (command !== '') return /^none$/i.test(command) ? null : command;
  }
  return null;
}

/** `release.byItself` from the v2 project's settings; every other key is named, a secret-like one as skipped. */
function releaseByItself(settings: Record<string, unknown>, report: SetupImport): boolean | null {
  for (const key of Object.keys(settings).filter((each) => each !== 'release.byItself').sort()) {
    if (SECRET.test(key)) report.skipped.push(`settings.json ${key} (a secret)`);
    else report.unmapped.push(`settings.json ${key}`);
  }
  const value = settings['release.byItself'];
  return typeof value === 'boolean' ? value : null;
}

/** v2's store, attached read-only to a database of its own so nothing of it stays on the project's connection. */
function readStore(store: string): V2Store {
  const db = new DatabaseSync(':memory:');
  try {
    attachReadOnly(db, store, 'v2');
    const tables = tablesOf(db, 'v2');
    const saved = tables.has('project_state') ? (db.prepare(V2_RECIPE).get() as { json: string } | undefined) : undefined;
    const proven = tables.has('baselines') ? (db.prepare(V2_BASELINE).get() as { state: string; recipe_json: string | null } | undefined) : undefined;
    return { recipe: saved === undefined ? undefined : releaseRecipe(saved.json), baseline: baselineRecipe(proven) };
  } finally {
    db.close();
  }
}

/** A saved v2 release recipe, checked against v3's contract, as `project_settings.release_target` keeps it. */
function releaseRecipe(json: string): string | null {
  const { recipe } = RPC_CATALOG['release.recipe'].output.parse({ recipe: (JSON.parse(json) as { recipe: unknown }).recipe });
  return recipe.kind === 'none' ? null : JSON.stringify(recipe);
}

/** The build recipe of a baseline v2 counts (a recipe, state not `none`), in the keys v3's build recipe takes. */
function baselineRecipe(row: { state: string; recipe_json: string | null } | undefined): Record<string, unknown> | undefined {
  if (row === undefined || row.state === 'none' || row.recipe_json === null) return undefined;
  const recipe = JSON.parse(row.recipe_json) as Record<string, unknown>;
  return Object.fromEntries(BUILD_KEYS.filter((key) => recipe[key] !== undefined && recipe[key] !== null).map((key) => [key, recipe[key]]));
}

/** What a build's copy is linked and given (`worktrees.json`); other keys are named as unmapped. */
function copiesOf(worktrees: Record<string, unknown> | null, report: SetupImport): { link: string[]; copy: string[] } | null {
  if (worktrees === null) return null;
  const list = (value: unknown): string[] => (Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : []);
  for (const key of Object.keys(worktrees).filter((each) => each !== 'link' && each !== 'copy').sort()) report.unmapped.push(`worktrees.json ${key}`);
  return { link: list(worktrees['link']), copy: list(worktrees['copy']) };
}

/** Writes the project's settings, recipes and the import's own record outright, in one transaction: what v2 lacks is cleared. */
function writeSetup(conn: SqlConnection, setup: V2Setup, report: SetupImport): void {
  const set = (column: string, value: string | number | null): void => void conn.prepare(`UPDATE project_settings SET ${column} = ? WHERE id = 1`).run(value);
  set('house_rules', setup.rules);
  said(report, setup.rules !== null, 'project house rules', 'project house rules (v2 has none)');
  set('check_command', setup.check);
  said(report, setup.check !== null, 'project check', 'project check (v2 names none)');
  if (setup.byItself !== null) set('release_by_itself', Number(setup.byItself));
  said(report, setup.byItself !== null, 'release by itself', 'release by itself (v2 leaves it unset)');
  if (setup.recipe !== undefined) set('release_target', setup.recipe);
  said(report, setup.recipe !== undefined, setup.recipe === null ? 'release recipe (none: a merge alone)' : 'release recipe', 'release recipe (v2 saved none)');
  keep(conn, 'recipe:run', 'Run recipe', setup.run, report);
  keep(conn, 'recipe:build', 'Build recipe', setup.build, report);
  conn.prepare(UPSERT_CONSENT).run(PROVENANCE, 'Imported from v2', String(report.importedAt), report.importedAt);
  conn.changed('project_settings', 1);
  conn.changed('standing_consents', PROVENANCE);
}

/** Keeps recipe `key` as v2 has it, or drops it when v2 has none. */
function keep(conn: SqlConnection, key: string, label: string, value: Record<string, unknown> | null, report: SetupImport): void {
  if (value === null) conn.prepare(FORGET_CONSENT).run(key);
  else conn.prepare(UPSERT_CONSENT).run(key, label, JSON.stringify(value), report.importedAt);
  conn.changed('standing_consents', key);
  said(report, value !== null, label.toLowerCase(), `${label.toLowerCase()} (v2 has none)`);
}

/** One report line: `copied` when v2 had the thing, `missing` (as skipped) when it did not. */
function said(report: SetupImport, had: boolean, copied: string, missing: string): void {
  if (had) report.copied.push(copied);
  else report.skipped.push(missing);
}

/**
 * Replaces each v2 pack's v3 folder with a fresh copy (so a file v2 dropped goes too), then marks stale every pack whose
 * `verified` commit the repository's history does not hold: the line goes, so upkeep checks it again.
 */
function importKnowledge(source: string, dir: string, repoDir: string | undefined, report: SetupImport): void {
  if (!statSync(source, { throwIfNoEntry: false })?.isDirectory()) return void report.skipped.push('knowledge packs (v2 has none)');
  const names = readdirSync(source, { withFileTypes: true }).filter((entry) => entry.isDirectory() && !entry.name.startsWith('.')).map((entry) => entry.name).sort();
  for (const name of names) rmSync(join(dir, name), { recursive: true, force: true });
  const migration = emptyReport();
  migrateKnowledge([source], dir, migration);
  report.unmapped.push(...migration.anomalies);
  const checked = new Map<string, boolean>();
  const known = (commit: string): boolean => {
    if (!checked.has(commit)) checked.set(commit, inHistory(repoDir, commit));
    return checked.get(commit) === true;
  };
  for (const name of names) {
    const file = join(dir, name, 'pack.md');
    const text = readFileSync(file, 'utf8');
    const head = HEAD.exec(text)?.[0] ?? '';
    const commit = VERIFIED.exec(head)?.[2];
    if (commit !== undefined && !known(commit)) {
      writeFileSync(file, head.replace(VERIFIED, '') + text.slice(head.length));
      report.skipped.push(`knowledge pack ${name}: verified ${commit} is not in the repository's history, marked stale`);
    }
    report.copied.push(`knowledge pack ${name}`);
  }
}

/** Whether `commit` is in the history of the repository's checked-out branch. */
function inHistory(repoDir: string | undefined, commit: string): boolean {
  if (repoDir === undefined) return false;
  return spawnSync('git', ['-C', repoDir, 'merge-base', '--is-ancestor', commit, 'HEAD'], { stdio: 'ignore' }).status === 0;
}
