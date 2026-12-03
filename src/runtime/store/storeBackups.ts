import * as fs from 'node:fs';
import * as path from 'node:path';

export interface StoreBackup {
  id: string;
  dir: string;
  fromVersion: number;
  toVersion: number;
  at: number;
  files: string[];
}

export const storeBackupsDirOf = (storePath: string) => path.join(path.dirname(storePath), 'store-backups');

/** Lists pre-migration store backups for `storePath`, newest first. Pure filesystem helper (no `node:sqlite`). */
export function listStoreBackups(storePath: string): StoreBackup[] {
  if (!storePath || storePath === ':memory:') {
    return [];
  }
  const root = storeBackupsDirOf(storePath);
  if (!fs.existsSync(root)) {
    return [];
  }
  const out: StoreBackup[] = [];
  for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
    if (!entry.isDirectory()) {
      continue;
    }
    const dir = path.join(root, entry.name);
    const metaFile = path.join(dir, 'meta.json');
    try {
      const meta = JSON.parse(fs.readFileSync(metaFile, 'utf8')) as Partial<StoreBackup>;
      if (typeof meta.fromVersion === 'number' && typeof meta.toVersion === 'number' && typeof meta.at === 'number') {
        out.push({
          id: entry.name,
          dir,
          fromVersion: meta.fromVersion,
          toVersion: meta.toVersion,
          at: meta.at,
          files: Array.isArray(meta.files) ? meta.files.filter((f): f is string => typeof f === 'string') : [],
        });
      }
    } catch {
      // (skip unreadable or incomplete entries)
    }
  }
  return out.sort((a, b) => b.at - a.at);
}

/**
 * Restores `storePath` from a pre-migration backup directory. The caller must close any open `StoreCore`
 * on `storePath` first. Never copies or restores `-shm` files, and prunes old `before-restore-*` directories.
 */
export function restoreStoreBackup(storePath: string, backupDir: string): void {
  const base = path.basename(storePath);
  const sourceDb = path.join(backupDir, base);
  if (!fs.existsSync(sourceDb)) {
    throw new Error('That database backup is missing its store file.');
  }
  const storeDir = path.dirname(storePath);
  const root = storeBackupsDirOf(storePath);
  const safety = path.join(root, `before-restore-${Date.now()}`);
  fs.mkdirSync(safety, { recursive: true });
  for (const name of [base, `${base}-wal`]) {
    const live = path.join(storeDir, name);
    if (fs.existsSync(live)) {
      fs.copyFileSync(live, path.join(safety, name));
    }
  }
  // Prune older `before-restore-*` snapshots (keep newest 2)
  try {
    const priorSafety = fs
      .readdirSync(root, { withFileTypes: true })
      .filter((e) => e.isDirectory() && e.name.startsWith('before-restore-'))
      .map((e) => e.name)
      .sort()
      .reverse();
    for (const stale of priorSafety.slice(2)) {
      fs.rmSync(path.join(root, stale), { recursive: true, force: true });
    }
  } catch {
    // ignore cleanup failures
  }
  fs.copyFileSync(sourceDb, storePath);
  const backupWal = path.join(backupDir, `${base}-wal`);
  const liveWal = path.join(storeDir, `${base}-wal`);
  const liveShm = path.join(storeDir, `${base}-shm`);
  if (fs.existsSync(backupWal)) {
    fs.copyFileSync(backupWal, liveWal);
  } else {
    fs.rmSync(liveWal, { force: true });
  }
  // Never restore `-shm` (SQLite regenerates it cleanly on open)
  fs.rmSync(liveShm, { force: true });
}
