import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';

const HASH = /^[0-9a-f]{64}$/;

/** What {@link BlobStore.put} kept: the SHA-256 that names the blob, and its size in bytes. */
interface StoredBlob {
  readonly hash: string;
  readonly sizeBytes: number;
}

/**
 * A content-addressed directory of blobs (`blobs/`): each one is a file named by the SHA-256 of its bytes, fanned out
 * under its first two hex digits (`blobs/ab/ab12…`), so equal content is stored once. All calls are synchronous, so
 * on the engine's one thread a write and the row that names it can never interleave with a sweep.
 */
export class BlobStore {
  constructor(private readonly dir: string) {}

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
    return { hash, sizeBytes: bytes.length };
  }

  /** The content of blob `hash`; throws if it is not kept. */
  read(hash: string): string {
    return readFileSync(this.path(hash), 'utf8');
  }

  /** Deletes blob `hash`, if it is kept. */
  remove(hash: string): void {
    rmSync(this.path(hash), { force: true });
  }

  /** The hash of every blob kept. Unfinished writes (`.tmp`) are not blobs. */
  list(): string[] {
    if (!existsSync(this.dir)) return [];
    return readdirSync(this.dir, { recursive: true, encoding: 'utf8' })
      .map((entry) => basename(entry))
      .filter((name) => HASH.test(name));
  }

  private path(hash: string): string {
    if (!HASH.test(hash)) throw new RangeError(`Not a blob hash: ${hash}`);
    return join(this.dir, hash.slice(0, 2), hash);
  }
}
