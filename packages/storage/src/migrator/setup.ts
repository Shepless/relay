// A v2 project's set-up, read once and written into a v3 project, shared by the full migration (`migrateV2ToV3`), the
// preview import (`importV2Setup`) and the `--setup-only` backfill: the app's and the project's house rules, the project
// check, the release recipe and settings, and the run and build recipes. v2 is only read: its store is attached
// `mode=ro` on a connection of its own.
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import type { SqlConnection } from '../migrations/runner';
import { readProjectChecks, writeProjectChecks } from '../project/checks';
import { convertLegacyRecipe } from '../project/legacy-recipe';
import { readSetup, writeSetup } from '../project/setup';
import { isSecretKey } from './secret-key';
import { attachReadOnly, readJson, tablesOf } from './source';

/**
 * How set-up is written: `replace` writes v2's set-up outright (what v2 lacks is cleared); `fillMissing` writes only
 * what the v3 project does not hold yet, never overwriting a value edited in v3.
 */
export type SetupMode = 'replace' | 'fillMissing';

/** What a set-up write did, one plain line each. */
export interface SetupLines {
  readonly copied: string[];
  readonly skipped: string[];
  readonly unmapped: string[];
}

/** The v2 project's settings carried, all read before anything is written. */
export interface V2ProjectSetup {
  readonly rules: string | null;
  /** The project check; null when v2 has none. */
  readonly check: string | null;
  readonly byItself: boolean | null;
  readonly pullRequests: boolean | null;
  /** The release recipe as `release_target` keeps it: v2's explicit `none` is its own value, undefined when v2 saved none at all. */
  readonly recipe: string | undefined;
  readonly run: Record<string, unknown> | null;
  readonly build: Record<string, unknown> | null;
}

/** v2 store tables only the set-up reads (each optional: an older v2 store may lack it). */
export const SETUP_TABLES = ['baselines', 'project_state'] as const;

/** The consent key an import is recorded under; `roadmap.rules` reads it as `importedFromV2At`. */
const PROVENANCE = 'import:v2';
const UPSERT_CONSENT = `INSERT INTO standing_consents (key, label, value, created_at) VALUES (?, ?, ?, ?)
  ON CONFLICT (key) DO UPDATE SET label = excluded.label, value = excluded.value`;
const INSERT_CONSENT = `INSERT INTO standing_consents (key, label, value, created_at) VALUES (?, ?, ?, ?) ON CONFLICT (key) DO NOTHING`;
const FORGET_CONSENT = 'DELETE FROM standing_consents WHERE key = ?';
const HAS_CONSENT = 'SELECT EXISTS (SELECT 1 FROM standing_consents WHERE key = ?) AS held';
const SETTINGS_ROW = `SELECT house_rules, release_target, release_by_itself, merge_pull_requests, release_policy, delivery_mode
  FROM project_settings WHERE id = 1`;
/** v2 keeps one release recipe per project root (`release.recipe:<root>`); the newest saved is the project's. */
const V2_RECIPE = "SELECT json FROM v2.project_state WHERE key >= 'release.recipe:' AND key < 'release.recipe;' ORDER BY at DESC LIMIT 1";
/** v2's proven baseline (`baselines`, one row per project root): its recipe is the project's check and build recipe. */
const V2_BASELINE = 'SELECT state, recipe_json FROM v2.baselines ORDER BY at DESC LIMIT 1';
/** The build recipe's keys, the same in v2's baseline recipe and v3's `recipe` `build`. */
const BUILD_KEYS = ['install', 'test', 'link', 'copy', 'ports', 'data'] as const;
/** v2's fallback for the project check: an explicit `check-command:` line of the project's rules (`runtime/checks/projectCheck.ts`). */
const CHECK_LINE = /^check-command\s*:\s*(.+)$/i;
/** The v2 project settings (`records/settings.json`) the set-up carries. */
const BY_ITSELF = 'release.byItself';
const PULL_REQUESTS = 'merge.pullRequests';
/** The column the engine reads for each v2 flag, written with it: the value for the flag on, and for off (the default). */
const READ_AS = {
  release_by_itself: { column: 'release_policy', on: 'auto_on_milestone', off: 'manual' },
  merge_pull_requests: { column: 'delivery_mode', on: 'pull_request', off: 'direct' },
} as const;

/** What v2's store holds for the set-up: its release recipe and its baseline's recipe (when one is proven). */
interface V2Store {
  readonly recipe: string | undefined;
  readonly baseline: Record<string, unknown> | undefined;
}

/** The v3 project's settings row, as `fillMissing` reads it. */
interface SettingsRow {
  house_rules: string | null;
  release_target: string | null;
  release_by_itself: number;
  merge_pull_requests: number;
  release_policy: string;
  delivery_mode: string;
}

/**
 * Copies the v2 app house rules (`<v2Home>/rules.md`) to `<v3Home>/rules.md`; `fillMissing` keeps a v3 file already
 * there.
 */
export function migrateAppRules(v2Home: string, v3Home: string, mode: SetupMode, lines: SetupLines): void {
  const file = join(v2Home, 'rules.md');
  if (!existsSync(file)) return void lines.skipped.push('app house rules (v2 has none)');
  const target = join(v3Home, 'rules.md');
  if (mode === 'fillMissing' && existsSync(target)) return void lines.skipped.push('app house rules (v3 already has them)');
  writeFileSync(target, readFileSync(file, 'utf8'));
  lines.copied.push('app house rules');
}

/**
 * The v2 project's set-up (`<v2Home>/projects/<id>`) as v2 itself resolves it: a proven baseline's recipe is the check
 * and the build recipe (`NewCore.testCommand`); without one, the rules' `check-command:` line and `worktrees.json`.
 */
export function readV2ProjectSetup(v2Project: string, lines: SetupLines): V2ProjectSetup {
  const records = join(v2Project, 'records');
  const store = join(v2Project, 'relay.db');
  const rulesFile = join(records, 'rules.md');
  const rules = existsSync(rulesFile) ? readFileSync(rulesFile, 'utf8') : null;
  const { recipe, baseline } = existsSync(store) ? readStore(store) : { recipe: undefined, baseline: undefined };
  const { byItself, pullRequests } = settingsFlags(readJson<Record<string, unknown>>(join(records, 'settings.json'), {}), lines);
  const run = readJson<Record<string, unknown> | null>(join(records, 'run.json'), null);
  const common = { rules, byItself, pullRequests, recipe, run };
  if (baseline !== undefined) return { ...common, check: typeof baseline['test'] === 'string' ? baseline['test'] : null, build: baseline };
  const check = rules === null ? null : checkCommand(rules);
  const copies = copiesOf(readJson<Record<string, unknown> | null>(join(records, 'worktrees.json'), null), lines);
  const build = copies === null && check === null ? null : { ...copies, ...(check === null ? {} : { test: check }) };
  return { ...common, check, build };
}

/**
 * Writes the set-up into the project's settings and consents, and records the import (`import:v2`) at `at`. Runs inside
 * the caller's transaction.
 */
export function writeV2ProjectSetup(conn: SqlConnection, setup: V2ProjectSetup, options: { mode: SetupMode; at: number; lines: SetupLines }): void {
  const { mode, at, lines } = options;
  const fill = mode === 'fillMissing';
  const current = conn.prepare(SETTINGS_ROW).get() as unknown as SettingsRow;
  const held = (key: string): boolean => (conn.prepare(HAS_CONSENT).get(key) as { held: number }).held === 1;
  // An import before per-flag consents carried release.byItself but never merge.pullRequests, so `import:v2` alone
  // closes only the former; each flag written is recorded under its own `import:v2:<flag>` key.
  const flagImported = (column: string): boolean => held(`${PROVENANCE}:${column}`) || (column === 'release_by_itself' && held(PROVENANCE));
  /** A column is open while v3 holds NULL; a flag only before its import, while it and the column it is read as are default. */
  const unset = (column: keyof SettingsRow): boolean => {
    if (column !== 'release_by_itself' && column !== 'merge_pull_requests') return current[column] === null;
    const read = READ_AS[column];
    return !flagImported(column) && current[column] === 0 && current[read.column] === read.off;
  };
  /**
   * One setting: `value` undefined when v2 lacks it (replace then clears a `clearable` one), else written when the
   * mode lets it be. A 0/1 flag has no "unset", hence `unset`; the column it is read as is written with it.
   */
  const apply = (column: keyof SettingsRow, value: string | number | null | undefined, clearable: boolean, copied: string, missing: string): void => {
    const set = (to: string | number | null): void => void conn.prepare(`UPDATE project_settings SET ${column} = ? WHERE id = 1`).run(to);
    if (value === undefined) {
      if (!fill && clearable) set(null);
      return void lines.skipped.push(missing);
    }
    if (fill && !unset(column)) return void lines.skipped.push(`${copied} (v3 already has it)`);
    set(value);
    if (column === 'release_by_itself' || column === 'merge_pull_requests') {
      const read = READ_AS[column];
      conn.prepare(`UPDATE project_settings SET ${read.column} = ? WHERE id = 1`).run(value === 1 ? read.on : read.off);
      conn.prepare(UPSERT_CONSENT).run(`${PROVENANCE}:${column}`, `Imported ${column} from v2`, String(at), at);
    }
    lines.copied.push(copied);
  };
  const flag = (value: boolean | null): number | undefined => (value === null ? undefined : Number(value));

  apply('house_rules', setup.rules ?? undefined, true, 'project house rules', 'project house rules (v2 has none)');
  applyCheck(conn, setup.check, fill, lines);
  apply('release_by_itself', flag(setup.byItself), false, 'release by itself', 'release by itself (v2 leaves it unset)');
  apply('merge_pull_requests', flag(setup.pullRequests), false, 'merge pull requests', 'merge pull requests (v2 leaves it unset)');
  apply('release_target', setup.recipe, false, setup.recipe === '{"kind":"none"}' ? 'release recipe (none: a merge alone)' : 'release recipe', 'release recipe (v2 saved none)');
  keep(conn, 'recipe:run', 'Run recipe', setup.run, options);
  applyBuild(conn, setup.build, options);
  conn.prepare(UPSERT_CONSENT).run(PROVENANCE, 'Imported from v2', String(at), at);
  conn.changed('project_settings', 1);
  conn.changed('standing_consents', PROVENANCE);
}

/** The project check, which lives in `project_checks` as the root check: replace sets or clears it as v2 has it; fill only sets it while v3 has none. */
function applyCheck(conn: SqlConnection, check: string | null, fill: boolean, lines: SetupLines): void {
  if (check === null) {
    if (!fill) writeProjectChecks(conn, []);
    return void lines.skipped.push('project check (v2 names none)');
  }
  if (fill && readProjectChecks(conn).length > 0) return void lines.skipped.push('project check (v3 already has it)');
  writeProjectChecks(conn, [{ cwd: '.', command: check }]);
  lines.copied.push('project check');
}

/** Keeps recipe `key` as v2 has it: replace drops it when v2 has none; fill adds it only when v3 has none. */
function keep(conn: SqlConnection, key: string, label: string, value: Record<string, unknown> | null, options: { mode: SetupMode; at: number; lines: SetupLines }): void {
  const name = label.toLowerCase();
  if (options.mode === 'fillMissing') {
    if (value === null) return void options.lines.skipped.push(`${name} (v2 has none)`);
    const { changes } = conn.prepare(INSERT_CONSENT).run(key, label, JSON.stringify(value), options.at);
    if (Number(changes) === 0) return void options.lines.skipped.push(`${name} (v3 already has it)`);
  } else if (value === null) conn.prepare(FORGET_CONSENT).run(key);
  else conn.prepare(UPSERT_CONSENT).run(key, label, JSON.stringify(value), options.at);
  conn.changed('standing_consents', key);
  said(options.lines, value !== null, name, `${name} (v2 has none)`);
}

/**
 * v2's build recipe as the project's Workspace setup and local files (its test is already the project check, written above).
 * Replace sets or clears them as v2 has it; fill only sets them while v3 holds neither.
 */
function applyBuild(conn: SqlConnection, build: Record<string, unknown> | null, options: { mode: SetupMode; lines: SetupLines }): void {
  const { lines } = options;
  if (build === null && options.mode === 'fillMissing') return void lines.skipped.push('build recipe (v2 has none)');
  const held = readSetup(conn);
  if (options.mode === 'fillMissing' && (held.workspaceCommand !== null || held.localFiles.length > 0)) return void lines.skipped.push('build recipe (v3 already has it)');
  const { workspaceCommand, localFiles } = convertLegacyRecipe(build ?? {}, { hasChecks: true });
  writeSetup(conn, { workspaceCommand, localFiles });
  said(lines, build !== null, 'build recipe', 'build recipe (v2 has none)');
}

/** One report line: `copied` when v2 had the thing, `missing` (as skipped) when it did not. */
function said(lines: SetupLines, had: boolean, copied: string, missing: string): void {
  if (had) lines.copied.push(copied);
  else lines.skipped.push(missing);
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

/** `release.byItself` and `merge.pullRequests` from the v2 project's settings; every other key is named, a secret-like one as skipped. */
function settingsFlags(settings: Record<string, unknown>, lines: SetupLines): { byItself: boolean | null; pullRequests: boolean | null } {
  for (const key of Object.keys(settings).filter((each) => each !== BY_ITSELF && each !== PULL_REQUESTS).sort()) {
    if (isSecretKey(key)) lines.skipped.push(`settings.json ${key} (a secret)`);
    else lines.unmapped.push(`settings.json ${key}`);
  }
  const flag = (key: string): boolean | null => (typeof settings[key] === 'boolean' ? settings[key] : null);
  return { byItself: flag(BY_ITSELF), pullRequests: flag(PULL_REQUESTS) };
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

/** v2's release recipe kinds, each read by the engine's `release_target` fallback (`ProjectIntegrationsStore`). */
const RECIPE_KINDS: readonly unknown[] = ['none', 'tag', 'command', 'registry'];

/** A saved v2 release recipe, as `project_settings.release_target` keeps it; one of no known kind is refused. */
function releaseRecipe(json: string): string {
  const { recipe } = JSON.parse(json) as { recipe?: { kind?: unknown } | null };
  if (typeof recipe !== 'object' || recipe === null || !RECIPE_KINDS.includes(recipe.kind)) throw new Error(`v2's release recipe is not one Relay can read: ${json}`);
  return JSON.stringify(recipe);
}

/** The build recipe of a baseline v2 counts (a recipe, state not `none`), in the keys v3's build recipe takes. */
function baselineRecipe(row: { state: string; recipe_json: string | null } | undefined): Record<string, unknown> | undefined {
  if (row === undefined || row.state === 'none' || row.recipe_json === null) return undefined;
  const recipe = JSON.parse(row.recipe_json) as Record<string, unknown>;
  return Object.fromEntries(BUILD_KEYS.filter((key) => recipe[key] !== undefined && recipe[key] !== null).map((key) => [key, recipe[key]]));
}

/** What a build's copy is linked and given (`worktrees.json`); other keys are named as unmapped. */
function copiesOf(worktrees: Record<string, unknown> | null, lines: SetupLines): { link: string[]; copy: string[] } | null {
  if (worktrees === null) return null;
  const list = (value: unknown): string[] => (Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : []);
  for (const key of Object.keys(worktrees).filter((each) => each !== 'link' && each !== 'copy').sort()) lines.unmapped.push(`worktrees.json ${key}`);
  return { link: list(worktrees['link']), copy: list(worktrees['copy']) };
}
