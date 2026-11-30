import { BLOB_KINDS, ORPHAN_AGE_MS, refsInJson, splitPayload, type Blobs } from './Blobs';
import type { StoreCore } from './StoreCore';

/**
 * The rows written before big payloads went to files (docs/plans/performance.md, "Owner's morning", item 6), moved
 * out in the background after the engine has started: a few rows at a time (`BATCH` rows, at most `BATCH_BYTES` of
 * them), the engine free between batches, so neither the start nor a reply ever waits on it. Where it got to is kept
 * (`project_state`, key `payloads.moved`), so a move cut short carries on from there at the next start.
 *
 * Nothing is lost when Relay stops part-way, however it stops: a row is rewritten only once every file it will name
 * is on disk (written, then synced); a row whose item was written again meanwhile is left (its new write moved its
 * own pieces). A file written for a row that was then not rewritten is named by nothing, and the sweep
 * (`sweepBlobs`) removes it later. The row keeps its revision and its time: what it holds is the same.
 */
// (`.2`: the rule of 2026-11-30, steps' texts over 4 KB and their output kept once; a store moved by the first rule is gone through again)
export const MOVED_KEY = 'payloads.moved.2';
/** Rows smaller than this have nothing to move or keep once. */
const ROW_OVER = 1024;
export const BATCH = 200;
export const BATCH_BYTES = 16 * 1024 * 1024;

export interface MoveDeps {
  core: StoreCore;
  blobs: Blobs;
  /** True once the engine is stopping: the move stops after the batch it is on. */
  stopped(): boolean;
  /** Between batches (the engine answers what is waiting). */
  pause?(): Promise<void>;
  batch?: number;
  batchBytes?: number;
  /** For tests: after a batch's files are written and before its rows are (a crash there is what is simulated). */
  beforeRows?(ids: number[]): void;
}

interface Moved {
  to: number;
  done: boolean;
}

const KINDS = BLOB_KINDS.map((kind) => `'${kind}'`).join(', ');
const breathe = () => new Promise<void>((resolve) => setTimeout(resolve, 5));

function movedOf(core: StoreCore): Moved {
  try {
    const row = core.get<{ json: string }>('SELECT json FROM project_state WHERE key = ?', MOVED_KEY);
    return row ? (JSON.parse(row.json) as Moved) : { to: 0, done: false };
  } catch {
    return { to: 0, done: false };
  }
}

/** (written with the rows it covers, in their transaction; no change event: no screen shows it) */
function setMoved(core: StoreCore, moved: Moved): void {
  core.run('INSERT INTO project_state (key, json, at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET json = excluded.json, at = excluded.at', MOVED_KEY, JSON.stringify(moved), core.clock.now());
}

export function payloadsMoved(core: StoreCore): boolean {
  return movedOf(core).done;
}

/** Moves the big payloads of rows written before, from where the last move got to. Returns what it did. */
export async function movePayloads(deps: MoveDeps): Promise<{ rows: number; moved: number; files: number; done: boolean }> {
  const { core, blobs } = deps;
  const limit = deps.batch ?? BATCH;
  const cap = deps.batchBytes ?? BATCH_BYTES;
  const pause = deps.pause ?? breathe;
  let at = movedOf(core);
  let rows = 0;
  let moved = 0;
  let files = 0;
  while (!at.done) {
    if (deps.stopped()) {
      return { rows, moved, files, done: false };
    }
    // (the rows' sizes first, from the row headers: a batch is never more than `cap` bytes read at once)
    const found = core.all<{ id: number; bytes: number }>(
      `SELECT rowid AS id, octet_length(payload_json) AS bytes FROM items WHERE rowid > ? AND kind IN (${KINDS}) AND octet_length(payload_json) > ? ORDER BY rowid LIMIT ?`,
      at.to,
      ROW_OVER,
      limit,
    );
    if (!found.length) {
      core.transaction(() => setMoved(core, { to: at.to, done: true }));
      at = { ...at, done: true };
      break;
    }
    const batch: number[] = [];
    let size = 0;
    for (const row of found) {
      if (batch.length && size + row.bytes > cap) {
        break;
      }
      batch.push(row.id);
      size += row.bytes;
    }
    const writes: { id: number; revision: number; json: string }[] = [];
    for (const id of batch) {
      const row = core.get<{ kind: string; revision: number; json: string }>('SELECT kind, revision, payload_json AS json FROM items WHERE rowid = ?', id);
      if (!row) {
        continue;
      }
      let payload: Record<string, unknown>;
      try {
        payload = JSON.parse(row.json) as Record<string, unknown>;
      } catch {
        continue;
      }
      const split = splitPayload(row.kind, payload);
      if (split.payload === payload) {
        continue;
      }
      await blobs.write(split.pieces);
      files += split.pieces.length;
      writes.push({ id, revision: row.revision, json: JSON.stringify(split.payload) });
    }
    deps.beforeRows?.(writes.map((write) => write.id));
    const last = batch[batch.length - 1];
    core.transaction(() => {
      for (const write of writes) {
        // (only the row as it was read: one written again since moved its own pieces when it was written)
        moved += core.run('UPDATE items SET payload_json = ? WHERE rowid = ? AND revision = ?', write.json, write.id, write.revision).changes;
      }
      setMoved(core, { to: last, done: false });
    });
    rows += batch.length;
    at = { to: last, done: false };
    await pause();
  }
  return { rows, moved, files, done: true };
}

/**
 * Removes the files no row names any more (a chat deleted, a move cut short, a step written again with new output),
 * older than an hour, read a batch of rows at a time. Returns how many files went.
 */
export async function sweepBlobs(deps: Pick<MoveDeps, 'core' | 'blobs' | 'stopped' | 'pause'> & { now: number }): Promise<number> {
  const { core, blobs } = deps;
  const pause = deps.pause ?? breathe;
  const held = blobs.list().filter((one) => one.at < deps.now - ORPHAN_AGE_MS);
  if (!held.length) {
    return 0;
  }
  const named = new Set<string>();
  let after = 0;
  for (;;) {
    if (deps.stopped()) {
      return 0;
    }
    const rows = core.all<{ id: number; json: string }>(`SELECT rowid AS id, payload_json AS json FROM items WHERE rowid > ? AND kind IN (${KINDS}) AND instr(payload_json, '"$relayBlob"') > 0 ORDER BY rowid LIMIT 500`, after);
    if (!rows.length) {
      break;
    }
    rows.forEach((row) => refsInJson(row.json, named));
    after = rows[rows.length - 1].id;
    await pause();
  }
  let removed = 0;
  for (const one of held) {
    // (looked at again right before: a file a row has named since the read above was marked new when it was)
    if (!named.has(one.hash) && blobs.removeIfOlder(one.hash, deps.now - ORPHAN_AGE_MS)) {
      removed += 1;
    }
  }
  return removed;
}

/**
 * Gives the room the moved rows left back to the disk, the safe way for a store that is open and in use. A store whose
 * `auto_vacuum` is incremental gives back its free pages (`PRAGMA incremental_vacuum`), a step that writes only the
 * pages it frees. A store made before that (`auto_vacuum` none, every store of Relay's so far) is rewritten once by
 * SQLite's own `VACUUM`, in place, on Relay's one connection, after setting `auto_vacuum` to incremental: SQLite
 * makes the new file inside its own transaction (all of it, or none of it on a crash), so no file is swapped under an
 * open connection. Then the write-ahead log is emptied. Only when there is room worth having (`worth`), and only at
 * a quiet moment, which the caller picks: the VACUUM holds the engine while it runs.
 */
export function reclaimSpace(core: StoreCore, worth = 8 * 1024 * 1024): 'incremental' | 'vacuumed' | 'none' {
  const pragma = (name: string) => Number(Object.values(core.get<Record<string, number>>(`PRAGMA ${name}`) ?? {})[0] ?? 0);
  const free = pragma('freelist_count') * pragma('page_size');
  if (free < worth) {
    return 'none';
  }
  if (pragma('auto_vacuum') === 2) {
    core.exec('PRAGMA incremental_vacuum');
    core.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    return 'incremental';
  }
  core.exec('PRAGMA auto_vacuum = INCREMENTAL');
  core.exec('VACUUM');
  core.exec('PRAGMA wal_checkpoint(TRUNCATE)');
  return 'vacuumed';
}
