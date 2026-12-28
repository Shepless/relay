// The Deep audit's journal in `architecture_audit_slots`: one pending plan per window, its header row and one row per
// answered slot. Every answer's blob is written before the row that names it, so a crash loses only what was in flight.
import { sweepOrphanBlobs, type BlobStore, type SqlConnection } from '@relay-v3/storage';
import {
  batchKey, batchPrefix, planIdOf, readHeader, readSlot, rejectCheckpoint, resumeIdentity, serializeHeader, serializeSlot, slotKey,
  type AuditHeader, type SlotAnswer,
} from './audit-checkpoint';

const HEADER_KEY = 'header';
const ROWS = 'SELECT slot_key AS key, plan_id AS planId, blob_hash AS hash FROM architecture_audit_slots WHERE window_days = ?';
const ONE_ROW = 'SELECT plan_id AS planId, blob_hash AS hash FROM architecture_audit_slots WHERE window_days = ? AND slot_key = ?';
const UPSERT = `INSERT INTO architecture_audit_slots (window_days, slot_key, plan_id, blob_hash) VALUES (?, ?, ?, ?)
  ON CONFLICT (window_days, slot_key) DO UPDATE SET plan_id = excluded.plan_id, blob_hash = excluded.blob_hash`;
const DELETE_ROW = 'DELETE FROM architecture_audit_slots WHERE window_days = ? AND slot_key = ? RETURNING blob_hash AS hash';
const DELETE_WINDOW = 'DELETE FROM architecture_audit_slots WHERE window_days = ? RETURNING blob_hash AS hash';
// Reads the whole table, which holds at most one plan per window.
const DELETE_OTHER_WINDOWS = 'DELETE FROM architecture_audit_slots WHERE window_days IS NOT ? RETURNING blob_hash AS hash';

export interface JournalStore {
  readonly conn: SqlConnection;
  readonly blobs: BlobStore;
}

interface Row { readonly key: string; readonly planId: string; readonly hash: string }
type WindowDays = AuditHeader['windowDays'];

const rowOf = (conn: SqlConnection, windowDays: WindowDays, key: string) =>
  conn.prepare(ONE_ROW).get(windowDays, key) as Omit<Row, 'key'> | undefined;

const deleteWindow = (conn: SqlConnection, windowDays: WindowDays): string[] =>
  (conn.prepare(DELETE_WINDOW).all(windowDays) as { hash: string }[]).map((row) => row.hash);

/**
 * Drops the pending audits of every window but `keep`, whose own audit is publishing. Windows share one review, so new
 * quality results replace the baseline all of them froze, and resuming one would bring the old results back. Call in the
 * transaction that stores the review, then sweep the returned blobs.
 */
export const dropSupersededAudits = (conn: SqlConnection, keep: WindowDays | null): string[] =>
  (conn.prepare(DELETE_OTHER_WINDOWS).all(keep) as { hash: string }[]).map((row) => row.hash);

/** Writes `content`, then lets `commit` name it in one transaction. Whatever ends up unnamed, old or new, is swept. */
function commitBlob({ conn, blobs }: JournalStore, content: string, commit: (hash: string) => readonly string[]): void {
  const { hash } = blobs.put(content);
  let displaced: readonly string[] = [hash];
  try {
    displaced = conn.transaction(() => commit(hash));
  } finally {
    sweepOrphanBlobs(conn, blobs, displaced);
  }
}

/** The answered prompts of a staged synthesis still to be saved, by key; anything else left in `rows` is not used. */
function pendingBatches(header: AuditHeader, saved: readonly (SlotAnswer | undefined)[], rows: Map<string, Row>, planId: string): Map<string, string> {
  const batches = new Map<string, string>();
  header.passes.forEach((pass, index) => {
    const key = pass.kind === 'synthesis' && !saved[index] ? slotKey(header, index, saved) : null;
    if (key === null) return;
    for (const [rowKey, row] of rows) {
      if (!rowKey.startsWith(batchPrefix(key)) || row.planId !== planId) continue;
      batches.set(rowKey, row.hash);
      rows.delete(rowKey);
    }
  });
  return batches;
}

export class AuditJournal {
  private constructor(
    private readonly store: JournalStore,
    readonly planId: string,
    /** As frozen when the audit started. */
    readonly header: AuditHeader,
    /** Aligned with `header.passes`; a hole is a slot still to be asked. */
    private readonly saved: (SlotAnswer | undefined)[],
    /** Blob hashes of the answered prompts of a staged synthesis, by `batchKey`. */
    private readonly batches: Map<string, string>,
  ) {}

  /** Replaces whatever the window had pending with a new plan and no answers. */
  static start(store: JournalStore, header: AuditHeader): AuditJournal {
    const planId = planIdOf(header);
    commitBlob(store, serializeHeader(header), (hash) => {
      const displaced = deleteWindow(store.conn, header.windowDays);
      store.conn.prepare(UPSERT).run(header.windowDays, HEADER_KEY, planId, hash);
      return displaced;
    });
    return new AuditJournal(store, planId, header, header.passes.map(() => undefined), new Map());
  }

  /** The window's pending audit as `restore` would resume it, or null; reads only. */
  static peek(store: JournalStore, current: AuditHeader): AuditJournal | null {
    return AuditJournal.read(store, current).journal;
  }

  /**
   * The window's pending audit with every answer that still holds, or null when `current` would ask something else; a
   * plan that cannot be resumed is cleared. A damaged answer, and each one built on it, is dropped to be asked again.
   */
  static restore(store: JournalStore, current: AuditHeader): AuditJournal | null {
    const { conn, blobs } = store;
    const { journal, unused } = AuditJournal.read(store, current);
    const dropped = conn.transaction(() => (journal
      ? unused.flatMap((key) => (conn.prepare(DELETE_ROW).all(current.windowDays, key) as { hash: string }[]).map((row) => row.hash))
      : deleteWindow(conn, current.windowDays)));
    sweepOrphanBlobs(conn, blobs, dropped);
    return journal;
  }

  private static read(store: JournalStore, current: AuditHeader): { journal: AuditJournal | null; unused: string[] } {
    const { conn, blobs } = store;
    const rows = new Map((conn.prepare(ROWS).all(current.windowDays) as unknown as Row[]).map((row) => [row.key, row]));
    const head = rows.get(HEADER_KEY);
    if (rows.size === 0) return { journal: null, unused: [] };
    const header = head ? readHeader(blobs, head.hash, head.planId) : rejectCheckpoint('the header is gone');
    if (!head || !header || resumeIdentity(header) !== resumeIdentity(current)) return { journal: null, unused: [] };
    rows.delete(HEADER_KEY);
    const saved: (SlotAnswer | undefined)[] = header.passes.map(() => undefined);
    header.passes.forEach((_, index) => {
      const key = slotKey(header, index, saved);
      const row = key === null ? undefined : rows.get(key);
      if (key === null || row?.planId !== head.planId) return;
      const answer = readSlot(blobs, row.hash, { header, planId: head.planId, index, key });
      if (!answer) return;
      saved[index] = answer;
      rows.delete(key);
    });
    const batches = pendingBatches(header, saved, rows, head.planId);
    // What is left is damaged, or built on an answer that is.
    return { journal: new AuditJournal(store, head.planId, header, saved, batches), unused: [...rows.keys()] };
  }

  /** The saved answer of the pass at `index`. */
  answer(index: number): SlotAnswer | undefined {
    return this.saved[index];
  }

  /** Returns only once the answer is durable; throws, leaving nothing behind, if it cannot be or the run is over. */
  save(index: number, answer: SlotAnswer, signal: AbortSignal): void {
    const key = slotKey(this.header, index, this.saved);
    if (key === null) throw new Error('A Deep audit answer cannot be saved before the answers it builds on.');
    this.saved[index] = this.write(index, key, answer, signal).answer;
  }

  /** The saved answer to one prompt of the staged synthesis at `index`, or undefined when it must be asked. */
  batchAnswer(index: number, prompt: string): SlotAnswer['reply'] | undefined {
    const key = this.batchKeyOf(index, prompt);
    const hash = this.batches.get(key);
    return hash === undefined ? undefined
      : readSlot(this.store.blobs, hash, { header: this.header, planId: this.planId, index, key })?.reply;
  }

  /** Saves the answer to one prompt of the staged synthesis at `index`, durably, so a retry asks only the rest. */
  saveBatch(index: number, prompt: string, answer: SlotAnswer, signal: AbortSignal): void {
    const key = this.batchKeyOf(index, prompt);
    this.batches.set(key, this.write(index, key, answer, signal).hash);
  }

  private batchKeyOf(index: number, prompt: string): string {
    const key = slotKey(this.header, index, this.saved);
    if (key === null || this.header.passes[index]?.kind !== 'synthesis') throw new Error('Only a synthesis whose answers exist is staged.');
    return batchKey(key, prompt);
  }

  private write(index: number, key: string, answer: SlotAnswer, signal: AbortSignal): { answer: SlotAnswer; hash: string } {
    const { header, planId, store: { conn } } = this;
    const slot = serializeSlot({ header, planId, index, key }, answer);
    signal.throwIfAborted();
    let written = '';
    commitBlob(this.store, slot.content, (hash) => {
      this.assertCurrent();
      const previous = rowOf(conn, header.windowDays, key)?.hash;
      conn.prepare(UPSERT).run(header.windowDays, key, planId, hash);
      written = hash;
      return previous ? [previous] : [];
    });
    return { answer: slot.answer, hash: written };
  }

  /** Runs `write` and clears every pending audit in one transaction, so `write` must not open its own. */
  publish(write: () => void): void {
    const { conn, blobs } = this.store;
    const displaced = conn.transaction(() => {
      this.assertCurrent();
      write();
      return dropSupersededAudits(conn, null);
    });
    sweepOrphanBlobs(conn, blobs, displaced);
  }

  /** Inside a transaction: another plan may have replaced this one. */
  private assertCurrent(): void {
    if (rowOf(this.store.conn, this.header.windowDays, HEADER_KEY)?.planId !== this.planId) {
      throw new Error('This Deep audit plan is no longer the pending one.');
    }
  }
}
