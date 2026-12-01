import * as fs from 'node:fs';
import * as path from 'node:path';

/** Minimum free disk space required before creating a new slice build copy (2 GiB). */
export const MIN_BUILD_FREE_BYTES = 2 * 1024 * 1024 * 1024;
/** Minimum free disk space required before taking a product data backup (1 GiB). */
export const MIN_BACKUP_FREE_BYTES = 1 * 1024 * 1024 * 1024;
/** Extra free disk margin required on top of 2x store size before pre-migration snapshots (64 MiB). */
export const MIN_MIGRATION_OVERHEAD_BYTES = 64 * 1024 * 1024;

let testFreeBytes: number | null = null;

/** Test-only override for deterministic low-disk testing. Pass `null` to restore real `statfsSync`. */
export function setDiskFreeOverrideForTests(bytes: number | null): void {
  testFreeBytes = bytes;
}

/** Walks up to the deepest existing ancestor so `statfsSync` succeeds even before a folder is created. */
function existingAncestor(target: string): string {
  let current = path.resolve(target);
  while (!fs.existsSync(current)) {
    const parent = path.dirname(current);
    if (parent === current) {
      break;
    }
    current = parent;
  }
  return current;
}

/** Formats a byte count cleanly for owner-facing messages ("1.2 GB", "420 MB"). */
export function formatBytes(bytes: number): string {
  const safe = Math.max(0, bytes);
  if (safe >= 1024 * 1024 * 1024) {
    return `${(safe / (1024 * 1024 * 1024)).toFixed(1)} GB`;
  }
  return `${Math.max(1, Math.round(safe / (1024 * 1024)))} MB`;
}

/** Reads available free bytes on the volume containing `dir`, or `null` if unavailable. */
export function freeDiskBytes(dir: string): number | null {
  if (testFreeBytes !== null) {
    return testFreeBytes;
  }
  try {
    const stats = fs.statfsSync(existingAncestor(dir));
    return Number(stats.bavail) * Number(stats.bsize);
  } catch {
    return null;
  }
}

export type DiskCheck = { ok: true; freeBytes: number | null } | { ok: false; freeBytes: number; minBytes: number; message: string };

/**
 * Preflight disk-space circuit breaker: prevents overnight builds, worktrees, or backups from starting
 * when the volume is nearly full and risking repository or SQLite corruption.
 */
export function checkDiskSpace(dir: string, minBytes: number, what: 'build' | 'backup' | 'migration' = 'build'): DiskCheck {
  const free = freeDiskBytes(dir);
  if (free === null || free >= minBytes) {
    return { ok: true, freeBytes: free };
  }
  const action = what === 'backup' ? 'back up your data' : what === 'migration' ? 'back up Relay\'s database before updating' : 'start another build';
  return {
    ok: false,
    freeBytes: free,
    minBytes,
    message: `This computer is nearly out of disk space (${formatBytes(free)} left, needs at least ${formatBytes(minBytes)}). Free up disk space before Relay can ${action}.`,
  };
}
