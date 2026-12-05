import * as fs from 'node:fs';
import * as path from 'node:path';
import { isValidUploadId, stagingDirFor, uploadsRootFor } from './uploadNames';
import { UPLOAD_META_FILE, type UploadManagerHost } from './uploadTypes';

/** Reaps stale `.staging/*.part` files (>stagingTtlMs) and expired completed uploads (>completedTtlMs). */
export function sweepNow(manager: UploadManagerHost, now = Date.now()): void {
  const stagingCutoff = now - manager.stagingTtlMs;
  const completedCutoff = now - manager.completedTtlMs;

  for (const [id, session] of manager.active) {
    if (session.state === 'staging' && session.activeChunks.size === 0 && session.createdAt < stagingCutoff) {
      session.state = 'aborted';
      manager.active.delete(id);
      fs.rmSync(session.partPath, { force: true });
    }
  }

  for (const home of manager.opts.listProjectHomes()) {
    const uploadsRoot = uploadsRootFor(home);
    const stagingDir = stagingDirFor(home);
    if (fs.existsSync(stagingDir)) {
      try {
        for (const entry of fs.readdirSync(stagingDir, { withFileTypes: true })) {
          if (!entry.isFile()) {
            continue;
          }
          const full = path.join(stagingDir, entry.name);
          const id = entry.name.replace(/\.part$/i, '');
          if (manager.active.has(id)) {
            continue;
          }
          try {
            const st = fs.lstatSync(full);
            if (st.mtimeMs < stagingCutoff) {
              fs.rmSync(full, { force: true });
            }
          } catch {
            // ignore race
          }
        }
      } catch {
        // ignore unreadable staging dir
      }
    }
    if (fs.existsSync(uploadsRoot)) {
      try {
        for (const entry of fs.readdirSync(uploadsRoot, { withFileTypes: true })) {
          if (!entry.isDirectory() || !isValidUploadId(entry.name)) {
            continue;
          }
          const dir = path.join(uploadsRoot, entry.name);
          const metaPath = path.join(dir, UPLOAD_META_FILE);
          let createdAt = 0;
          try {
            const meta = JSON.parse(fs.readFileSync(metaPath, 'utf8')) as { createdAt?: unknown };
            createdAt = typeof meta.createdAt === 'number' ? meta.createdAt : fs.lstatSync(dir).mtimeMs;
          } catch {
            try {
              createdAt = fs.lstatSync(dir).mtimeMs;
            } catch {
              continue;
            }
          }
          if (createdAt < completedCutoff) {
            fs.rmSync(dir, { recursive: true, force: true });
          }
        }
      } catch {
        // ignore unreadable uploads dir
      }
    }
  }
}

export function reservedBytes(manager: UploadManagerHost, projectId?: string): number {
  let total = 0;
  for (const session of manager.active.values()) {
    if (session.state === 'aborted') {
      continue;
    }
    if (!projectId || session.projectId === projectId) {
      total += session.expectedSize;
    }
  }
  return total;
}
