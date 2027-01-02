// Cleaning up project files: the one classifier behind the Clean up sheet's counts (`files.cleanup` `preview`), a manual
// sweep (`run`) and the scheduled auto-clean. A Living Doc, and any file attached to a milestone or slice that is not
// archived, is never eligible for any of them. Deletion goes through the file store, so a file's attachments are
// detached and an upload's `.relay-media` companion goes with it.
import { CLEANUP_BUCKETS, FILES_DELETE_MAX, type RpcOutput } from '@relay-v3/contract';
import { DomainEventsStore, ExternalLinksStore, pruneWorkerItems, sweepOrphanBlobs, type BlobStore, type SqlConnection } from '@relay-v3/storage';
import { setImmediate as yieldToLoop } from 'node:timers/promises';
import { deleteProjectFiles, listProjectFiles } from './store';

type ProjectFile = RpcOutput<'files.list'>['files'][number];
type Buckets = RpcOutput<'files.cleanup'>['buckets'];
export type CleanupBucket = keyof Buckets;

const DAY_MS = 86_400_000;
/** An unlinked upload is offered for a manual clean-up only once this old: the owner may still be about to attach it. */
const UPLOAD_MIN_AGE_MS = 14 * DAY_MS;

/** A Living Doc, a file some milestone or slice that is not archived still uses, or an offline snapshot an external link names. */
const isProtected = (file: ProjectFile, linked: ReadonlySet<string>): boolean =>
  file.kind === 'doc' || linked.has(file.path) || file.attachments.some((attachment) => !attachment.milestoneArchived);

/** The snapshot files external links name, read fresh with each judgement so a link made since a preview still protects. */
const linkedSnapshots = (conn: SqlConnection): ReadonlySet<string> => new Set(new ExternalLinksStore(conn, Date.now).linkedRecordPaths());

/** The one bucket `file` is in, or null: protected, too new, or no bucket's kind. */
function bucketOf(file: ProjectFile, now: number, linked: ReadonlySet<string>): CleanupBucket | null {
  if (isProtected(file, linked)) return null;
  if (file.attachments.length > 0) return 'archivedMilestoneFiles';
  switch (file.kind) {
    case 'screenshot': return 'unlinkedScreenshots';
    case 'upload': return now - file.mtimeMs >= UPLOAD_MIN_AGE_MS ? 'unlinkedUploads14d' : null;
    case 'report':
    case 'design': return 'unlinkedReportsDesigns';
    case 'doc': return null;
  }
}

/** What auto-clean may delete: an unlinked screenshot or upload last changed before `cutoff`. Reports, designs and anything attached stay for the owner to clean by hand. */
const autoEligible = (file: ProjectFile, cutoff: number, linked: ReadonlySet<string>): boolean =>
  !isProtected(file, linked) && file.attachments.length === 0 && (file.kind === 'screenshot' || file.kind === 'upload') && file.mtimeMs < cutoff;

/** `buckets` as `files.cleanup` `run` takes them: 1 or more known buckets, each once. */
export function checkedBuckets(buckets: readonly string[]): readonly CleanupBucket[] {
  if (buckets.length === 0) throw new Error('Name at least one bucket to clean up');
  const unknown = buckets.find((bucket) => !(CLEANUP_BUCKETS as readonly string[]).includes(bucket));
  if (unknown !== undefined) throw new Error(`${unknown} is not a bucket: ${CLEANUP_BUCKETS.join(', ')}`);
  return [...new Set(buckets)] as CleanupBucket[];
}

function tally(files: readonly ProjectFile[], now: number, linked: ReadonlySet<string>): Buckets {
  const stats: Record<CleanupBucket, { count: number; bytes: number }> = {
    unlinkedScreenshots: { count: 0, bytes: 0 }, unlinkedUploads14d: { count: 0, bytes: 0 },
    unlinkedReportsDesigns: { count: 0, bytes: 0 }, archivedMilestoneFiles: { count: 0, bytes: 0 },
  };
  for (const file of files) {
    const bucket = bucketOf(file, now, linked);
    if (bucket === null) continue;
    stats[bucket].count += 1;
    stats[bucket].bytes += file.bytes;
  }
  return stats;
}

/** Deletes `files` in the batches `files.delete` takes; answers what was removed. */
async function remove(conn: SqlConnection, recordsDir: string, files: readonly ProjectFile[], now: () => number): Promise<{ deleted: string[]; freedBytes: number }> {
  const swept = { deleted: [] as string[], freedBytes: 0 };
  const paths = files.map((file) => file.path);
  for (let from = 0; from < paths.length; from += FILES_DELETE_MAX) {
    const batch = await deleteProjectFiles(conn, recordsDir, paths.slice(from, from + FILES_DELETE_MAX), now);
    swept.deleted.push(...batch.deleted);
    swept.freedBytes += batch.freedBytes;
  }
  return swept;
}

/** What each bucket holds now, with the auto-clean window. */
export async function previewCleanup(conn: SqlConnection, recordsDir: string, now: () => number): Promise<RpcOutput<'files.cleanup'>> {
  const { files, retentionDays } = await listProjectFiles(conn, recordsDir);
  return { buckets: tally(files, now(), linkedSnapshots(conn)), retentionDays };
}

/** Deletes every file in `buckets`, judged against the project as it is now (never an earlier preview); answers the buckets as they stand after. */
export async function runCleanup(
  conn: SqlConnection, recordsDir: string, buckets: readonly string[], now: () => number,
): Promise<{ deleted: readonly string[]; freedBytes: number; buckets: Buckets; retentionDays: number | null }> {
  const chosen = checkedBuckets(buckets);
  const { files } = await listProjectFiles(conn, recordsDir);
  const at = now();
  const linked = linkedSnapshots(conn);
  const swept = await remove(conn, recordsDir, files.filter((file) => {
    const bucket = bucketOf(file, at, linked);
    return bucket !== null && chosen.includes(bucket);
  }), now);
  const { buckets: left, retentionDays } = await previewCleanup(conn, recordsDir, now);
  return { ...swept, buckets: left, retentionDays };
}

/** Deletes the unlinked screenshots and uploads older than the auto-clean window; null, doing nothing, when the window is off. */
export async function runAutoCleanup(conn: SqlConnection, recordsDir: string, now: () => number): Promise<{ deleted: readonly string[]; freedBytes: number } | null> {
  const { files, retentionDays } = await listProjectFiles(conn, recordsDir);
  if (retentionDays === null) return null;
  const cutoff = now() - retentionDays * DAY_MS;
  const linked = linkedSnapshots(conn);
  return remove(conn, recordsDir, files.filter((file) => autoEligible(file, cutoff, linked)), now);
}

/**
 * Drops old database rows and the blobs only they used: aged worker transcripts and delivered events, a batch at a time,
 * yielding between batches and stopping early once `stopped`.
 */
async function pruneOldRecords(conn: SqlConnection, blobs: BlobStore, clock: () => number, stopped: () => boolean): Promise<void> {
  const now = clock();
  while (!stopped() && pruneWorkerItems(conn, blobs, now).sessions > 0) await yieldToLoop();
  const events = new DomainEventsStore(conn, blobs);
  let cursor: Parameters<DomainEventsStore['prune']>[1] = null;
  while (!stopped()) {
    const page: ReturnType<DomainEventsStore['prune']> = conn.transaction(() => events.prune(now, cursor));
    sweepOrphanBlobs(conn, blobs, page.candidates);
    cursor = page.cursor;
    if (cursor === null) return;
    await yieldToLoop();
  }
}

/** When the last auto-clean finished, in `standing_consents`: the engine sleeps and wakes, so the cooldown must outlive it. */
const LAST_AUTO_CLEANUP = 'files:lastAutoCleanupAt';
const READ_LAST = 'SELECT CAST(value AS INTEGER) AS at FROM standing_consents WHERE key = ?';
const WRITE_LAST = `INSERT INTO standing_consents (key, label, value, created_at) VALUES (?1, 'Last file auto-clean', ?2, ?3)
  ON CONFLICT (key) DO UPDATE SET value = excluded.value`;
const BOOT_CHECK_MS = 5_000;
const CHECK_EVERY_MS = 6 * 3_600_000;
const COOLDOWN_MS = 24 * 3_600_000;

interface SchedulerPlaces {
  readonly conn: SqlConnection;
  readonly blobs: BlobStore;
  readonly recordsDir: string;
  readonly now: () => number;
  /** Told which files an auto-clean removed, once it has: the chat cards that asked for them settle. */
  readonly onDeleted: (paths: readonly string[]) => void;
}

/**
 * Runs the auto-clean while the engine is awake: once soon after it starts and every 6 hours after, at most once in
 * 24 hours (the last time kept in the project's records) and only while a window is set. Every check also prunes old
 * database records, whatever the file window. Its timers never keep the process alive, and a cold project is never
 * woken for it: it simply runs the next time the project is awake.
 */
export class AutoCleanupScheduler {
  private boot: NodeJS.Timeout | undefined;
  private every: NodeJS.Timeout | undefined;
  private sweeping: Promise<void> | null = null;
  private closed = false;

  constructor(private readonly places: SchedulerPlaces) {}

  start(): void {
    this.boot = setTimeout(() => void this.check(), BOOT_CHECK_MS);
    this.every = setInterval(() => void this.check(), CHECK_EVERY_MS);
    this.boot.unref();
    this.every.unref();
  }

  /** One check: prunes old records and sweeps files, unless a check is under way. Never throws; what failed is tried again at the next check. */
  check(): Promise<void> {
    if (this.closed || this.sweeping !== null) return this.sweeping ?? Promise.resolve();
    this.sweeping = this.maintain().finally(() => (this.sweeping = null));
    return this.sweeping;
  }

  /** Stops the timers and waits for a sweep under way, so the database is not closed beneath it. */
  async close(): Promise<void> {
    this.closed = true;
    clearTimeout(this.boot);
    clearInterval(this.every);
    await this.sweeping;
  }

  private async maintain(): Promise<void> {
    const { conn, blobs, now } = this.places;
    if (!conn.db.isOpen) return; // a session that was never drained
    await this.sweep().catch((error: unknown) => console.error('relay-engine: the file auto-clean failed:', error));
    await pruneOldRecords(conn, blobs, now, () => this.closed)
      .catch((error: unknown) => console.error('relay-engine: pruning old records failed:', error));
  }

  /** Sweeps files unless the last sweep was under 24 hours ago or the window is off. */
  private async sweep(): Promise<void> {
    const { conn, recordsDir, now, onDeleted } = this.places;
    const last = (conn.prepare(READ_LAST).get(LAST_AUTO_CLEANUP) as { at: number } | undefined)?.at;
    if (last !== undefined && now() - last < COOLDOWN_MS) return;
    const swept = await runAutoCleanup(conn, recordsDir, now);
    if (swept === null) return;
    const at = now();
    conn.transaction(() => (conn.prepare(WRITE_LAST).run(LAST_AUTO_CLEANUP, String(at), at), conn.changed('standing_consents', LAST_AUTO_CLEANUP)));
    if (swept.deleted.length > 0) onDeleted(swept.deleted);
  }
}
