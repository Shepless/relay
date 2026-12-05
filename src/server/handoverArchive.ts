import { execFile } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

const ARCHIVE_ALLOWED_TOP = new Set(['relay.db', 'records', 'blobs']);

/**
 * Best-effort SQLite WAL checkpoint before reading `relay.db` so recent writes in `relay.db-wal` are
 * flushed into the single `.db` file. Safe no-op when `sqlite3` is absent or no WAL file exists.
 */
export async function checkpointSqliteWal(dbPath: string): Promise<void> {
  if (!fs.existsSync(`${dbPath}-wal`)) {
    return;
  }
  try {
    await execFileAsync('sqlite3', [dbPath, 'PRAGMA wal_checkpoint(TRUNCATE);'], { timeout: 60_000 });
  } catch {
    // Caller should already have stopped the project engine cleanly; ignore if sqlite3 binary is absent
  }
}

/** Recursively computes total file size in bytes for a file or directory (best-effort, skips symlinks). */
export function measurePathBytes(targetPath: string): number {
  try {
    const st = fs.lstatSync(targetPath);
    if (st.isSymbolicLink()) {
      return 0;
    }
    if (st.isFile()) {
      return st.size;
    }
    if (!st.isDirectory()) {
      return 0;
    }
    let total = 0;
    for (const entry of fs.readdirSync(targetPath, { withFileTypes: true })) {
      if (entry.isSymbolicLink()) {
        continue;
      }
      const full = path.join(targetPath, entry.name);
      if (entry.isFile()) {
        try {
          total += fs.statSync(full).size;
        } catch {
          // ignore
        }
      } else if (entry.isDirectory()) {
        total += measurePathBytes(full);
      }
    }
    return total;
  } catch {
    return 0;
  }
}

/**
 * Packs `relay.db` (WAL-checkpointed), the entire `records/` directory (roadmap, milestones, slices,
 * knowledge packs, project agents, designs, reports, skills, workflows, settings, rules, run.json),
 * and optionally `blobs/` into a single fast-gzipped `.tar.gz` archive.
 */
export async function createProjectHandoverArchive(
  pHome: string,
  archivePath: string,
  opts?: { includeBlobs?: boolean; signal?: AbortSignal },
): Promise<boolean> {
  const dbPath = path.join(pHome, 'relay.db');
  if (fs.existsSync(dbPath)) {
    await checkpointSqliteWal(dbPath);
  }
  const want = opts?.includeBlobs === false ? ['relay.db', 'records'] : ['relay.db', 'records', 'blobs'];
  const entries = want.filter((name) => fs.existsSync(path.join(pHome, name)));
  if (entries.length === 0) {
    return false;
  }
  // COPYFILE_DISABLE=1 stops macOS bsdtar from emitting AppleDouble `._*` sidecar entries;
  // GZIP=-1 uses fast compression (3-4x faster on already-compressed PNG/JPG blobs);
  // -h dereferences valid symlinks (e.g. symlinked custom agents) so extraction never sees disallowed `l` entries.
  await execFileAsync('tar', ['-chzf', archivePath, '-C', pHome, ...entries], {
    timeout: 300_000,
    maxBuffer: 8 * 1024 * 1024,
    signal: opts?.signal,
    env: { ...process.env, COPYFILE_DISABLE: '1', GZIP: '-1' },
  });
  return true;
}

/** Validates a tar entry path strictly against traversal and allowlisted roots (`relay.db`, `records`, `blobs`). */
export function isSafeHandoverArchiveEntry(rawName: string): boolean {
  const cleaned = rawName.replace(/^\.\//, '').replace(/\/+$/, '');
  if (!cleaned || cleaned.startsWith('/') || cleaned.startsWith('\\') || cleaned.includes('\0')) {
    return false;
  }
  const parts = cleaned.split('/');
  if (parts.some((seg) => seg === '..' || seg === '.')) {
    return false;
  }
  return ARCHIVE_ALLOWED_TOP.has(parts[0]);
}

/**
 * Validates and extracts a `project.tar.gz` handover archive into `pHome`, replacing `relay.db`,
 * `records/`, and `blobs/` cleanly without allowing symlinks, hardlinks, or path traversal.
 */
export async function extractProjectHandoverArchive(
  archivePath: string,
  pHome: string,
): Promise<{ ok: true } | { ok: false; error: string }> {
  let listing = '';
  try {
    const listed = await execFileAsync('tar', ['-tvzf', archivePath], {
      timeout: 60_000,
      maxBuffer: 32 * 1024 * 1024,
    });
    listing = listed.stdout;
  } catch (err) {
    return { ok: false, error: `Invalid handover archive: ${err instanceof Error ? err.message : String(err)}` };
  }

  let entryNames = '';
  try {
    const names = await execFileAsync('tar', ['-tzf', archivePath], {
      timeout: 60_000,
      maxBuffer: 32 * 1024 * 1024,
    });
    entryNames = names.stdout;
  } catch (err) {
    return { ok: false, error: `Invalid handover archive: ${err instanceof Error ? err.message : String(err)}` };
  }

  for (const line of listing.split(/\r?\n/).filter(Boolean)) {
    const typeChar = line[0];
    if (typeChar !== '-' && typeChar !== 'd') {
      return { ok: false, error: `Handover archive contains disallowed entry type (${typeChar}).` };
    }
  }
  const names = entryNames.split(/\r?\n/).filter(Boolean);
  if (names.length === 0) {
    return { ok: false, error: 'Handover archive is empty.' };
  }
  for (const name of names) {
    if (!isSafeHandoverArchiveEntry(name)) {
      return { ok: false, error: `Disallowed path in handover archive: ${name}` };
    }
  }

  fs.mkdirSync(pHome, { recursive: true });
  const stageDir = `${pHome}.extract-${process.pid}-${Date.now()}`;
  fs.mkdirSync(stageDir, { recursive: true });
  try {
    await execFileAsync('tar', ['-xzf', archivePath, '-C', stageDir], {
      timeout: 300_000,
      maxBuffer: 8 * 1024 * 1024,
    });
    const extractedDb = path.join(stageDir, 'relay.db');
    if (fs.existsSync(extractedDb)) {
      const targetDb = path.join(pHome, 'relay.db');
      fs.renameSync(extractedDb, targetDb);
      fs.rmSync(`${targetDb}-wal`, { force: true });
      fs.rmSync(`${targetDb}-shm`, { force: true });
    }
    for (const dirName of ['records', 'blobs'] as const) {
      const extractedDir = path.join(stageDir, dirName);
      if (fs.existsSync(extractedDir)) {
        const targetDir = path.join(pHome, dirName);
        const backupDir = `${targetDir}.old-${process.pid}-${Date.now()}`;
        const hadOld = fs.existsSync(targetDir);
        if (hadOld) {
          fs.renameSync(targetDir, backupDir);
        }
        try {
          fs.renameSync(extractedDir, targetDir);
          if (hadOld) {
            fs.rmSync(backupDir, { recursive: true, force: true });
          }
        } catch (err) {
          if (hadOld && fs.existsSync(backupDir) && !fs.existsSync(targetDir)) {
            fs.renameSync(backupDir, targetDir);
          }
          throw err;
        }
      }
    }
    return { ok: true };
  } catch (err) {
    return { ok: false, error: `Failed to extract handover archive: ${err instanceof Error ? err.message : String(err)}` };
  } finally {
    fs.rmSync(stageDir, { recursive: true, force: true });
  }
}
