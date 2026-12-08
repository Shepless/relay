import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';

const HASH = /^[0-9a-f]{64}$/;
/** Bytes of blob content one store keeps in memory, so a blob read again soon is served without touching the disk. */
const CACHE_BYTES = 24 * 1024 * 1024;

/** What {@link BlobStore.put} kept: the SHA-256 that names the blob, and its size in bytes. */
interface StoredBlob {
  readonly hash: string;
  readonly sizeBytes: number;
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

  constructor(
    private readonly dir: string,
    private readonly cacheBytes = CACHE_BYTES,
  ) {}

  /** Keeps `content` and returns its hash. A blob already there is left as it is; a new one appears whole or not at all. */
  put(content: string): StoredBlob {
    const bytes = Buffer.from(content, 'utf8');
    const hash = createHash('sha256').update(bytes).digest('hex');
    const path = this.path(hash);
    if (!existsSync(path)) {
      mkdirSync(join(this.dir, hash.slice(0, 2)), { recursive: true });
      const temporary = `${path}.${randomUUID()}.tmp`;
      try {
        writeFileSync(temporary, bytes);
        renameSync(temporary, path);
      } catch (error) {
        rmSync(temporary, { force: true });
        throw error;
      }
    }
    this.remember(hash, content, bytes.length);
    return { hash, sizeBytes: bytes.length };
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

  /** Deletes blob `hash`, if it is kept. */
  remove(hash: string): void {
    rmSync(this.path(hash), { force: true });
    this.forget(hash);
  }

  /** The hash of every blob kept. Unfinished writes (`.tmp`) are not blobs. */
  list(): string[] {
    if (!existsSync(this.dir)) return [];
    return readdirSync(this.dir, { recursive: true, encoding: 'utf8' })
      .map((entry) => basename(entry))
      .filter((name) => HASH.test(name));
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
