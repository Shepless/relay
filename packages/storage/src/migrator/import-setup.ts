// The minimum set-up a v3 preview needs from the live v2 Relay, imported again whenever it is run: the house rules (the
// app's and the project's), the knowledge areas (as Living Docs), the project check, and the build, run and release
// recipes. v2 is only read (its store attached `mode=ro`); only the v3 home's `rules.md`, the project's `project.db`
// settings and consents, and its `records/docs/` are written. Agents, chats, runs and secrets are never carried.
import { existsSync, mkdirSync, statSync } from 'node:fs';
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
  importKnowledge(join(records, 'knowledge'), join(v3Project, 'records', 'docs'), report);
  for (const [entry, line] of Object.entries(NOT_CARRIED)) if (existsSync(join(places.v2Home, entry))) report.skipped.push(line);
  report.skipped.push('chats and runs (the preview starts its own)');
  return report;
}

/** Writes each v2 knowledge area as a Living Doc, replacing the one an earlier import wrote for it. */
function importKnowledge(source: string, dir: string, report: SetupImport): void {
  if (!statSync(source, { throwIfNoEntry: false })?.isDirectory()) return void report.skipped.push('knowledge packs (v2 has none)');
  const migration = emptyReport();
  const docs = migrateKnowledge([source], dir, migration);
  report.unmapped.push(...migration.anomalies);
  report.copied.push(`${docs} Living Docs (from knowledge areas)`);
}
