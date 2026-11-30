import { createHash, randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { BLOB_KEY, isBlobRef, type BlobRef } from '../../shared/blobRef';

export { BLOB_KEY, isBlobRef, previewOf, type BlobRef } from '../../shared/blobRef';

/**
 * Big payloads out of the chat rows (docs/plans/performance.md, "Owner's morning", item 6). A pasted picture or a
 * tool's long output is kept as a file under the project's own folder, `<project home>/blobs/<sha256>`, named by
 * what it holds, so the same picture or output twice is one file. The item keeps a reference in its place: which
 * file, how big, what kind, and the start of a text (`preview`) for the lists that show one line of it.
 *
 * Which items, and what of them: a picture (base64 under `data`, beside a `mimeType`, `media_type` or an image or
 * base64 `type`) of over `IMAGE_OVER` characters, in a message or a step; and any one text of over `TEXT_OVER`
 * characters in a step (what a tool was given or gave back). Message words (what was asked and answered, a summary,
 * a thought) are never moved: Copy reply, `chat_history` and the hand-over notes read them as they are.
 */
/** A text of a step longer than this goes to a file. */
export const TEXT_OVER = 64 * 1024;
/** A picture longer than this (in base64 characters) goes to a file. */
export const IMAGE_OVER = 4096;
/** How much of a moved text stays in the row. */
export const PREVIEW_CHARS = 2000;
/** The kinds of item whose payloads may hold a moved piece. */
export const BLOB_KINDS: readonly string[] = ['user_message', 'tool_call'];
/** A file no row names, older than this, is removed by the sweep (a younger one may be one a row is being written for). */
export const ORPHAN_AGE_MS = 60 * 60_000;

const HASH = /^[0-9a-f]{64}$/;

/** A piece about to be written: its bytes, and the reference the row keeps. */
interface Piece {
  bytes: Buffer;
  ref: BlobRef;
}

function pieceOf(value: string, kind: 'image' | 'text'): Piece | undefined {
  if (kind === 'image') {
    const bytes = Buffer.from(value, 'base64');
    // (only a picture whose base64 reads back to the same characters: anything else stays as it is, exactly)
    if (bytes.toString('base64') !== value) {
      return undefined;
    }
    return { bytes, ref: { [BLOB_KEY]: createHash('sha256').update(bytes).digest('hex'), size: bytes.length, kind } };
  }
  // (a text with a broken pair of UTF-16 halves would not read back the same from UTF-8: it stays in the row)
  if (!(value as string & { isWellFormed?: () => boolean }).isWellFormed?.()) {
    return undefined;
  }
  const bytes = Buffer.from(value, 'utf8');
  return { bytes, ref: { [BLOB_KEY]: createHash('sha256').update(bytes).digest('hex'), size: bytes.length, kind, preview: value.slice(0, PREVIEW_CHARS) } };
}

const isImageHolder = (holder: Record<string, unknown>): boolean =>
  typeof holder.mimeType === 'string' || typeof holder.media_type === 'string' || holder.type === 'image' || holder.type === 'base64';

/**
 * The payload with what is big taken out, and the pieces to write first. Nothing in `payload` is changed; a
 * payload with nothing to take out comes back as it is (the same object), with no pieces.
 */
export function splitPayload(kind: string, payload: Record<string, unknown>): { payload: Record<string, unknown>; pieces: Piece[] } {
  if (!BLOB_KINDS.includes(kind)) {
    return { payload, pieces: [] };
  }
  const pieces: Piece[] = [];
  const texts = kind === 'tool_call';
  const walk = (value: unknown, holder: Record<string, unknown> | undefined, key: string | undefined): unknown => {
    if (typeof value === 'string') {
      const image = key === 'data' && holder !== undefined && isImageHolder(holder) && value.length > IMAGE_OVER;
      const piece = image ? pieceOf(value, 'image') : texts && value.length > TEXT_OVER ? pieceOf(value, 'text') : undefined;
      if (!piece) {
        return value;
      }
      pieces.push(piece);
      return piece.ref;
    }
    if (Array.isArray(value)) {
      let changed = false;
      const out = value.map((one) => {
        const next = walk(one, undefined, undefined);
        changed ||= next !== one;
        return next;
      });
      return changed ? out : value;
    }
    if (typeof value === 'object' && value !== null && !isBlobRef(value)) {
      const record = value as Record<string, unknown>;
      let out: Record<string, unknown> | undefined;
      for (const [name, one] of Object.entries(record)) {
        const next = walk(one, record, name);
        if (next !== one) {
          out ??= { ...record };
          out[name] = next;
        }
      }
      return out ?? value;
    }
    return value;
  };
  return { payload: walk(payload, undefined, undefined) as Record<string, unknown>, pieces };
}

/** Every file a payload names. */
export function refsIn(value: unknown, into: Set<string> = new Set()): Set<string> {
  if (isBlobRef(value)) {
    into.add(value[BLOB_KEY]);
  } else if (Array.isArray(value)) {
    value.forEach((one) => refsIn(one, into));
  } else if (typeof value === 'object' && value !== null) {
    Object.values(value).forEach((one) => refsIn(one, into));
  }
  return into;
}

/** The files a row's JSON names, read without parsing it. */
export function refsInJson(json: string, into: Set<string>): void {
  for (const match of json.matchAll(/"\$relayBlob":"([0-9a-f]{64})"/g)) {
    into.add(match[1]);
  }
}

/** The project's folder of moved pieces. Every write is durable (fsync of the file and the folder) before it returns. */
export class Blobs {
  /** Reads of a file, for tests: a list or the Dashboard never reads one. */
  reads = 0;

  constructor(readonly dir: string) {}

  private pathOf(hash: string): string {
    if (!HASH.test(hash)) {
      throw new Error(`not a blob name: ${hash}`);
    }
    return path.join(this.dir, hash);
  }

  has(hash: string): boolean {
    return fs.existsSync(this.pathOf(hash));
  }

  /** Writes the pieces now, each one durably, before the row that names them is written. One already there costs nothing. */
  writeSync(pieces: readonly Piece[]): void {
    let made = false;
    for (const piece of pieces) {
      const target = this.pathOf(piece.ref[BLOB_KEY]);
      if (fs.existsSync(target)) {
        this.touch(target);
        continue;
      }
      fs.mkdirSync(this.dir, { recursive: true });
      const temp = path.join(this.dir, `.tmp-${randomUUID()}`);
      const fd = fs.openSync(temp, 'w');
      try {
        fs.writeSync(fd, piece.bytes);
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }
      fs.renameSync(temp, target);
      made = true;
    }
    if (made) {
      this.syncDir();
    }
  }

  /** The same, without holding the engine while the disk writes: for the move of rows written before. */
  async write(pieces: readonly Piece[]): Promise<void> {
    let made = false;
    for (const piece of pieces) {
      const target = this.pathOf(piece.ref[BLOB_KEY]);
      if (fs.existsSync(target)) {
        this.touch(target);
        continue;
      }
      await fs.promises.mkdir(this.dir, { recursive: true });
      const temp = path.join(this.dir, `.tmp-${randomUUID()}`);
      const handle = await fs.promises.open(temp, 'w');
      try {
        await handle.writeFile(piece.bytes);
        await handle.sync();
      } finally {
        await handle.close();
      }
      await fs.promises.rename(temp, target);
      made = true;
    }
    if (made) {
      this.syncDir();
    }
  }

  /** (a file used again is marked as new, so the sweep of files no row names never takes one a row has just named) */
  private touch(target: string): void {
    const now = new Date();
    try {
      fs.utimesSync(target, now, now);
    } catch {
      // (gone between the look and the touch: the next write makes it again)
    }
  }

  private syncDir(): void {
    try {
      const fd = fs.openSync(this.dir, 'r');
      try {
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }
    } catch {
      // (a system that cannot sync a folder: the files themselves are synced)
    }
  }

  /** What a reference stands for, as it was before it was moved; undefined when its file is not there. */
  read(ref: BlobRef): string | undefined {
    let bytes: Buffer;
    try {
      bytes = fs.readFileSync(this.pathOf(ref[BLOB_KEY]));
    } catch {
      return undefined;
    }
    this.reads += 1;
    return ref.kind === 'image' ? bytes.toString('base64') : bytes.toString('utf8');
  }

  /** Every file held, with when it was last written or used. */
  list(): { hash: string; at: number }[] {
    let names: string[] = [];
    try {
      names = fs.readdirSync(this.dir);
    } catch {
      return [];
    }
    return names.flatMap((name) => {
      try {
        return HASH.test(name) || name.startsWith('.tmp-') ? [{ hash: name, at: fs.statSync(path.join(this.dir, name)).mtimeMs }] : [];
      } catch {
        return [];
      }
    });
  }

  /** Removes a file no row names, if it is still older than `before` (it is looked at again right before). */
  removeIfOlder(name: string, before: number): boolean {
    const target = path.join(this.dir, name);
    try {
      if (fs.statSync(target).mtimeMs >= before) {
        return false;
      }
      fs.rmSync(target, { force: true });
      return true;
    } catch {
      return false;
    }
  }

  /** How many bytes the folder holds. */
  bytes(): number {
    return this.list().reduce((sum, one) => {
      try {
        return sum + fs.statSync(path.join(this.dir, one.hash)).size;
      } catch {
        return sum;
      }
    }, 0);
  }
}

/**
 * The one way a reader gets an item's whole payload back: each reference replaced by what it stands for. A file that
 * is missing (it should never be) leaves the start of its text, or an empty picture, and is told to `missing`.
 */
export function joinPayload(payload: Record<string, unknown>, blobs: Blobs, missing?: (hash: string) => void): Record<string, unknown> {
  const walk = (value: unknown): unknown => {
    if (isBlobRef(value)) {
      const read = blobs.read(value);
      if (read === undefined) {
        missing?.(value[BLOB_KEY]);
        return value.preview ?? '';
      }
      return read;
    }
    if (Array.isArray(value)) {
      let changed = false;
      const out = value.map((one) => {
        const next = walk(one);
        changed ||= next !== one;
        return next;
      });
      return changed ? out : value;
    }
    if (typeof value === 'object' && value !== null) {
      let out: Record<string, unknown> | undefined;
      for (const [name, one] of Object.entries(value)) {
        const next = walk(one);
        if (next !== one) {
          out ??= { ...(value as Record<string, unknown>) };
          out[name] = next;
        }
      }
      return out ?? value;
    }
    return value;
  };
  return walk(payload) as Record<string, unknown>;
}
