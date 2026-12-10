// One v2 project store (`relay.db`, read-only) migrated into a fresh v3 project folder: `project.db`, `blobs/` for
// payloads too large to keep inline, and `records/` exported from the migrated roadmap.
import { mkdirSync, statSync } from 'node:fs';
import type { DatabaseSync } from 'node:sqlite';
import { dirname, join } from 'node:path';
import { markToolCallSummariesBackfilled, toolCallSummary } from '../blobs/payloads';
import { pruneWorkerItems } from '../blobs/retention';
import { indexInlineMessages, markBlobSearchIndexed, upsertItemSearch, type SearchableItem } from '../blobs/search';
import { BlobStore } from '../blobs/store';
import type { SqlConnection } from '../migrations/runner';
import { openProjectDatabase } from '../project/database';
import { RoadmapExporter } from '../roadmap/export';
import {
  closeUnclosedEvents, EMPTY_TABLES, healDanglingSpecPaths, healMailSenders, reportRetiredRows, reportUnknownRunners, reportUnmatchedTurns,
  SHADOW_TABLES,
} from './anomalies';
import { assertIntegrity } from './integrity';
import { migrateKnowledge } from './knowledge';
import type { MigrationReport, ProjectReport } from './report';
import { ROADMAP_TABLES, migrateRoadmap } from './roadmap';
import { readV2ProjectSetup, SETUP_TABLES, writeV2ProjectSetup, type SetupLines } from './setup';
import { attachReadOnly, tablesOf } from './source';
import { migrateWork, WORK_TABLES } from './work';

/** v2 tables a project's migration needs, and the ones it settles otherwise: the set-up's own (read when there, on a
 * connection of their own), v2's migration log, and the usage limits already consolidated into `global.db`. */
const READ_TABLES = [...ROADMAP_TABLES, ...WORK_TABLES];
const SETTLED_TABLES = new Set([...READ_TABLES, ...SETUP_TABLES, ...EMPTY_TABLES, ...SHADOW_TABLES, 'schema_migrations', 'usage_limits']);

/**
 * Migrates the v2 store at `v2Store` into the v3 project folder `dir` (created fresh), with the v2 knowledge folder
 * (the first of `knowledgeSources` that exists) as its `knowledge/` packs; returns what it holds now.
 */
export async function migrateProject(
  projectId: string, v2Store: string, knowledgeSources: readonly string[], dir: string, now: () => number, report: MigrationReport,
): Promise<ProjectReport> {
  mkdirSync(dir, { recursive: true });
  const conn = openProjectDatabase(join(dir, 'project.db'), now);
  try {
    attachReadOnly(conn.db, v2Store, 'v2');
    const tables = tablesOf(conn.db, 'v2');
    const missing = READ_TABLES.filter((table) => !tables.has(table));
    if (missing.length > 0) throw new Error(`v2 store ${v2Store} is not a supported layout: it lacks ${missing.join(', ')}`);
    const { user_version: v2SchemaVersion } = conn.db.prepare('PRAGMA v2.user_version').get() as { user_version: number };
    const at = now();
    const lines: SetupLines = { copied: [], skipped: [], unmapped: [] };
    const setup = readV2ProjectSetup(dirname(v2Store), lines);
    conn.transaction(() => {
      conn.db.exec('PRAGMA defer_foreign_keys = ON');
      migrateRoadmap(conn.db, at, report);
      migrateWork(conn.db);
      healMailSenders(conn.db, report);
      healDanglingSpecPaths(conn.db, report);
      closeUnclosedEvents(conn.db, report);
      reportUnknownRunners(conn.db, report);
      reportUnmatchedTurns(conn.db, report);
      reportRetiredRows(conn.db, tables, report);
      writeV2ProjectSetup(conn, setup, { mode: 'replace', at, lines });
    });
    report.anomalies.push(...lines.unmapped.map((line) => `project ${projectId} set-up: ${line} not carried`));
    const blobs = new BlobStore(join(dir, 'blobs'));
    const pruned = pruneWorkerItems(conn, blobs, at);
    externalizePayloads(conn, blobs);
    const notCarried = uncarriedTables(conn.db, tables);
    conn.db.exec('DETACH DATABASE v2');
    conn.db.exec('VACUUM; PRAGMA wal_checkpoint(TRUNCATE)');
    assertIntegrity(conn.db, `project ${projectId}`);
    await exportRecords(conn, join(dir, 'records'), report);
    const knowledgePacks = migrateKnowledge(knowledgeSources, join(dir, 'knowledge'), report);
    const counts = { ...countRows(conn.db), blobs: blobs.list().length, knowledgePacks };
    const sizes = { v2Bytes: statSync(v2Store).size, dbBytes: statSync(join(dir, 'project.db')).size, blobBytes: blobBytes(conn.db) };
    return { id: projectId, v2SchemaVersion, counts, pruned: { sessions: pruned.sessions, items: pruned.items }, sizes, notCarried };
  } finally {
    conn.db.close();
  }
}

/** Each item left without its payload by `migrateWork` (too large to keep inline), with that payload from the v2 store. */
const OVERSIZED = `SELECT n.id, n.session_id AS sessionId, n.kind, n.hidden, v.payload_json AS payload FROM items AS n
  JOIN v2.items AS v ON v.session_id = n.session_id AND v.item_id = n.item_key WHERE n.payload_json IS NULL ORDER BY n.id`;
const REFERENCE = 'INSERT INTO item_blobs (item_id, hash, size_bytes) VALUES (?, ?, ?)';
const SUMMARY = 'UPDATE items SET payload_json = ? WHERE id = ?';

/**
 * Indexes the retained inline messages for chat search, then moves each payload too large to keep inline to blobs/,
 * streamed one row at a time and referenced (and indexed, while it is in memory), all in one transaction; the item
 * keeps the times v2 gave it. A `tool_call` keeps its `toolCallSummary` inline, written once the walk is done.
 */
function externalizePayloads(conn: SqlConnection, blobs: BlobStore): void {
  conn.transaction(() => {
    indexInlineMessages(conn); // after pruning, so no pruned worker's messages are indexed only to be deleted
    const reference = conn.prepare(REFERENCE);
    const summaries: [string, number][] = [];
    for (const row of conn.prepare(OVERSIZED).iterate()) {
      const { payload, ...item } = row as unknown as SearchableItem & { payload: string | null };
      const blob = blobs.put(String(payload));
      reference.run(item.id, blob.hash, blob.sizeBytes);
      upsertItemSearch(conn, item, payload);
      if (item.kind === 'tool_call') summaries.push([toolCallSummary(String(payload)), item.id]);
    }
    const summarize = conn.prepare(SUMMARY);
    for (const [summary, id] of summaries) summarize.run(summary, id);
    markBlobSearchIndexed(conn);
    markToolCallSummariesBackfilled(conn);
  });
}

/** v2 tables holding rows this core neither carries nor retires, by name, so nothing is left behind unseen. */
function uncarriedTables(db: DatabaseSync, tables: ReadonlySet<string>): string[] {
  return [...tables]
    .filter((table) => !SETTLED_TABLES.has(table))
    .filter((table) => db.prepare(`SELECT EXISTS (SELECT 1 FROM v2."${table}") AS held`).get()?.['held'] === 1)
    .sort();
}

/**
 * Writes every migrated milestone and slice to `records/` through the roadmap's own exporter. Noting a change schedules
 * the exporter's own export on the next `setImmediate`; it is let run first (those run in order), so the final flush
 * waits for it, retries what it could not write and rejects if that fails, and nothing is left scheduled to run
 * against the database once it is closed.
 */
async function exportRecords(conn: SqlConnection, recordsDir: string, report: MigrationReport): Promise<void> {
  const exporter = new RoadmapExporter(conn, recordsDir, (error) => report.anomalies.push(`records export: ${String(error)}`));
  for (const table of ['milestones', 'slices']) {
    for (const row of conn.prepare(`SELECT id FROM ${table} ORDER BY id`).all()) exporter.noteChange({ table, entityId: String(row['id']) });
  }
  await new Promise<void>((resolve) => setImmediate(resolve));
  await exporter.flush();
}

/** The bytes held in blobs/, each stored payload counted once however many items share it. */
function blobBytes(db: DatabaseSync): number {
  return Number(db.prepare('SELECT coalesce(sum(size_bytes), 0) AS bytes FROM (SELECT DISTINCT hash, size_bytes FROM item_blobs)').get()?.['bytes']);
}

type RowCounts = Omit<ProjectReport['counts'], 'blobs' | 'knowledgePacks'>;

function countRows(db: DatabaseSync): RowCounts {
  return db.prepare(`SELECT (SELECT count(*) FROM milestones) AS milestones, (SELECT count(*) FROM slices) AS slices,
    (SELECT count(*) FROM releases) AS releases, (SELECT count(*) FROM runs) AS runs, (SELECT count(*) FROM step_dispatches) AS dispatches,
    (SELECT count(*) FROM turns) AS turns, (SELECT count(*) FROM items) AS items`).get() as unknown as RowCounts;
}
