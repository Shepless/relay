// The one rule for a file that arrives in pieces (an upload, a handover bundle): each piece is read whole, then
// appended only if it stays within the declared size, one piece at a time per file.
import { appendFile, readdir, rm, stat } from 'node:fs/promises';
import type { IncomingMessage } from 'node:http';
import { join } from 'node:path';
import { HttpError, readBody } from './router';

/** The most one chunk may carry. */
const MAX_CHUNK_BYTES = 8 * 1024 * 1024;
/** A transfer nothing has touched for this long is abandoned, and its folder is removed. */
const ABANDONED_MS = 24 * 60 * 60_000;

const TRANSFER_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** Whether `id` is a transfer id the server made (a UUID), so it is safe as a folder name. */
export const isTransferId = (id: string): boolean => TRANSFER_ID.test(id);

/**
 * Runs each step for one transfer only after every earlier step for it has settled, so two chunks (or a chunk and its
 * completion) never interleave. A transfer with nothing queued keeps no entry.
 */
export class Serial {
  private readonly tails = new Map<string, Promise<void>>();

  run<T>(id: string, step: () => Promise<T>): Promise<T> {
    const result = (this.tails.get(id) ?? Promise.resolve()).then(step);
    const tail = result.then(
      () => undefined,
      () => undefined,
    );
    this.tails.set(id, tail);
    void tail.then(() => {
      if (this.tails.get(id) === tail) this.tails.delete(id);
    });
    return result;
  }
}

/** What a transfer checks before a chunk is appended (it may refuse), and does after, within the same turn. */
interface ChunkSteps {
  before(): Promise<void>;
  after?(received: number): Promise<void>;
}

/**
 * Reads the request's body as one chunk, then, in `id`'s turn on `serial`: `before`, the append to `file` (refused if
 * it would take the file past `bytes`) and `after`. Answers the bytes received in all.
 */
export async function receiveChunk(serial: Serial, id: string, req: IncomingMessage, file: string, bytes: number, steps: ChunkSteps): Promise<number> {
  const chunk = await readBody(req, MAX_CHUNK_BYTES);
  return serial.run(id, async () => {
    await steps.before();
    const received = (await stat(file)).size + chunk.length;
    if (received > bytes) throw new HttpError(409, `The transfer is ${bytes} bytes; this chunk goes past its end`);
    await appendFile(file, chunk);
    await steps.after?.(received);
    return received;
  });
}

/** Removes each transfer folder in `dir` that nothing has touched for a day: none of its `markers` files changed since. */
export async function reapAbandoned(dir: string, markers: readonly string[]): Promise<void> {
  const now = Date.now();
  for (const id of await listOrNone(dir)) {
    if (!isTransferId(id)) continue;
    const touched = await Promise.all(markers.map((marker) => stat(join(dir, id, marker)).then((found) => found.mtimeMs, () => 0)));
    if (now - Math.max(0, ...touched) > ABANDONED_MS) await rm(join(dir, id), { recursive: true, force: true });
  }
}

/** The names in `dir`; none when it does not exist yet. */
export async function listOrNone(dir: string): Promise<string[]> {
  try {
    return await readdir(dir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
}
