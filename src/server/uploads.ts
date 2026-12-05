import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import type * as http from 'node:http';
import * as path from 'node:path';
import { isValidUploadId, parsePositiveIntEnv, sanitizeUploadFilename, stagingDirFor, sumCompletedBytes, uploadsRootFor } from './uploadNames';
import { reservedBytes, sweepNow } from './uploadSweep';
import {
  DEFAULT_COMPLETED_TTL_MS,
  DEFAULT_MAX_PROJECT_UPLOADS_BYTES,
  DEFAULT_MAX_UPLOAD_BYTES,
  DEFAULT_MIN_FREE_DISK_BYTES,
  MAX_CONCURRENT_STAGING,
  STAGING_TTL_MS,
  UPLOAD_CHUNK_BYTES,
  UPLOAD_META_FILE,
  type ActiveStaging,
  type StagedUploadMeta,
  type UploadManagerHost,
  type UploadManagerOptions,
  type UploadOpResult,
} from './uploadTypes';
import { complete, writeChunk } from './uploadWrite';

export {
  DEFAULT_COMPLETED_TTL_MS,
  DEFAULT_MAX_PROJECT_UPLOADS_BYTES,
  DEFAULT_MAX_UPLOAD_BYTES,
  DEFAULT_MIN_FREE_DISK_BYTES,
  MAX_CONCURRENT_CHUNK_STREAMS,
  MAX_CONCURRENT_STAGING,
  STAGING_TTL_MS,
  UPLOAD_CHUNK_BYTES,
  UPLOAD_META_FILE,
} from './uploadTypes';
export type { StagedUploadMeta, UploadManagerHost, UploadManagerOptions, UploadOpResult } from './uploadTypes';
export { isValidUploadId, sanitizeUploadFilename } from './uploadNames';

/**
 * Per-server chunked streaming upload manager (`src/server/uploads.ts`).
 * Strictly free of `node:sqlite`; stores completed files at `<projectHome>/uploads/<uploadId>/<safeName>` (0600).
 */
export class UploadManager implements UploadManagerHost {
  readonly active = new Map<string, ActiveStaging>();
  activeChunkStreams = 0;
  private readonly chunkSize: number;
  private readonly maxUploadBytes: number;
  private readonly maxProjectUploadsBytes: number;
  private readonly minFreeDiskBytes: number;
  readonly completedTtlMs: number;
  readonly stagingTtlMs: number;
  private sweepTimer?: ReturnType<typeof setInterval>;

  constructor(readonly opts: UploadManagerOptions) {
    this.chunkSize = opts.chunkSize ?? UPLOAD_CHUNK_BYTES;
    this.maxUploadBytes = opts.maxUploadBytes ?? parsePositiveIntEnv('RELAY_MAX_UPLOAD_MB', DEFAULT_MAX_UPLOAD_BYTES / (1024 * 1024)) * 1024 * 1024;
    this.maxProjectUploadsBytes =
      opts.maxProjectUploadsBytes ?? parsePositiveIntEnv('RELAY_MAX_PROJECT_UPLOADS_MB', DEFAULT_MAX_PROJECT_UPLOADS_BYTES / (1024 * 1024)) * 1024 * 1024;
    this.minFreeDiskBytes = opts.minFreeDiskBytes ?? DEFAULT_MIN_FREE_DISK_BYTES;
    this.completedTtlMs = opts.completedTtlMs ?? parsePositiveIntEnv('RELAY_UPLOAD_TTL_DAYS', DEFAULT_COMPLETED_TTL_MS / (24 * 60 * 60 * 1000)) * 24 * 60 * 60 * 1000;
    this.stagingTtlMs = opts.stagingTtlMs ?? STAGING_TTL_MS;
  }

  /** Starts boot cleanup and hourly `.unref()`'d sweeper timer. */
  startSweeper(): void {
    this.sweepNow();
    if (!this.sweepTimer) {
      this.sweepTimer = setInterval(() => this.sweepNow(), 60 * 60 * 1000);
      this.sweepTimer.unref();
    }
  }

  /** Stops the sweeper timer and aborts any in-flight uploads on server shutdown. */
  dispose(): void {
    if (this.sweepTimer) {
      clearInterval(this.sweepTimer);
      this.sweepTimer = undefined;
    }
    for (const session of this.active.values()) {
      session.state = 'aborted';
      for (const ac of session.activeChunks.values()) {
        ac.abort();
      }
      session.activeChunks.clear();
    }
    this.active.clear();
  }

  /** Reaps stale `.staging/*.part` files (>stagingTtlMs) and expired completed uploads (>completedTtlMs). */
  sweepNow(now = Date.now()): void {
    sweepNow(this, now);
  }

  init(input: { projectId: string; name: string; size: number; mimeType?: string }): UploadOpResult<{ uploadId: string; name: string; chunkSize: number; totalChunks: number }> {
    const projectId = typeof input.projectId === 'string' ? input.projectId.trim() : '';
    const projectHome = projectId ? this.opts.resolveProjectHome(projectId) : null;
    if (!projectHome) {
      return { ok: false, status: 404, error: 'Project not found.' };
    }
    const safeName = sanitizeUploadFilename(input.name);
    if (!safeName) {
      return { ok: false, status: 400, error: 'Invalid filename.' };
    }
    if (typeof input.size !== 'number' || !Number.isInteger(input.size) || input.size < 0) {
      return { ok: false, status: 400, error: 'Invalid file size.' };
    }
    if (input.size > this.maxUploadBytes) {
      const maxMb = Math.round(this.maxUploadBytes / (1024 * 1024));
      return { ok: false, status: 413, error: `File exceeds the ${maxMb} MiB upload limit.` };
    }
    if (this.active.size >= MAX_CONCURRENT_STAGING) {
      return { ok: false, status: 429, error: 'Too many uploads in progress. Try again in a moment.', retryAfter: 3 };
    }

    const uploadsRoot = uploadsRootFor(projectHome);
    const stagingDir = stagingDirFor(projectHome);
    try {
      fs.mkdirSync(stagingDir, { recursive: true, mode: 0o700 });
      fs.chmodSync(uploadsRoot, 0o700);
      fs.chmodSync(stagingDir, 0o700);
    } catch (error) {
      return { ok: false, status: 500, error: error instanceof Error ? error.message : 'Could not prepare uploads directory.' };
    }

    // Per-project quota check (includes both completed files and reserved in-flight staging bytes)
    const usedBytes = sumCompletedBytes(uploadsRoot) + reservedBytes(this, projectId);
    if (usedBytes + input.size > this.maxProjectUploadsBytes) {
      const maxGb = (this.maxProjectUploadsBytes / (1024 * 1024 * 1024)).toFixed(1);
      return { ok: false, status: 507, error: `Project staged uploads quota (${maxGb} GiB) exceeded. Delete old uploads in Settings › General.` };
    }

    // Free disk headroom check (bigint prevents 32-bit overflow; gracefully tolerates ENOSYS)
    try {
      const statfs = fs.statfsSync(uploadsRoot, { bigint: true });
      const freeBytes = statfs.bavail * statfs.bsize;
      const needed = BigInt(input.size + reservedBytes(this)) + BigInt(this.minFreeDiskBytes);
      if (freeBytes < needed) {
        return { ok: false, status: 507, error: 'Not enough free disk space on the server for this upload.' };
      }
    } catch (error) {
      const code = (error as NodeJS.ErrnoException)?.code;
      if (code !== 'ENOSYS') {
        this.opts.log?.('warn', 'upload.statfs_failed', { code: code ?? 'unknown' });
      }
    }

    const uploadId = crypto.randomUUID();
    const partPath = path.join(stagingDir, `${uploadId}.part`);
    try {
      fs.writeFileSync(partPath, Buffer.alloc(0), { mode: 0o600 });
    } catch (error) {
      return { ok: false, status: 500, error: error instanceof Error ? error.message : 'Could not allocate staging file.' };
    }

    const totalChunks = input.size === 0 ? 0 : Math.ceil(input.size / this.chunkSize);
    const mimeType = typeof input.mimeType === 'string' && input.mimeType.trim() ? input.mimeType.trim().slice(0, 120) : 'application/octet-stream';
    this.active.set(uploadId, {
      uploadId,
      projectId,
      projectHome,
      safeName,
      expectedSize: input.size,
      mimeType,
      chunkSize: this.chunkSize,
      totalChunks,
      partPath,
      state: 'staging',
      receivedChunks: new Set<number>(),
      activeChunks: new Map<number, AbortController>(),
      createdAt: Date.now(),
    });
    this.opts.log?.('info', 'upload.init', { uploadId, projectId, size: input.size, totalChunks });
    return { ok: true, status: 201, value: { uploadId, name: safeName, chunkSize: this.chunkSize, totalChunks } };
  }

  async writeChunk(
    uploadId: string,
    projectId: string,
    index: number,
    req: http.IncomingMessage,
  ): Promise<UploadOpResult<{ uploadId: string; index: number; bytesWritten: number }>> {
    return writeChunk(this, uploadId, projectId, index, req);
  }

  async complete(uploadId: string, projectId: string): Promise<UploadOpResult<StagedUploadMeta>> {
    return complete(this, uploadId, projectId);
  }

  remove(uploadId: string, projectId: string): UploadOpResult<{ uploadId: string; deleted: boolean }> {
    if (!isValidUploadId(uploadId)) {
      return { ok: false, status: 400, error: 'Invalid uploadId.' };
    }
    const cleanProject = projectId.trim();
    const projectHome = cleanProject ? this.opts.resolveProjectHome(cleanProject) : null;
    if (!projectHome) {
      return { ok: false, status: 404, error: 'Project not found.' };
    }
    let deleted = false;
    const session = this.active.get(uploadId);
    if (session) {
      if (session.projectId !== cleanProject) {
        return { ok: false, status: 404, error: 'Upload not found for this project.' };
      }
      session.state = 'aborted';
      for (const ac of session.activeChunks.values()) {
        ac.abort();
      }
      if (session.activeChunks.size === 0) {
        fs.rmSync(session.partPath, { force: true });
      }
      this.active.delete(uploadId);
      deleted = true;
    }

    const uploadsRoot = path.resolve(uploadsRootFor(projectHome));
    const destDir = path.resolve(uploadsRoot, uploadId);
    if (destDir.startsWith(`${uploadsRoot}${path.sep}`) && fs.existsSync(destDir)) {
      fs.rmSync(destDir, { recursive: true, force: true });
      deleted = true;
    }
    this.opts.log?.('info', 'upload.delete', { uploadId, projectId: cleanProject, deleted });
    return { ok: true, status: 200, value: { uploadId, deleted } };
  }

  list(projectId: string): UploadOpResult<{ files: StagedUploadMeta[]; totalBytes: number }> {
    const cleanProject = projectId.trim();
    const projectHome = cleanProject ? this.opts.resolveProjectHome(cleanProject) : null;
    if (!projectHome) {
      return { ok: false, status: 404, error: 'Project not found.' };
    }
    const uploadsRoot = uploadsRootFor(projectHome);
    if (!fs.existsSync(uploadsRoot)) {
      return { ok: true, status: 200, value: { files: [], totalBytes: 0 } };
    }
    const files: StagedUploadMeta[] = [];
    let totalBytes = 0;
    try {
      for (const entry of fs.readdirSync(uploadsRoot, { withFileTypes: true })) {
        if (!entry.isDirectory() || !isValidUploadId(entry.name)) {
          continue;
        }
        const metaPath = path.join(uploadsRoot, entry.name, UPLOAD_META_FILE);
        try {
          const parsed = JSON.parse(fs.readFileSync(metaPath, 'utf8')) as StagedUploadMeta;
          if (!parsed || typeof parsed.path !== 'string' || !fs.existsSync(parsed.path)) {
            continue;
          }
          files.push(parsed);
          totalBytes += parsed.size;
        } catch {
          // skip unreadable metadata
        }
      }
    } catch {
      // ignore unreadable uploads dir
    }
    files.sort((a, b) => b.createdAt - a.createdAt);
    return { ok: true, status: 200, value: { files, totalBytes } };
  }
}
