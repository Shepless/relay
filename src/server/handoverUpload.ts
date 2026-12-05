import * as fs from 'node:fs';
import * as path from 'node:path';

export const HANDOVER_ENV_FILES = ['.env', '.env.local'] as const;
export const MAX_ENV_FILE_BYTES = 64 * 1024;
export const MAX_HANDOVER_CHUNK_BYTES = 24 * 1024 * 1024;
const MAX_HANDOVER_TOTAL_GZ_BYTES = 2 * 1024 * 1024 * 1024; // 2 GiB compressed cap for large blob folders
const UPLOAD_ID_RE = /^[a-f0-9]{16,64}$/;

/** Validates an inline handover record key for an agent file (`agents/<Name>.agent.md`), rejecting traversal. */
export function isSafeHandoverAgentKey(key: string): boolean {
  if (!key || key.includes('\0') || key.includes('\\') || key.startsWith('/')) {
    return false;
  }
  const m = /^agents\/([^/]+)\.agent\.md$/i.exec(key);
  return !!m && m[1] !== '.' && m[1] !== '..' && !m[1].includes('..');
}

export function isValidHandoverUploadId(id: string): boolean {
  return UPLOAD_ID_RE.test(id);
}

export function handoverStagingDir(homeDir: string): string {
  return path.join(homeDir, 'tmp-handover');
}

export function stagedHandoverPath(homeDir: string, uploadId: string): string {
  return path.join(handoverStagingDir(homeDir), `${uploadId}.part`);
}

/** Removes abandoned handover staging files older than `maxAgeMs` (default 1 hour). */
export function pruneStaleHandoverUploads(homeDir: string, maxAgeMs = 60 * 60 * 1000): void {
  const dir = handoverStagingDir(homeDir);
  if (!fs.existsSync(dir)) {
    return;
  }
  const cutoff = Date.now() - maxAgeMs;
  try {
    for (const name of fs.readdirSync(dir)) {
      const full = path.join(dir, name);
      try {
        if (fs.statSync(full).mtimeMs < cutoff) {
          fs.rmSync(full, { force: true });
        }
      } catch {
        // ignore per-file race
      }
    }
  } catch {
    // ignore
  }
}

/**
 * Stages one raw binary chunk for a project handover upload.
 * `index === 0` starts a fresh staging file; `index > 0` appends sequentially.
 */
export function appendHandoverChunk(
  homeDir: string,
  uploadId: string,
  index: number,
  data: Buffer,
): { ok: true; totalBytes: number } | { ok: false; error: string } {
  if (!isValidHandoverUploadId(uploadId)) {
    return { ok: false, error: 'Invalid uploadId.' };
  }
  if (!Number.isInteger(index) || index < 0 || index > 2048) {
    return { ok: false, error: 'Invalid chunk index.' };
  }
  if (data.length === 0 || data.length > MAX_HANDOVER_CHUNK_BYTES) {
    return { ok: false, error: 'Invalid chunk size.' };
  }
  pruneStaleHandoverUploads(homeDir);
  const dir = handoverStagingDir(homeDir);
  fs.mkdirSync(dir, { recursive: true });
  const target = stagedHandoverPath(homeDir, uploadId);
  if (index === 0) {
    fs.writeFileSync(target, data, { mode: 0o600 });
    return { ok: true, totalBytes: data.length };
  }
  if (!fs.existsSync(target)) {
    return { ok: false, error: 'Upload session not found (chunk 0 missing).' };
  }
  const currentSize = fs.statSync(target).size;
  if (currentSize + data.length > MAX_HANDOVER_TOTAL_GZ_BYTES) {
    fs.rmSync(target, { force: true });
    return { ok: false, error: 'Compressed handover exceeds 2 GiB limit.' };
  }
  fs.appendFileSync(target, data);
  return { ok: true, totalBytes: currentSize + data.length };
}

/** Lists allowlisted top-level `.env` files present in `projectRoot` (capped at 64 KiB each). */
export function detectHandoverEnvFiles(projectRoot: string): string[] {
  const found: string[] = [];
  for (const name of HANDOVER_ENV_FILES) {
    const file = path.join(projectRoot, name);
    try {
      const st = fs.statSync(file);
      if (st.isFile() && st.size > 0 && st.size <= MAX_ENV_FILE_BYTES) {
        found.push(name);
      }
    } catch {
      // absent or unreadable
    }
  }
  return found;
}
