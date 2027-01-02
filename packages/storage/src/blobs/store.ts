import { createHash, randomUUID } from 'node:crypto';
import {
  closeSync, copyFileSync, existsSync, fstatSync, fsyncSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, readSync, renameSync,
  rmSync, writeFileSync,
} from 'node:fs';
import { basename, dirname, join } from 'node:path';

const HASH = /^[0-9a-f]{64}$/;
/** Bytes of blob content one store keeps in memory, so a blob read again soon is served without touching the disk. */
const CACHE_BYTES = 24 * 1024 * 1024;
/** The folder of full check logs, one per check run id; kept beside the blobs so backups and project moves carry them. */
const LOGS = 'check-logs';
/** Full logs are kept for this many of the newest check runs. */
export const CHECK_LOGS_KEPT = 200;

/** One slice of a kept check log: its text, and where the next one starts (null at the end). Offsets are in bytes. */
export interface CheckLogSlice {
  readonly text: string;
  readonly offset: number;
  readonly nextOffset: number | null;
  readonly totalBytes: number;
}
/** What a platform answers when it cannot open or fsync a directory (Windows, some network filesystems). */
const NO_DIRECTORY_SYNC = new Set(['EISDIR', 'EPERM', 'EINVAL', 'ENOTSUP']);

/** What {@link BlobStore.put} kept: the SHA-256 that names the blob, and its size in bytes. */
interface StoredBlob {
  readonly hash: string;
  readonly sizeBytes: number;
}

/** A blob staged ahead of the row that will name it: no sweep removes it until `release`. */
interface StagedBlob extends StoredBlob {
  /** Call once the row naming the blob has committed, or has failed to; calling again does nothing. */
  release(): void;
}

/**
 * A content-addressed directory of blobs (`blobs/`): each one is a file named by the SHA-256 of its bytes, fanned out
 * under its first two hex digits (`blobs/ab/ab12…`), so equal content is stored once. All calls are synchronous, so
 * on the engine's one thread a write and the row that names it can never interleave with a sweep.
 *
 * A blob never changes under its hash, so the store keeps the most recently put or read ones in memory, up to
 * `cacheBytes` of content, dropping the least recently used first; a removed blob leaves the cache with its file.
 */
export class BlobStore {
  /** Cached content by hash, least recently used first (a `Map` keeps insertion order). */
  private readonly cache = new Map<string, { content: string; bytes: number }>();
  private cachedBytes = 0;
  /** How many unreleased stagings hold each hash; kept in memory only, as a staging never outlives its process. */
  private readonly pins = new Map<string, number>();

  constructor(
    private readonly dir: string,
    private readonly cacheBytes = CACHE_BYTES,
  ) {}

  /** Keeps `content` and returns its hash. A blob already there is left as it is; a new one appears whole or not at all. */
  put(content: string): StoredBlob {
    const bytes = Buffer.from(content, 'utf8');
    const hash = hashOf(bytes);
    if (!existsSync(this.path(hash))) this.write(hash, bytes, false);
    this.remember(hash, content, bytes.length);
    return { hash, sizeBytes: bytes.length };
  }

  /**
   * `put` for content that must survive a power cut before any row names it: the file and its directories are fsynced,
   * a damaged file already under the hash is rewritten, what is on disk is read back and checked, and the blob is
   * pinned against sweeps until released. Throws, pinning nothing, when it cannot be made so.
   */
  stage(content: string): StagedBlob {
    const bytes = Buffer.from(content, 'utf8');
    const hash = hashOf(bytes);
    const path = this.path(hash);
    if (existsSync(path) && readFileSync(path).equals(bytes)) sync(path, 'r+');
    else this.write(hash, bytes, true);
    for (const dir of [dirname(path), this.dir, dirname(this.dir)]) syncDirectory(dir);
    if (hashOf(readFileSync(path)) !== hash) throw new Error(`Blob ${hash} was not kept intact`);
    this.remember(hash, content, bytes.length);
    this.pins.set(hash, (this.pins.get(hash) ?? 0) + 1);
    let held = true;
    const release = (): void => {
      if (!held) return;
      held = false;
      const left = (this.pins.get(hash) ?? 1) - 1;
      if (left > 0) this.pins.set(hash, left);
      else this.pins.delete(hash);
    };
    return { hash, sizeBytes: bytes.length, release };
  }

  private write(hash: string, bytes: Buffer, durable: boolean): void {
    const path = this.path(hash);
    mkdirSync(dirname(path), { recursive: true });
    const temporary = `${path}.${randomUUID()}.tmp`;
    try {
      writeFileSync(temporary, bytes);
      if (durable) sync(temporary, 'r+');
      renameSync(temporary, path);
    } catch (error) {
      rmSync(temporary, { force: true });
      throw error;
    }
  }

  /** A new empty folder for a check's logs while it runs, on the same disk as the kept ones; the caller removes it. */
  logStaging(): string {
    const root = join(this.dir, LOGS);
    mkdirSync(root, { recursive: true });
    return mkdtempSync(join(root, 'run-'));
  }

  /** Removes folders a run left behind when the engine stopped under it. Only for startup: no check may be running. */
  clearLogStaging(): void {
    const root = join(this.dir, LOGS);
    if (!existsSync(root)) return;
    for (const name of readdirSync(root)) if (name.startsWith('run-')) rmSync(join(root, name), { recursive: true, force: true });
  }

  /**
   * Keeps the log at `source` as check run `runId`'s (none when null), and drops the one that falls out of the newest
   * `CHECK_LOGS_KEPT`. A log that cannot be kept costs only the log, never the run.
   */
  keepLog(runId: number, source: string | null): void {
    const path = this.logPath(runId);
    try {
      rmSync(path, { force: true });
      rmSync(this.logPath(runId - CHECK_LOGS_KEPT), { force: true });
      if (source === null) return;
      mkdirSync(dirname(path), { recursive: true });
      try {
        renameSync(source, path);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EXDEV') throw error;
        copyFileSync(source, path);
      }
    } catch (error) {
      console.error(`relay: keeping the log of check run ${runId}:`, error);
    }
  }

  /** At most `maxBytes` of check run `runId`'s full log from `offset`, cut between characters; null when none is kept. */
  readLog(runId: number, offset: number, maxBytes: number): CheckLogSlice | null {
    let file: number;
    try {
      file = openSync(this.logPath(runId), 'r');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw error;
    }
    try {
      const totalBytes = fstatSync(file).size;
      const from = Math.min(offset, totalBytes);
      // Up to 3 bytes more, to see whether the slice would end inside a character.
      const buffer = Buffer.alloc(Math.min(maxBytes + 3, totalBytes - from));
      const read = readSync(file, buffer, 0, buffer.length, from);
      let start = 0;
      while (start < read && isContinuation(buffer[start]!)) start++;
      let end = Math.min(read, maxBytes);
      while (end < read && isContinuation(buffer[end]!)) end++;
      const next = from + end;
      return { text: buffer.toString('utf8', start, end), offset: from + start, nextOffset: next < totalBytes ? next : null, totalBytes };
    } finally {
      closeSync(file);
    }
  }

  private logPath(runId: number): string {
    return join(this.dir, LOGS, `${runId}.log`);
  }

  /** The content of blob `hash`, from memory when it was put or read recently; throws if it is not kept. */
  read(hash: string): string {
    const cached = this.cache.get(hash);
    if (cached) {
      this.remember(hash, cached.content, cached.bytes);
      return cached.content;
    }
    const bytes = readFileSync(this.path(hash));
    const content = bytes.toString('utf8');
    this.remember(hash, content, bytes.length);
    return content;
  }

  /** Deletes blob `hash`, if it is kept; false, keeping it, while a staging pins it. */
  remove(hash: string): boolean {
    if (this.pins.has(hash)) return false;
    rmSync(this.path(hash), { force: true });
    this.forget(hash);
    return true;
  }

  /** The hash of every blob kept. Unfinished writes (`.tmp`) are not blobs. */
  list(): string[] {
    if (!existsSync(this.dir)) return [];
    return readdirSync(this.dir, { recursive: true, encoding: 'utf8' })
      .map((entry) => basename(entry))
      .filter((name) => HASH.test(name));
  }

  /** Removes the files a write killed midway left behind. Call only while nothing is writing, as at engine start. */
  removeUnfinished(): void {
    if (!existsSync(this.dir)) return;
    for (const entry of readdirSync(this.dir, { recursive: true, encoding: 'utf8' })) {
      if (entry.endsWith('.tmp')) rmSync(join(this.dir, entry), { force: true });
    }
  }

  /** Makes `hash` the most recently used entry, then drops the least recently used until the cache fits. */
  private remember(hash: string, content: string, bytes: number): void {
    this.forget(hash);
    if (bytes > this.cacheBytes) return;
    this.cache.set(hash, { content, bytes });
    this.cachedBytes += bytes;
    for (const [oldest, entry] of this.cache) {
      if (this.cachedBytes <= this.cacheBytes) break;
      this.cache.delete(oldest);
      this.cachedBytes -= entry.bytes;
    }
  }

  private forget(hash: string): void {
    const entry = this.cache.get(hash);
    if (!entry) return;
    this.cache.delete(hash);
    this.cachedBytes -= entry.bytes;
  }

  private path(hash: string): string {
    if (!HASH.test(hash)) throw new RangeError(`Not a blob hash: ${hash}`);
    return join(this.dir, hash.slice(0, 2), hash);
  }
}

/** A byte inside a UTF-8 character, not its first. */
const isContinuation = (byte: number): boolean => (byte & 0xc0) === 0x80;

const hashOf = (bytes: Buffer): string => createHash('sha256').update(bytes).digest('hex');

/** Fsyncs `path`, opened with `flags` (a file needs write access to be flushed on Windows). */
function sync(path: string, flags: 'r' | 'r+'): void {
  const fd = openSync(path, flags);
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

/** Makes the entries of `dir` durable, where the platform can. */
function syncDirectory(dir: string): void {
  try {
    sync(dir, 'r');
  } catch (error) {
    if (!NO_DIRECTORY_SYNC.has((error as NodeJS.ErrnoException).code ?? '')) throw error;
  }
}
