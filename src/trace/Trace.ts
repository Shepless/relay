import * as fs from 'node:fs';
import * as nodePath from 'node:path';
import * as crypto from 'node:crypto';

import { fingerprint } from '../utils/Logger';

/**
 * The run journal ("flight recorder", docs/design/session-trace.md): one JSON Lines file of
 * events per extension host start, in extension storage, so a session can be analysed after
 * the fact. Local only: nothing here may reach the network (ESLint bans http, https and net
 * in src/trace/). Events never hold text: prompts, replies and tasks are recorded as their
 * length and fingerprint (`textStats`), tool titles clipped to one short line (`clipTitle`).
 */

/** Where a turn sits in the work: threaded through `runTurn` and stored on its `ActiveTurn`. */
export interface TurnTrace {
  chatId?: string;
  /** The run ledger's id (one user request across stages, hand-offs and loops). */
  runId?: string;
  kind?: 'chat' | 'task' | 'handoff' | 'nudge' | 'review-loop' | 'workflow' | 'side' | 'consult' | 'verify' | 'signoff';
  /**
   * The caller's session (hand-offs, loops, consults, sign-offs, workflow stages) and its turn
   * number: the one parent link the Dashboard and the Run Theater nest a turn on. Per turn, not
   * per session, because sessions are reused across rounds and callers.
   */
  parentSession?: string;
  parentTurn?: number;
  /** `parentSession` was not given but inferred from the caller's stream (`TurnRouter.begin`). */
  parentInferred?: boolean;
  /** A workflow run's id, its stage and round. */
  wf?: string;
  stage?: string;
  round?: number;
  /** The hand-off's id. */
  handoff?: string;
  spec?: string;
}

/** One line of the journal. Readers skip unknown types and fields; a breaking change bumps `v`. */
export interface TraceEvent {
  v: 1;
  t: string;
  seq: number;
  /** The journal's own id (one per extension host start), not a ledger run. */
  run: string;
  type: string;
  [field: string]: unknown;
}

export interface TraceOptions {
  /** Events kept in memory for `recent()` (default 2000). */
  ringSize?: number;
  /** Batch interval of the disk writer, ms (default 250). */
  flushMs?: number;
  /** A file is rotated to a new part at this size (default 8 MB). */
  maxFileBytes?: number;
  /** `prune()` deletes files older than this (default 14 days)... */
  maxAgeMs?: number;
  /** ...or, oldest first, while all files together are bigger than this (default 50 MB)... */
  maxTotalBytes?: number;
  /** ...but never a file modified within this long (default 60 minutes). */
  keepRecentMs?: number;
  /** Consecutive write failures before disk writing is switched off (default 5). */
  maxFailures?: number;
  /** For tests: the clock. */
  now?: () => Date;
}

const ENVELOPE = new Set(['v', 't', 'seq', 'run', 'type']);
const FILE_RE = /^events-\d{8}-[0-9a-z]+(?:-\d+)?\.jsonl$/;

/** A text as the journal may hold it: its length and fingerprint, never the text. */
export function textStats(text: string | null | undefined): { chars: number; hash: string } {
  return { chars: text?.length ?? 0, hash: fingerprint(text ?? '') };
}

/** A tool or permission title as the journal may hold it: first line, no control characters, 120 characters at most. */
export function clipTitle(title: string | null | undefined): string {
  const line = (title ?? '').split(/\r?\n/)[0].replace(/[\u0000-\u001f\u007f-\u009f]/g, '').trim();
  return line.length > 120 ? `${line.slice(0, 119)}…` : line;
}

/** A turn's place in the work, as event fields (undefined ones are left out of the line). */
export function traceFields(trace: (TurnTrace & { turn?: number }) | undefined): Record<string, unknown> {
  return trace ? { ...trace } : {};
}

function yyyymmdd(d: Date): string {
  return `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, '0')}${String(d.getDate()).padStart(2, '0')}`;
}

/**
 * The journal writer. `emit()` is synchronous and cheap: the event goes to the in-memory ring,
 * to live listeners (each in a try/catch: a bad subscriber never breaks a turn) and to a queue
 * that a timer appends to disk every `flushMs` through one chained `appendFile`. Every file
 * has one writer (this host), so no locking. It never throws, and stops writing to disk after
 * repeated failures (events still reach the ring and listeners).
 */
export class TraceJournal {
  readonly runId = crypto.randomBytes(3).toString('hex');
  private seq = 0;
  private ring: TraceEvent[] = [];
  private pending: string[] = [];
  private listeners = new Set<(ev: TraceEvent) => void>();
  private timer: ReturnType<typeof setTimeout> | undefined;
  private chain: Promise<void> = Promise.resolve();
  private part = 0;
  private bytes = 0;
  private fileName: string;
  private failures = 0;
  private diskOff = false;
  private disposed = false;
  private dirReady = false;
  private readonly opts: Required<Omit<TraceOptions, 'now'>> & { now: () => Date };

  constructor(readonly dir: string, options: TraceOptions = {}) {
    this.opts = {
      ringSize: options.ringSize ?? 2000,
      flushMs: options.flushMs ?? 250,
      maxFileBytes: options.maxFileBytes ?? 8 * 1024 * 1024,
      maxAgeMs: options.maxAgeMs ?? 14 * 24 * 3600_000,
      maxTotalBytes: options.maxTotalBytes ?? 50 * 1024 * 1024,
      keepRecentMs: options.keepRecentMs ?? 3600_000,
      maxFailures: options.maxFailures ?? 5,
      now: options.now ?? (() => new Date()),
    };
    this.fileName = this.nameOf(0);
  }

  /** The file events are being written to now. */
  get currentFile(): string {
    return nodePath.join(this.dir, this.fileName);
  }

  /** False once repeated write failures switched disk writing off. */
  get writing(): boolean {
    return !this.diskOff && !this.disposed;
  }

  /** Record an event. Never throws; returns the event (undefined after dispose). */
  emit(type: string, fields: Record<string, unknown> = {}): TraceEvent | undefined {
    if (this.disposed) { return undefined; }
    try {
      const ev: TraceEvent = { v: 1, t: this.opts.now().toISOString(), seq: ++this.seq, run: this.runId, type };
      for (const [k, val] of Object.entries(fields)) {
        if (!ENVELOPE.has(k) && val !== undefined) { ev[k] = val; }
      }
      this.ring.push(ev);
      // (trimmed in batches: one splice per ringSize events, not a shift per event)
      if (this.ring.length >= this.opts.ringSize * 2) { this.ring.splice(0, this.ring.length - this.opts.ringSize); }
      for (const l of this.listeners) {
        try { l(ev); } catch { /* a bad subscriber never breaks a turn */ }
      }
      if (!this.diskOff) {
        let line: string | undefined;
        try { line = JSON.stringify(ev); } catch { /* not serialisable: kept in memory only */ }
        if (line) {
          this.pending.push(line);
          this.schedule();
        }
      }
      return ev;
    } catch {
      return undefined;
    }
  }

  /** Live events, delivered synchronously as they are emitted. */
  onEvent(listener: (ev: TraceEvent) => void): { dispose(): void } {
    this.listeners.add(listener);
    return { dispose: () => { this.listeners.delete(listener); } };
  }

  /** The latest events in memory, oldest first (at most `limit`, at most the ring size). */
  recent(limit = this.opts.ringSize): TraceEvent[] {
    const n = Math.max(0, Math.min(limit, this.opts.ringSize, this.ring.length));
    return n ? this.ring.slice(this.ring.length - n) : [];
  }

  /** Write what is queued now; settles once every write so far is on disk (or failed). */
  flush(): Promise<void> {
    this.clearTimer();
    const lines = this.pending.splice(0);
    if (!lines.length || this.diskOff) { return this.chain; }
    const writes = this.plan(lines);
    this.chain = this.chain.then(async () => {
      for (const w of writes) {
        if (this.diskOff) { return; }
        try {
          if (!this.dirReady) { await fs.promises.mkdir(this.dir, { recursive: true }); this.dirReady = true; }
          await fs.promises.appendFile(w.file, w.data, 'utf8');
          this.failures = 0;
        } catch {
          this.failed();
        }
      }
    });
    return this.chain;
  }

  /** Write what is queued now, synchronously (deactivation: nothing async finishes there). */
  flushSync(): void {
    this.clearTimer();
    const lines = this.pending.splice(0);
    if (!lines.length || this.diskOff) { return; }
    for (const w of this.plan(lines)) {
      if (this.diskOff) { return; }
      try {
        if (!this.dirReady) { fs.mkdirSync(this.dir, { recursive: true }); this.dirReady = true; }
        fs.appendFileSync(w.file, w.data, 'utf8');
        this.failures = 0;
      } catch {
        this.failed();
      }
    }
  }

  /**
   * Delete old event files: older than `maxAgeMs`, then oldest first while all of them
   * together are over `maxTotalBytes`; never one modified within `keepRecentMs` (this
   * run's, another window's). Returns the files deleted. Never throws.
   */
  async prune(): Promise<string[]> {
    const deleted: string[] = [];
    try {
      const names = (await fs.promises.readdir(this.dir).catch(() => [] as string[])).filter(n => FILE_RE.test(n));
      const now = this.opts.now().getTime();
      const files: Array<{ path: string; mtime: number; size: number }> = [];
      for (const n of names) {
        const p = nodePath.join(this.dir, n);
        const st = await fs.promises.stat(p).catch(() => undefined);
        if (st?.isFile()) { files.push({ path: p, mtime: st.mtimeMs, size: st.size }); }
      }
      files.sort((a, b) => a.mtime - b.mtime);
      let total = files.reduce((s, f) => s + f.size, 0);
      for (const f of files) {
        if (now - f.mtime < this.opts.keepRecentMs) { continue; }
        if (now - f.mtime > this.opts.maxAgeMs || total > this.opts.maxTotalBytes) {
          try {
            await fs.promises.unlink(f.path);
            total -= f.size;
            deleted.push(f.path);
          } catch { /* gone already, or not ours to delete */ }
        }
      }
    } catch { /* pruning is best effort */ }
    return deleted;
  }

  /** Flush synchronously and stop: later events are ignored. */
  dispose(): void {
    if (this.disposed) { return; }
    this.flushSync();
    this.disposed = true;
    this.listeners.clear();
  }

  private schedule(): void {
    if (this.timer || this.disposed) { return; }
    this.timer = setTimeout(() => { this.timer = undefined; void this.flush(); }, this.opts.flushMs);
    // (never keeps a test process or the host alive on its own)
    (this.timer as { unref?: () => void }).unref?.();
  }

  private clearTimer(): void {
    if (this.timer) { clearTimeout(this.timer); this.timer = undefined; }
  }

  /** Lines grouped by the file each goes to: a file that would pass `maxFileBytes` rotates to a new part first. */
  private plan(lines: string[]): Array<{ file: string; data: string }> {
    const writes: Array<{ file: string; data: string }> = [];
    let buf = '';
    for (const l of lines) {
      const data = `${l}\n`;
      const size = Buffer.byteLength(data, 'utf8');
      if (this.bytes > 0 && this.bytes + size > this.opts.maxFileBytes) {
        if (buf) { writes.push({ file: this.currentFile, data: buf }); buf = ''; }
        this.part++;
        this.fileName = this.nameOf(this.part);
        this.bytes = 0;
      }
      buf += data;
      this.bytes += size;
    }
    if (buf) { writes.push({ file: this.currentFile, data: buf }); }
    return writes;
  }

  private nameOf(part: number): string {
    return `events-${yyyymmdd(this.opts.now())}-${this.runId}${part ? `-${part}` : ''}.jsonl`;
  }

  private failed(): void {
    this.dirReady = false;
    if (++this.failures >= this.opts.maxFailures) {
      this.diskOff = true;
      this.pending = [];
    }
  }
}

/** This extension host's journal, set at activation: what `traceEvent` writes to. */
let active: TraceJournal | undefined;

export function setActiveTrace(journal: TraceJournal | undefined): void {
  active = journal;
}

export function activeTrace(): TraceJournal | undefined {
  return active;
}

/** Record an event in this host's journal, if there is one. Never throws. */
export function traceEvent(type: string, fields: Record<string, unknown> = {}): void {
  active?.emit(type, fields);
}
