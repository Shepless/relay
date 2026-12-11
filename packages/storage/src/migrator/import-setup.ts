// The minimum set-up a v3 preview needs from the live v2 Relay, imported again whenever it is run: the house rules (the
// app's and the project's), the knowledge packs, the project check, and the build, run and release recipes. v2 is
// only read (its store attached `mode=ro`); only the v3 home's `rules.md`, the project's `project.db` settings and
// consents, and its `knowledge/` are written. Agents, chats, runs and secrets are never carried.
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { openProjectDatabase } from '../project/database';
import { migrateKnowledge } from './knowledge';
import { emptyReport } from './report';
import { migrateAppRules, readV2ProjectSetup, writeV2ProjectSetup } from './setup';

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

/** v2 home entries that hold secrets or another layer v3 keeps its own way, never carried. */
const NOT_CARRIED: Readonly<Record<string, string>> = {
  agents: 'agents (standalone agents are retired)',
  'vapid.json': 'vapid.json (a secret key)',
  'push-subscriptions.json': 'push-subscriptions.json (secrets)',
};
/** A pack's front matter, at the very start of `pack.md`. */
const HEAD = /^---\r?\n[\s\S]*?\r?\n---\r?\n/;
/** A head's `verified:` line (its commit bare or quoted), with its line end, so taking it out leaves the head whole. */
const VERIFIED = /^verified:[ \t]*(["']?)([0-9a-f]{7,40})\1[ \t]*\r?\n/m;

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
  const setup = readV2ProjectSetup(v2Project, report);
  const v3Project = join(places.v3Home, 'projects', places.projectId);
  mkdirSync(v3Project, { recursive: true });
  migrateAppRules(places.v2Home, places.v3Home, 'replace', report);
  const conn = openProjectDatabase(join(v3Project, 'project.db'), places.now);
  try {
    conn.transaction(() => writeV2ProjectSetup(conn, setup, { mode: 'replace', at: report.importedAt, lines: report }));
  } finally {
    conn.db.close();
  }
  importKnowledge(join(records, 'knowledge'), join(v3Project, 'knowledge'), places.repoDir, report);
  for (const [entry, line] of Object.entries(NOT_CARRIED)) if (existsSync(join(places.v2Home, entry))) report.skipped.push(line);
  report.skipped.push('chats and runs (the preview starts its own)');
  return report;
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
