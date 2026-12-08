// The v2 → v3 migrator core: reads a v2 home (`~/.relay/`) strictly read-only and writes a fresh v3 home beside it.
import { existsSync, mkdirSync, readdirSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { openProjectDatabase } from '../project/database';
import { EMPTY_TABLES, SHADOW_TABLES } from './anomalies';
import { migrateGlobal, v2ProjectStore, type V2Project } from './global';
import { migrateProject } from './project';
import { emptyReport, type MigrationReport } from './report';
import { migrateAppRules, readV2ProjectSetup, writeV2ProjectSetup, type SetupLines } from './setup';

/**
 * Migrates the v2 home `v2Home` into the empty (or absent) folder `v3Home`: `global.db` with all ten built-in
 * workflows, and per v2 project `projects/<id>/` with `project.db`, `blobs/`, `records/` and `knowledge/`. Nothing under `v2Home`
 * is written. Every store is checked whole (`integrity_check` ok, no foreign key violation) before it counts as
 * migrated; on any failure the half-written `v3Home` is removed and the error thrown. Deterministic: the same v2
 * home migrates to the same rows and counts, given the same clock (only workflows' generated ids differ). Returns the migration report.
 */
export async function migrateV2ToV3(v2Home: string, v3Home: string, now: () => number = Date.now): Promise<MigrationReport> {
  if (!statSync(v2Home, { throwIfNoEntry: false })?.isDirectory()) throw new Error(`${v2Home} is not a folder: give the v2 home (e.g. ~/.relay)`);
  if (existsSync(v3Home) && readdirSync(v3Home).length > 0) throw new Error(`${v3Home} is not empty: the migrator writes a fresh v3 home`);
  mkdirSync(v3Home, { recursive: true });
  const report = emptyReport();
  report.retiredTables.push(...EMPTY_TABLES, ...SHADOW_TABLES);
  try {
    migrateAppRules(v2Home, v3Home, 'replace', { copied: [], skipped: [], unmapped: report.anomalies });
    const projects = migrateGlobal(v2Home, join(v3Home, 'global.db'), now, report);
    for (const project of projects) {
      const store = v2ProjectStore(v2Home, project.id);
      if (!existsSync(store)) report.anomalies.push(`project ${project.id} has no v2 store: only its global entry is migrated`);
      else report.projects.push(await migrateProject(project.id, store, knowledgeSources(v2Home, project), join(v3Home, 'projects', project.id), now, report));
    }
  } catch (error) {
    rmSync(v3Home, { recursive: true, force: true });
    throw error;
  }
  return report;
}

/** Where a v2 project keeps its knowledge, in the order v2 used them: its records folder, else the project's `.relay/`. */
const knowledgeSources = (v2Home: string, project: V2Project): string[] =>
  [join(v2Home, 'projects', project.id, 'records', 'knowledge'), join(project.root, '.relay', 'knowledge')];

/** What a `--setup-only` backfill did, per project, one plain line each. */
export interface SetupBackfill {
  readonly app: SetupLines;
  readonly projects: Record<string, SetupLines>;
}

/**
 * Backfills the v2 set-up into an existing v3 home (`relay-migrate-v2-to-v3 --setup-only`): the app house rules, and for
 * each v3 project that v2 also has, the house rules, check, release recipe and settings, and run and build recipes,
 * writing only what v3 does not hold yet (`fillMissing`), so a value edited in v3 stays. Run as often as wanted.
 */
export function backfillV2Setup(v2Home: string, v3Home: string, now: () => number = Date.now): SetupBackfill {
  if (!statSync(v2Home, { throwIfNoEntry: false })?.isDirectory()) throw new Error(`${v2Home} is not a folder: give the v2 home (e.g. ~/.relay)`);
  if (!existsSync(join(v3Home, 'global.db'))) throw new Error(`${v3Home} is not a v3 home: --setup-only fills an existing one`);
  const lines = (): SetupLines => ({ copied: [], skipped: [], unmapped: [] });
  const result: SetupBackfill = { app: lines(), projects: {} };
  migrateAppRules(v2Home, v3Home, 'fillMissing', result.app);
  const projectsDir = join(v3Home, 'projects');
  const ids = existsSync(projectsDir) ? readdirSync(projectsDir, { withFileTypes: true }).filter((entry) => entry.isDirectory()).map((entry) => entry.name).sort() : [];
  for (const id of ids) {
    const v2Project = join(v2Home, 'projects', id);
    const dbFile = join(projectsDir, id, 'project.db');
    if (!statSync(v2Project, { throwIfNoEntry: false })?.isDirectory() || !existsSync(dbFile)) continue;
    const projectLines = lines();
    const setup = readV2ProjectSetup(v2Project, projectLines);
    const conn = openProjectDatabase(dbFile, now);
    try {
      conn.transaction(() => writeV2ProjectSetup(conn, setup, { mode: 'fillMissing', at: now(), lines: projectLines }));
    } finally {
      conn.db.close();
    }
    result.projects[id] = projectLines;
  }
  return result;
}
