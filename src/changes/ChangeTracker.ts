import * as nodeFs from 'node:fs';
import * as os from 'node:os';
import * as nodePath from 'node:path';
import { createHash } from 'node:crypto';

import { relayDir } from '../utils/RelayHome';

/**
 * Files that are never the user's work, so never shown as an agent's change: a runner's own
 * state (`~/.claude`, `~/.gemini`, `~/.codex`: plan files, settings) and the git worktrees of
 * parallel hand-offs (`<relay folder>/worktrees`: their diff is reported by the hand-off).
 */
export function isHousekeepingPath(p: string, home = os.homedir()): boolean {
  const dirs = [...['.claude', '.gemini', '.codex'].map(d => nodePath.join(home, d)), nodePath.join(relayDir(home), 'worktrees')];
  return dirs.some(d => p === d || p.startsWith(d + nodePath.sep));
}

/** Saved form of a file's text: inline (no blob folder), or the name of its blob file. */
type SavedText = string | null | { blob: string };

export interface FileIO {
  /** Returns file text, or null when the file does not exist. */
  read(path: string): Promise<string | null>;
  write(path: string, content: string): Promise<void>;
  remove(path: string): Promise<void>;
  /**
   * Read straight from disk, bypassing editor buffers. Used for agents that
   * write files themselves: the buffer may lag behind the disk write.
   */
  readDisk?(path: string): Promise<string | null>;
}

export interface Store {
  get<T>(key: string): T | undefined;
  update(key: string, value: unknown): PromiseLike<void>;
}

export interface PendingChange {
  /** Content before the first un-kept agent write; null = file did not exist. */
  baseline: string | null;
  /** Last content the agent wrote; used to detect user edits made afterwards. */
  agentText: string;
  /** Bumped whenever the baseline is (re)set so diff URIs are not cached. */
  version: number;
  /** The chat that made it (the Changes tab groups by it). */
  owner?: ChangeOwner;
  /** The agent that last wrote it (`Coder`), which may differ from the group's first writer. */
  agent?: string;
  /** When an agent last wrote it (ms since epoch). */
  updatedAt?: number;
  /**
   * Made by `captureBaseline` before anyone knew how the edit would be shown, and not confirmed
   * since (no write, result or card): the turn that made it drops it unless it got a card.
   */
  provisional?: boolean;
  /**
   * The repository commit (`HEAD`) seen while the change was still uncommitted: once `HEAD`
   * moves and the file matches the new commit, the change was committed (see ChangeReconciler).
   */
  headAtCapture?: string;
}

/** Where a change was made: shown in the Changes tab so the user can tell why a file is there. */
export type ChangeSource = 'chat' | 'task' | 'handoff' | 'review-loop' | 'workflow' | 'cli';

/** Which chat made a change: shown as the group a pending change sits under. */
export interface ChangeOwner {
  /** Stable group key (a chat id, else the agent session's root). */
  key: string;
  label: string;
  /** The Relay chat, to open it from the group. */
  chatId?: string;
  /** The folder the chat works in, when not the open workspace. */
  folder?: string;
  /** The agent whose session wrote it (base name, `Coder`). */
  agent?: string;
  source?: ChangeSource;
  /** The slice spec the chat is bound to. */
  spec?: string;
  /** Why the change is held here rather than in the chat's own Keep/Undo bar. */
  reason?: string;
}

type Owner = ChangeOwner | undefined;

export interface UndoResult {
  undone: boolean;
  /** True when the file differs from what the agent wrote (user edited it). */
  userEdited: boolean;
}

const STORE_KEY = 'relay.pendingChanges';

/**
 * Tracks files modified by agents as "pending" until the user keeps them.
 * Pure logic — no vscode dependency, so it can be tested in plain node.
 */
export class ChangeTracker {
  private entries = new Map<string, PendingChange>();
  private chains = new Map<string, Promise<unknown>>();
  private listeners = new Set<() => void>();
  private versionCounter = 0;

  private saveTimer: ReturnType<typeof setTimeout> | undefined;
  private ownerResolver: ((sessionId: string) => ChangeOwner | undefined) | undefined;

  constructor(
    private readonly io: FileIO,
    private readonly store: Store,
    private readonly log: (msg: string) => void = () => {},
    /**
     * `blobDir`: file texts are kept there (one file per distinct text, named by its hash),
     * so the store holds a small index, not every pending file's full text. `saveDelayMs`:
     * saves of the index are batched (agents write in bursts); `flush()` saves at once.
     */
    private readonly options: { blobDir?: string; saveDelayMs?: number } = {},
  ) {
    const saved = store.get<Record<string, Omit<PendingChange, 'baseline' | 'agentText'> & { baseline: SavedText; agentText: SavedText }>>(STORE_KEY) ?? {};
    for (const [path, entry] of Object.entries(saved)) {
      try {
        const baseline = this.loadText(entry.baseline);
        this.entries.set(path, { ...entry, baseline, agentText: this.loadText(entry.agentText) ?? '' });
        this.versionCounter = Math.max(this.versionCounter, entry.version);
      } catch (e) {
        this.log(`ChangeTracker: dropped ${path}: its saved text is missing (${e})`);
      }
    }
  }

  private extraIgnored: (path: string) => boolean = () => false;
  /** Files never tracked: housekeeping (see isHousekeepingPath) and whatever `setIgnore` adds. */
  private ignored(path: string): boolean {
    return isHousekeepingPath(path) || this.extraIgnored(path);
  }
  /** More files never tracked, on top of the built-in housekeeping paths. */
  setIgnore(fn: (path: string) => boolean): void {
    this.extraIgnored = fn;
  }

  /** Set how an agent session maps to its chat (hand-offs map to the chat that started the work). */
  setOwnerResolver(fn: (sessionId: string) => ChangeOwner | undefined): void {
    this.ownerResolver = fn;
  }

  /** The chat behind an agent session, if known. */
  ownerOf(sessionId: string | undefined): ChangeOwner | undefined {
    return sessionId && this.ownerResolver ? this.ownerResolver(sessionId) : undefined;
  }

  private loadText(saved: SavedText): string | null {
    if (saved === null || typeof saved === 'string') { return saved; }
    return nodeFs.readFileSync(nodePath.join(this.options.blobDir ?? '', saved.blob), 'utf8');
  }

  /** A text as saved: inline, or written once to the blob folder under its hash. */
  private saveText(text: string | null): SavedText {
    if (text === null || !this.options.blobDir || text.length < 1024) { return text; }
    const blob = `${createHash('sha1').update(text).digest('hex')}.txt`;
    const file = nodePath.join(this.options.blobDir, blob);
    if (!nodeFs.existsSync(file)) {
      nodeFs.mkdirSync(this.options.blobDir, { recursive: true });
      nodeFs.writeFileSync(file, text);
    }
    return { blob };
  }

  /** Save the index now (e.g. on shutdown) and drop blobs no entry uses. */
  async flush(): Promise<void> {
    if (this.saveTimer) { clearTimeout(this.saveTimer); this.saveTimer = undefined; }
    await this.writeIndex();
    if (this.options.blobDir && nodeFs.existsSync(this.options.blobDir)) {
      const used = new Set(JSON.stringify(this.store.get(STORE_KEY) ?? {}).match(/[0-9a-f]{40}\.txt/g) ?? []);
      for (const f of nodeFs.readdirSync(this.options.blobDir)) { if (!used.has(f)) { nodeFs.rmSync(nodePath.join(this.options.blobDir, f), { force: true }); } }
    }
  }

  private async writeIndex(): Promise<void> {
    const index = Object.fromEntries([...this.entries].map(([p, e]) => [p, { ...e, baseline: this.saveText(e.baseline), agentText: this.saveText(e.agentText) }]));
    await this.store.update(STORE_KEY, index);
  }

  onDidChange(listener: () => void): { dispose(): void } {
    this.listeners.add(listener);
    return { dispose: () => this.listeners.delete(listener) };
  }

  list(): Array<[string, PendingChange]> {
    return [...this.entries.entries()].sort(([a], [b]) => a.localeCompare(b));
  }

  /**
   * The changes waiting for Keep or Undo: every entry but the provisional ones (a turn still
   * deciding how to show the edit; see `captureBaseline`). What the Dashboard, the Changes tab
   * and its badge all count, so they always agree.
   */
  pending(): Array<[string, PendingChange]> {
    return this.list().filter(([, e]) => !e.provisional);
  }

  get(path: string): PendingChange | undefined {
    return this.entries.get(path);
  }

  get size(): number {
    return this.entries.size;
  }

  /** Who wrote a new entry and when. */
  private writer(owner: Owner): Pick<PendingChange, 'agent' | 'updatedAt'> {
    return { ...(owner?.agent ? { agent: owner.agent } : {}), updatedAt: Date.now() };
  }

  /** A new write to a listed file: the group stays the first owner's, the writer and time are the latest. */
  private touch(entry: PendingChange, owner: Owner): void {
    entry.owner ??= owner;
    if (owner?.agent) { entry.agent = owner.agent; }
    entry.updatedAt = Date.now();
  }

  /** Call right before the client writes `newContent` on behalf of an agent. */
  beforeAgentWrite(path: string, newContent: string, owner?: Owner): Promise<void> {
    if (this.ignored(path)) { return Promise.resolve(); }
    return this.serial(path, async () => {
      const existing = this.entries.get(path);
      if (existing) {
        existing.agentText = newContent;
        delete existing.provisional;
        this.touch(existing, owner);
      } else {
        const baseline = await this.io.read(path);
        this.entries.set(path, { baseline, agentText: newContent, version: ++this.versionCounter, owner, ...this.writer(owner) });
      }
      await this.persist();
    });
  }

  /**
   * Snapshot the current content as baseline before an agent edits a file it
   * writes itself. No-op when an entry already exists. Resolves to whether it
   * created the entry (a provisional one: dropped again if VS Code's chat shows
   * the edit natively, see `discard`).
   */
  captureBaseline(path: string, owner?: Owner): Promise<boolean> {
    if (this.ignored(path)) { return Promise.resolve(false); }
    return this.serial(path, async () => {
      const existing = this.entries.get(path);
      if (existing) { if (owner) { this.touch(existing, owner); await this.persist(); } return false; }
      const baseline = await this.readDisk(path);
      this.entries.set(path, { baseline, agentText: baseline ?? '', version: ++this.versionCounter, owner, ...this.writer(owner), provisional: true });
      await this.persist();
      return true;
    });
  }

  /**
   * Forget a file without touching it: its change is shown (and kept or undone) elsewhere,
   * in VS Code's own chat editing session. Same as `keep`, named for what callers mean.
   */
  discard(path: string): Promise<void> {
    return this.keep(path);
  }

  /**
   * After the agent finished with a file: record what it left on disk, or drop
   * the entry when nothing changed (edit rejected / failed). Returns whether a
   * pending change remains.
   */
  noteAgentResult(path: string): Promise<boolean> {
    return this.serial(path, async () => {
      const entry = this.entries.get(path);
      if (!entry) { return false; }
      const current = await this.readDisk(path);
      if (current === entry.baseline) {
        this.entries.delete(path);
        await this.persist();
        return false;
      }
      entry.agentText = current ?? '';
      delete entry.provisional;
      await this.persist();
      return true;
    });
  }

  /**
   * Record a change found by comparing the workspace before and after a turn
   * (e.g. a shell command edited the file). An existing entry keeps its
   * earlier baseline, so undo still restores the pre-agent content.
   */
  noteTurnChange(path: string, before: string | null, owner?: Owner): Promise<void> {
    if (this.ignored(path)) { return Promise.resolve(); }
    return this.serial(path, async () => {
      const existing = this.entries.get(path);
      if (existing) {
        // (shown on a card now: no longer provisional)
        if (owner) { this.touch(existing, owner); }
        if (owner || existing.provisional) { delete existing.provisional; await this.persist(); }
        return;
      }
      this.entries.set(path, { baseline: before, agentText: before ?? '', version: ++this.versionCounter, owner, ...this.writer(owner) });
      await this.persist();
    });
  }

  /**
   * For agents that write files themselves and only report a diff.
   * Strict: only adopts oldText as baseline when disk already equals newText
   * exactly (guards against fragment diffs) and no entry exists yet.
   */
  noteExternalDiff(path: string, oldText: string | null | undefined, newText: string): Promise<void> {
    if (this.ignored(path)) { return Promise.resolve(); }
    return this.serial(path, async () => {
      const existing = this.entries.get(path);
      if (existing) {
        if (existing.agentText === newText) { if (existing.provisional) { delete existing.provisional; await this.persist(); } return; }
        if (await this.io.read(path) === newText) { existing.agentText = newText; delete existing.provisional; await this.persist(); }
        return;
      }
      const current = await this.io.read(path);
      if (current !== newText) {
        this.log(`ChangeTracker: skip external diff for ${path} (disk != newText)`);
        return;
      }
      const baseline = oldText ?? null;
      if (baseline === newText) { return; }
      this.entries.set(path, { baseline, agentText: newText, version: ++this.versionCounter, updatedAt: Date.now() });
      await this.persist();
    });
  }

  keep(path: string): Promise<void> {
    return this.serial(path, async () => {
      if (this.entries.delete(path)) { await this.persist(); }
    });
  }

  /**
   * Restore baseline. Unless `force`, refuses when the user edited the file
   * after the agent (returns userEdited=true, undone=false) so callers can confirm.
   */
  undo(path: string, force = false): Promise<UndoResult> {
    return this.serial(path, async () => {
      const entry = this.entries.get(path);
      if (!entry) { return { undone: false, userEdited: false }; }
      // An editor buffer that still shows the baseline is just stale, not a user edit
      const [current, buffer] = await Promise.all([this.readDisk(path), this.io.read(path)]);
      const userEdited = (current !== null && current !== entry.agentText)
        || (buffer !== null && buffer !== current && buffer !== entry.baseline);
      if (userEdited && !force) { return { undone: false, userEdited }; }
      if (entry.baseline === null) {
        if (current !== null) { await this.io.remove(path); }
      } else {
        await this.io.write(path, entry.baseline);
      }
      this.entries.delete(path);
      await this.persist();
      return { undone: true, userEdited };
    });
  }

  /** Keep every pending change, or only those whose path passes `filter`. */
  async keepAll(filter: (path: string) => boolean = () => true): Promise<void> {
    const paths = [...this.entries.keys()].filter(filter);
    if (!paths.length) { return; }
    paths.forEach(p => this.entries.delete(p));
    await this.persist();
  }

  /** Returns paths that were skipped because the user edited them. */
  async undoAll(force = false, filter: (path: string) => boolean = () => true): Promise<string[]> {
    const skipped: string[] = [];
    for (const path of [...this.entries.keys()].filter(filter)) {
      const r = await this.undo(path, force);
      if (r.userEdited && !r.undone) { skipped.push(path); }
    }
    return skipped;
  }

  /**
   * Drop an entry when `decide` says so, judged inside the file's queue against the entry as it
   * is then: a write that landed meanwhile (new version or agent text) keeps it. `decide` may
   * also return a commit to remember on the entry (`headAtCapture`), saved without redrawing.
   */
  settle(path: string, decide: (entry: PendingChange) => Promise<'drop' | { headAtCapture: string } | undefined>): Promise<boolean> {
    return this.serial(path, async () => {
      const entry = this.entries.get(path);
      if (!entry) { return false; }
      const seen = { version: entry.version, agentText: entry.agentText, baseline: entry.baseline };
      const verdict = await decide(entry);
      const same = this.entries.get(path) === entry && entry.version === seen.version && entry.agentText === seen.agentText && entry.baseline === seen.baseline;
      if (!same || !verdict) { return false; }
      if (verdict === 'drop') {
        this.entries.delete(path);
        await this.persist();
        return true;
      }
      if (entry.headAtCapture !== verdict.headAtCapture) {
        entry.headAtCapture = verdict.headAtCapture;
        await this.persist(false);
      }
      return false;
    });
  }

  /**
   * Drop entries whose content equals baseline (e.g. permission was denied),
   * or only those whose path passes `filter`.
   */
  async prune(filter: (path: string) => boolean = () => true): Promise<void> {
    for (const path of [...this.entries.keys()].filter(filter)) {
      await this.serial(path, async () => {
        const entry = this.entries.get(path);
        if (!entry) { return; }
        const current = await this.readDisk(path);
        if (current === entry.baseline) {
          this.entries.delete(path);
          await this.persist();
        }
      });
    }
  }

  private readDisk(path: string): Promise<string | null> {
    return this.io.readDisk ? this.io.readDisk(path) : this.io.read(path);
  }

  private serial<T>(path: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.chains.get(path) ?? Promise.resolve();
    const next = prev.then(fn, fn);
    const tail = next.catch(() => undefined);
    this.chains.set(path, tail);
    void tail.then(() => { if (this.chains.get(path) === tail) { this.chains.delete(path); } });
    return next;
  }

  /** Save, and tell listeners (`notify`: false for bookkeeping nobody draws). */
  private async persist(notify = true): Promise<void> {
    if (notify) { for (const l of this.listeners) { try { l(); } catch { /* ignore */ } } }
    const delay = this.options.saveDelayMs ?? 0;
    if (!delay) { await this.writeIndex(); return; }
    if (!this.saveTimer) {
      this.saveTimer = setTimeout(() => {
        this.saveTimer = undefined;
        this.writeIndex().catch(e => this.log(`ChangeTracker: saving pending changes failed: ${e}`));
      }, delay);
    }
  }
}
