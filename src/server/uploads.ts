import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import type * as http from 'node:http';
import * as path from 'node:path';
import { pipeline } from 'node:stream/promises';

export const UPLOAD_CHUNK_BYTES = 8 * 1024 * 1024; // 8 MiB — safe under Cloudflare 100 MiB cap and 100 s timeout on slow uplinks
export const DEFAULT_MAX_UPLOAD_BYTES = 2 * 1024 * 1024 * 1024; // 2 GiB
export const DEFAULT_MAX_PROJECT_UPLOADS_BYTES = 5 * 1024 * 1024 * 1024; // 5 GiB
export const DEFAULT_MIN_FREE_DISK_BYTES = 1024 * 1024 * 1024; // 1 GiB headroom
export const MAX_CONCURRENT_STAGING = 64;
export const MAX_CONCURRENT_CHUNK_STREAMS = 12;
export const STAGING_TTL_MS = 60 * 60 * 1000; // 1 hour
export const DEFAULT_COMPLETED_TTL_MS = 14 * 24 * 60 * 60 * 1000; // 14 days
export const UPLOAD_META_FILE = '.meta.json';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_FILENAME_LENGTH = 180;

export interface StagedUploadMeta {
  uploadId: string;
  name: string;
  path: string;
  size: number;
  sha256: string;
  mimeType: string;
  createdAt: number;
}

interface ActiveStaging {
  uploadId: string;
  projectId: string;
  projectHome: string;
  safeName: string;
  expectedSize: number;
  mimeType: string;
  chunkSize: number;
  totalChunks: number;
  partPath: string;
  state: 'staging' | 'completing' | 'aborted';
  receivedChunks: Set<number>;
  activeChunks: Map<number, AbortController>;
  createdAt: number;
}

export interface UploadManagerOptions {
  resolveProjectHome(projectId: string): string | null;
  listProjectHomes(): string[];
  chunkSize?: number;
  maxUploadBytes?: number;
  maxProjectUploadsBytes?: number;
  minFreeDiskBytes?: number;
  completedTtlMs?: number;
  stagingTtlMs?: number;
  log?(level: 'info' | 'warn', message: string, facts?: Record<string, unknown>): void;
}

export type UploadOpResult<T> = { ok: true; status?: number; value: T } | { ok: false; status: number; error: string; retryAfter?: number };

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

function uploadsRootFor(projectHome: string): string {
  return path.join(projectHome, 'uploads');
}

function stagingDirFor(projectHome: string): string {
  return path.join(uploadsRootFor(projectHome), '.staging');
}

function parsePositiveIntEnv(name: string, fallback: number): number {
  const raw = process.env[name];
  if (!raw) {
    return fallback;
  }
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback;
}

function sumCompletedBytes(uploadsRoot: string): number {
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

/**
 * Per-server chunked streaming upload manager (`src/server/uploads.ts`).
 * Strictly free of `node:sqlite`; stores completed files at `<projectHome>/uploads/<uploadId>/<safeName>` (0600).
 */
export class UploadManager {
  private readonly active = new Map<string, ActiveStaging>();
  private activeChunkStreams = 0;
  private readonly chunkSize: number;
  private readonly maxUploadBytes: number;
  private readonly maxProjectUploadsBytes: number;
  private readonly minFreeDiskBytes: number;
  private readonly completedTtlMs: number;
  private readonly stagingTtlMs: number;
  private sweepTimer?: ReturnType<typeof setInterval>;

  constructor(private readonly opts: UploadManagerOptions) {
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
    const stagingCutoff = now - this.stagingTtlMs;
    const completedCutoff = now - this.completedTtlMs;

    for (const [id, session] of this.active) {
      if (session.state === 'staging' && session.activeChunks.size === 0 && session.createdAt < stagingCutoff) {
        session.state = 'aborted';
        this.active.delete(id);
        fs.rmSync(session.partPath, { force: true });
      }
    }

    for (const home of this.opts.listProjectHomes()) {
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
            if (this.active.has(id)) {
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

  private reservedBytes(projectId?: string): number {
    let total = 0;
    for (const session of this.active.values()) {
      if (session.state === 'aborted') {
        continue;
      }
      if (!projectId || session.projectId === projectId) {
        total += session.expectedSize;
      }
    }
    return total;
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
    const usedBytes = sumCompletedBytes(uploadsRoot) + this.reservedBytes(projectId);
    if (usedBytes + input.size > this.maxProjectUploadsBytes) {
      const maxGb = (this.maxProjectUploadsBytes / (1024 * 1024 * 1024)).toFixed(1);
      return { ok: false, status: 507, error: `Project staged uploads quota (${maxGb} GiB) exceeded. Delete old uploads in Settings › General.` };
    }

    // Free disk headroom check (bigint prevents 32-bit overflow; gracefully tolerates ENOSYS)
    try {
      const statfs = fs.statfsSync(uploadsRoot, { bigint: true });
      const freeBytes = statfs.bavail * statfs.bsize;
      const needed = BigInt(input.size + this.reservedBytes()) + BigInt(this.minFreeDiskBytes);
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
    if (!isValidUploadId(uploadId)) {
      return { ok: false, status: 400, error: 'Invalid uploadId.' };
    }
    const cleanProject = projectId.trim();
    if (!cleanProject || !this.opts.resolveProjectHome(cleanProject)) {
      return { ok: false, status: 404, error: 'Project not found.' };
    }
    const session = this.active.get(uploadId);
    if (!session || session.projectId !== cleanProject) {
      return { ok: false, status: 404, error: 'Upload session not found.' };
    }
    if (session.state !== 'staging') {
      return { ok: false, status: 409, error: 'Upload session is no longer accepting chunks.' };
    }
    if (!Number.isInteger(index) || index < 0 || index >= session.totalChunks) {
      return { ok: false, status: 400, error: 'Invalid chunk index.' };
    }
    if (session.activeChunks.has(index)) {
      return { ok: false, status: 409, error: 'That chunk is already being uploaded.' };
    }
    if (this.activeChunkStreams >= MAX_CONCURRENT_CHUNK_STREAMS) {
      return { ok: false, status: 429, error: 'Server is busy receiving uploads. Retrying shortly.', retryAfter: 2 };
    }

    const expectedBytes = index === session.totalChunks - 1 ? session.expectedSize - index * session.chunkSize : session.chunkSize;
    const contentLengthHeader = req.headers['content-length'];
    if (typeof contentLengthHeader === 'string' && contentLengthHeader.trim()) {
      const declared = Number(contentLengthHeader);
      if (!Number.isFinite(declared) || declared < 0 || declared > expectedBytes) {
        return { ok: false, status: 413, error: 'Chunk size exceeds expected chunk bounds.' };
      }
      if (declared !== expectedBytes) {
        return { ok: false, status: 400, error: `Chunk length mismatch (expected ${expectedBytes} bytes, got ${declared}).` };
      }
    }

    // Mark chunk dirty before writing so a failed/truncated retry can never leave a stale received mark
    session.receivedChunks.delete(index);
    const ac = new AbortController();
    session.activeChunks.set(index, ac);
    this.activeChunkStreams += 1;

    let handle: fs.promises.FileHandle | undefined;
    let position = index * session.chunkSize;
    let written = 0;

    try {
      handle = await fs.promises.open(session.partPath, 'r+');
      let oversized = false;
      for await (const rawChunk of req) {
        if (ac.signal.aborted || session.state !== 'staging') {
          return { ok: false, status: 409, error: 'Upload cancelled.' };
        }
        const buf = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(rawChunk as Uint8Array);
        if (written + buf.length > expectedBytes) {
          oversized = true;
          req.pause();
          break;
        }
        if (buf.length > 0) {
          let off = 0;
          while (off < buf.length) {
            const res = await handle.write(buf, off, buf.length - off, position);
            off += res.bytesWritten;
            position += res.bytesWritten;
            written += res.bytesWritten;
          }
        }
      }
      if (oversized) {
        return { ok: false, status: 413, error: 'Chunk exceeded expected byte length.' };
      }
      if (ac.signal.aborted || session.state !== 'staging') {
        return { ok: false, status: 409, error: 'Upload cancelled.' };
      }
      if (written !== expectedBytes) {
        return { ok: false, status: 400, error: `Truncated chunk (expected ${expectedBytes} bytes, received ${written}).` };
      }
      await handle.sync().catch(() => undefined);
      session.receivedChunks.add(index);
      return { ok: true, status: 200, value: { uploadId, index, bytesWritten: written } };
    } catch (error) {
      if (ac.signal.aborted || session.state !== 'staging') {
        return { ok: false, status: 409, error: 'Upload cancelled.' };
      }
      return { ok: false, status: 500, error: error instanceof Error ? error.message : 'Failed to write upload chunk.' };
    } finally {
      await handle?.close().catch(() => undefined);
      session.activeChunks.delete(index);
      this.activeChunkStreams = Math.max(0, this.activeChunkStreams - 1);
      if ((session.state as string) === 'aborted' && session.activeChunks.size === 0) {
        fs.rmSync(session.partPath, { force: true });
      }
    }
  }

  async complete(uploadId: string, projectId: string): Promise<UploadOpResult<StagedUploadMeta>> {
    if (!isValidUploadId(uploadId)) {
      return { ok: false, status: 400, error: 'Invalid uploadId.' };
    }
    const cleanProject = projectId.trim();
    if (!cleanProject || !this.opts.resolveProjectHome(cleanProject)) {
      return { ok: false, status: 404, error: 'Project not found.' };
    }
    const session = this.active.get(uploadId);
    if (!session || session.projectId !== cleanProject) {
      return { ok: false, status: 404, error: 'Upload session not found.' };
    }
    if (session.state !== 'staging') {
      return { ok: false, status: 409, error: 'Upload is already completing or cancelled.' };
    }
    if (session.activeChunks.size > 0) {
      return { ok: false, status: 409, error: 'Chunks are still being written.' };
    }
    if (session.receivedChunks.size !== session.totalChunks) {
      return { ok: false, status: 400, error: `Missing chunks (${session.receivedChunks.size}/${session.totalChunks} received).` };
    }

    // Flip synchronously before any async I/O so concurrent PUT /chunk or DELETE cannot race
    session.state = 'completing';

    try {
      const st = fs.lstatSync(session.partPath);
      if (!st.isFile() || st.size !== session.expectedSize) {
        session.state = 'aborted';
        fs.rmSync(session.partPath, { force: true });
        return { ok: false, status: 400, error: `Uploaded size mismatch (expected ${session.expectedSize} bytes, got ${st.size}).` };
      }

      const hash = crypto.createHash('sha256');
      if (session.expectedSize > 0) {
        await pipeline(fs.createReadStream(session.partPath), hash);
      }
      const sha256 = hash.digest('hex');

      const uploadsRoot = uploadsRootFor(session.projectHome);
      const destDir = path.join(uploadsRoot, uploadId);
      const destPath = path.resolve(destDir, session.safeName);
      if (!destPath.startsWith(`${path.resolve(uploadsRoot)}${path.sep}`)) {
        throw new Error('Resolved upload path escaped uploads root.');
      }

      fs.mkdirSync(destDir, { recursive: true, mode: 0o700 });
      fs.chmodSync(destDir, 0o700);
      fs.renameSync(session.partPath, destPath);
      fs.chmodSync(destPath, 0o600);

      const meta: StagedUploadMeta = {
        uploadId,
        name: session.safeName,
        path: destPath,
        size: session.expectedSize,
        sha256,
        mimeType: session.mimeType,
        createdAt: Date.now(),
      };
      const metaPath = path.join(destDir, UPLOAD_META_FILE);
      fs.writeFileSync(metaPath, `${JSON.stringify(meta, null, 2)}\n`, { mode: 0o600 });
      this.opts.log?.('info', 'upload.complete', { uploadId, projectId: cleanProject, size: meta.size });
      return { ok: true, status: 200, value: meta };
    } catch (error) {
      fs.rmSync(session.partPath, { force: true });
      return { ok: false, status: 500, error: error instanceof Error ? error.message : 'Failed to finalize upload.' };
    } finally {
      this.active.delete(uploadId);
    }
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
