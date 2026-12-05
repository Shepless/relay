import * as fs from 'node:fs';
import * as path from 'node:path';
import { UPLOAD_META_FILE } from './uploadTypes';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_FILENAME_LENGTH = 180;

export function isValidUploadId(id: string): boolean {
  return UUID_RE.test(id);
}

/**
 * Strict POSIX-safe filename sanitizer:
 * - Strips any directory prefix (`/` or `\`)
 * - Rejects NUL, control chars, `.`, `..`, and reserved `.meta.json`
 * - Replaces any char outside `[A-Za-z0-9._+-]` with `_` (no shell metachars or spaces)
 * - Prefixes leading `-` with `_` (prevents CLI option injection)
 * - Preserves safe leading `.` for dotfiles (`.env`, `.env.local`, `.npmrc`)
 * - Caps length at 180 chars preserving extension
 */
export function sanitizeUploadFilename(raw: string): string | null {
  if (typeof raw !== 'string') {
    return null;
  }
  if (/[\x00-\x1f\x7f]/.test(raw)) {
    return null;
  }
  const base = path.posix.basename(raw.replace(/\\/g, '/')).trim();
  if (!base || base === '.' || base === '..') {
    return null;
  }
  let safe = base.replace(/[^A-Za-z0-9._+-]/g, '_');
  if (!safe || safe === '.' || safe === '..' || safe.toLowerCase() === UPLOAD_META_FILE) {
    return null;
  }
  if (safe.startsWith('-')) {
    safe = `_${safe}`;
  }
  if (safe.length > MAX_FILENAME_LENGTH) {
    const ext = path.posix.extname(safe);
    const keepExt = ext && ext.length <= 20 ? ext : '';
    const stem = safe.slice(0, MAX_FILENAME_LENGTH - keepExt.length);
    safe = `${stem}${keepExt}`;
  }
  if (!safe || safe === '.' || safe === '..' || safe.toLowerCase() === UPLOAD_META_FILE) {
    return null;
  }
  return safe;
}

export function uploadsRootFor(projectHome: string): string {
  return path.join(projectHome, 'uploads');
}

export function stagingDirFor(projectHome: string): string {
  return path.join(uploadsRootFor(projectHome), '.staging');
}

export function parsePositiveIntEnv(name: string, fallback: number): number {
  const raw = process.env[name];
  if (!raw) {
    return fallback;
  }
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback;
}

export function sumCompletedBytes(uploadsRoot: string): number {
  if (!fs.existsSync(uploadsRoot)) {
    return 0;
  }
  let total = 0;
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(uploadsRoot, { withFileTypes: true });
  } catch {
    return 0;
  }
  for (const entry of entries) {
    if (!entry.isDirectory() || !isValidUploadId(entry.name)) {
      continue;
    }
    const metaPath = path.join(uploadsRoot, entry.name, UPLOAD_META_FILE);
    try {
      const meta = JSON.parse(fs.readFileSync(metaPath, 'utf8')) as { size?: unknown };
      if (typeof meta.size === 'number' && Number.isFinite(meta.size) && meta.size >= 0) {
        total += meta.size;
      }
    } catch {
      // ignore corrupted/partial directory
    }
  }
  return total;
}
