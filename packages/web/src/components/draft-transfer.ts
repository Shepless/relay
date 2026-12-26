// The one writer of chat drafts in a tab. Composer typing and returned text share its queue, so saves land in order and
// each names the revision it was made from. Text the server refuses as stale is never written over the newer draft: it
// is kept in this tab's `sessionStorage` until the owner restores or discards it.
import type { SessionId } from '@relay-v3/contract';
import type { RelaySocket } from '../transport/ws';

const DRAFT_SAVE_MS = 400;

/** A chat's draft as the server holds it; no `revision` from a server that does not count saves. */
interface ServerDraft {
  readonly revision: number | undefined;
  readonly text: string;
}

/** Text of this tab that the server does not hold. `theirs` is the newer saved draft once the two are known to differ. */
export interface RecoveryDraft {
  readonly text: string;
  readonly theirs: string | null;
}

/** Composer state a handover would lose, so it waits for the owner to deal with it. */
export type ComposerBlocker = 'uploading' | 'unsent_files' | 'mentions' | 'editing' | 'sending';

type FlushResult =
  | { readonly ok: true; readonly revision: number | undefined }
  | { readonly ok: false; readonly reason: ComposerBlocker | 'not_ready' | 'conflict' | 'save_failed' | 'changed' };

interface ChatState {
  /** What this tab's text builds on. */
  base?: ServerDraft;
  /** The newer draft a save was refused for: nothing more is written until the owner chooses. */
  held?: ServerDraft | undefined;
  /** The box's latest text while the server does not hold it: its save was refused or failed. */
  unsaved?: string | undefined;
  /** The recovery draft as it was before the box's `unsaved` text joined it, and is again once that text is saved. */
  earlier?: RecoveryDraft | null;
  /** Its box is open and filled from the saved draft. */
  observed?: boolean;
  blocker?: ComposerBlocker | null;
  /** Raised to abandon saves still queued, as a send clears the draft itself. */
  generation: number;
}

interface Pending {
  readonly chat: SessionId;
  readonly text: string;
  readonly fail: (failure: unknown) => void;
}

class DraftChannel {
  private readonly chats = new Map<SessionId, ChatState>();
  private readonly records = new Map<SessionId, RecoveryDraft | null>();
  private readonly listeners = new Set<() => void>();
  /** Chats handed over, and the chat that took over. */
  private readonly moved = new Map<SessionId, SessionId>();
  private pending: Pending | null = null;
  private timer: ReturnType<typeof setTimeout> | undefined;
  /** The last queued job, null while none runs: an idle channel writes at once. */
  private tail: Promise<void> | null = null;
  /** Whether text that came back to a chat is still on its way to its box. */
  private returning: (chat: SessionId) => boolean = () => false;

  constructor(
    private readonly socket: RelaySocket,
    private readonly projectId: string,
  ) {}

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => void this.listeners.delete(listener);
  };

  /** A stable object between changes. */
  recovery(chat: SessionId): RecoveryDraft | null {
    let record = this.records.get(chat);
    if (record === undefined) this.records.set(chat, (record = readStored(this.key(chat))));
    return record;
  }

  /** Saves `text` once typing pauses. */
  change(chat: SessionId, text: string, fail: (failure: unknown) => void): void {
    this.cancelPending();
    this.pending = { chat, text, fail };
    this.timer = setTimeout(() => this.flushPending(), DRAFT_SAVE_MS);
  }

  flushPending(): void {
    const draft = this.pending;
    this.cancelPending();
    if (draft !== null) this.save(draft.chat, draft.text).catch(draft.fail);
  }

  /** The chat's box closes: what waits is saved at once, and the box counts as unread until it is observed again. */
  leave(chat: SessionId | null): void {
    this.flushPending();
    if (chat !== null) this.state(chat).observed = false;
  }

  /** Forgets every save of `chat` not yet sent: what is in the box is being sent. An open conflict waits for `sent`. */
  drop(chat: SessionId): void {
    if (this.pending?.chat === chat) this.cancelPending();
    const state = this.state(chat);
    state.generation += 1;
    if (state.held) state.unsaved = undefined;
    else if (state.unsaved !== undefined) {
      state.unsaved = undefined;
      this.keep(chat, state.earlier ?? null);
    }
  }

  /**
   * Chat `from` was handed over to `to`, which the server gave its saved draft: text of this tab that the draft may lack
   * waits for the owner on `to`, as does any save of `from` that fails from here on.
   */
  move(from: SessionId, to: SessionId): void {
    this.moved.set(from, to);
    const typed = this.pending?.chat === from ? this.pending.text : undefined;
    if (typed !== undefined) this.cancelPending();
    const state = this.state(from);
    const record = this.recovery(from);
    if (record !== null) {
      this.carry(to, record.text);
      this.keep(from, null);
    }
    if (typed !== undefined && typed !== state.base?.text) this.carry(to, typed);
    state.held = undefined;
    state.unsaved = undefined;
  }

  private carry(to: SessionId, text: string): void {
    const chat = heirOf(this.moved, to);
    const state = this.state(chat);
    // an open box was already set against its saved draft, so the owner is asked now; a closed one is when it opens
    const saved = state.observed ? (state.base?.text ?? '') : null;
    if (text === '' || text === saved) return;
    const join = (record: RecoveryDraft | null): RecoveryDraft => ({ text: record === null ? text : combined(record.text, text), theirs: record?.theirs ?? saved });
    // the box's own unsaved text leaves the recovery draft once saved; what is carried in stays
    if (state.held || state.unsaved !== undefined) state.earlier = join(state.earlier ?? null);
    this.keep(chat, join(this.recovery(chat)));
  }

  /** `text` was sent, which cleared the saved draft: a conflict over it is over, and what was typed since is saved. */
  async sent(chat: SessionId, text: string): Promise<void> {
    const since = this.state(chat).unsaved;
    this.release(chat, text, '');
    if (since !== undefined) await this.save(chat, since);
  }

  /** The chat's draft as read into its box. Never goes back to an older revision than one already confirmed. */
  observe(chat: SessionId, revision: number | undefined, text: string): void {
    const state = this.state(chat);
    state.observed = true;
    if (revision !== undefined && (state.base?.revision ?? 0) > revision) return;
    const server = { revision, text };
    state.base = server;
    // the box now shows the saved draft, so text it held before is only in the recovery draft
    state.held = undefined;
    state.unsaved = undefined;
    this.compare(chat, text);
    // typed before the saved draft arrived: it must not replace it
    if (this.pending?.chat === chat && text !== '' && !this.pending.text.startsWith(text)) {
      const typed = this.pending.text;
      this.cancelPending();
      if (typed !== '') this.conflict(chat, typed, server);
    }
  }

  /** Sets the recovery draft against the saved draft now in the box, forgetting one that adds nothing to it. */
  private compare(chat: SessionId, theirs: string): void {
    const record = this.recovery(chat);
    if (record !== null) this.keep(chat, record.text === theirs || record.text === '' ? null : { text: record.text, theirs });
  }

  /** `returning` answers whether returned text still waits for a chat's box: a flush of that chat is refused meanwhile. */
  watchReturning(returning: (chat: SessionId) => boolean): void {
    this.returning = returning;
  }

  block(chat: SessionId, blocker: ComposerBlocker | null): void {
    this.state(chat).blocker = blocker;
  }

  /** Resolves once everything typed into or returned to `chat` is saved, or says why it is not. Clears nothing. */
  async flush(chat: SessionId): Promise<FlushResult> {
    const state = this.state(chat);
    if (state.blocker) return { ok: false, reason: state.blocker };
    if (this.pending?.chat === chat) this.flushPending();
    while (this.tail !== null) await this.tail;
    if (state.unsaved !== undefined && !state.held) {
      await this.save(chat, state.unsaved).catch(() => undefined); // still unsaved says so below
    }
    return this.settled(chat);
  }

  private settled(chat: SessionId): FlushResult {
    const state = this.state(chat);
    if (!state.observed) return { ok: false, reason: 'not_ready' };
    // a recovery draft from an earlier visit holds the flush back too: it would be stranded with the old chat
    if (state.held || typeof this.recovery(chat)?.theirs === 'string') return { ok: false, reason: 'conflict' };
    if (state.unsaved !== undefined) return { ok: false, reason: 'save_failed' };
    if (this.pending?.chat === chat || this.returning(chat)) return { ok: false, reason: 'changed' };
    // the box may have gained something while the saves were awaited
    if (state.blocker) return { ok: false, reason: state.blocker };
    return { ok: true, revision: state.base?.revision };
  }

  /**
   * Rewrites a closed chat's saved draft with `merge` of it, in turn with every other save; null leaves it. Text whose
   * save failed is merged in place of the draft it was typed over, or kept aside if that draft has changed since.
   */
  append(chat: SessionId, merge: (draft: string) => string | null): Promise<void> {
    return this.queue(async () => {
      const server = await this.read(chat);
      const state = this.state(chat);
      const record = this.recovery(chat);
      const failed = state.held ? undefined : (state.unsaved ?? (record?.theirs === null ? record.text : undefined));
      const current = failed !== undefined && replaces(failed, server.text, state.base) ? failed : null;
      const text = merge(current ?? server.text);
      if (text === null) return;
      if (current === null) {
        state.unsaved = undefined;
        if (record !== null) this.keep(chat, { text: record.text, theirs: server.text });
      }
      state.base = server;
      state.held = undefined; // its box is closed
      // a failure is not remembered: the caller still holds the returned text and tries again
      await this.write(chat, text, () => true, false);
    });
  }

  /** Writes `text`, holding this tab's recovered draft, over the newer one; the recovery goes once that is saved. */
  async restore(chat: SessionId, text: string): Promise<void> {
    if (this.pending?.chat === chat) this.cancelPending();
    const state = this.state(chat);
    if (state.held) state.base = state.held;
    state.held = undefined;
    await this.save(chat, text);
  }

  /** Forgets the recovered text. Answers the saved draft the box should show instead, if it holds the refused text. */
  discard(chat: SessionId): string | null {
    const state = this.state(chat);
    const theirs = state.held;
    state.earlier = null;
    if (!theirs) {
      // the box still shows text whose save failed: only what was recovered from before it goes
      this.keep(chat, state.unsaved ? { text: state.unsaved, theirs: null } : null);
      return null;
    }
    if (this.pending?.chat === chat) this.cancelPending();
    state.base = theirs;
    state.held = undefined;
    state.unsaved = undefined;
    this.keep(chat, null);
    return theirs.text;
  }

  private save(chat: SessionId, text: string): Promise<void> {
    const state = this.state(chat);
    const { generation } = state;
    const live = () => state.generation === generation;
    return this.queue(async () => {
      if (live()) await this.write(chat, text, live, true);
    });
  }

  private queue(job: () => Promise<void>): Promise<void> {
    const next = this.tail === null ? job() : this.tail.then(job);
    const settled: Promise<void> = next
      .catch(() => undefined) // the caller reports it
      .then(() => {
        if (this.tail === settled) this.tail = null;
      });
    this.tail = settled;
    return next;
  }

  /** `live` turns false once the text was sent as a message: it is then neither written again nor kept aside. */
  private async write(chat: SessionId, text: string, live: () => boolean, rememberFailure: boolean): Promise<void> {
    const state = this.state(chat);
    if (state.held) return this.conflict(chat, text, state.held);
    try {
      if (state.base === undefined) {
        const server = await this.read(chat);
        if (!live()) return;
        if (server.text !== '' && !text.startsWith(server.text)) return this.conflict(chat, text, server);
        state.base = server;
      }
      await this.send(chat, text, state.base);
    } catch (failure) {
      try {
        if (!(await this.rebase(chat, text, live))) throw failure;
      } catch {
        if (!live()) return;
        if (rememberFailure) this.setAside(chat, text, null);
        throw failure;
      }
    }
  }

  /**
   * After a refused save: true once it is settled against a newer revision, by writing again where nothing can be lost
   * or by keeping `text` aside; false when the revision did not move, so the save simply failed.
   */
  private async rebase(chat: SessionId, text: string, live: () => boolean): Promise<boolean> {
    const base = this.state(chat).base;
    if (base?.revision === undefined) return false;
    const server = await this.read(chat);
    if (!live()) return true;
    if (server.revision === base.revision) return false;
    if (server.text === text) this.saved(chat, server);
    else if (server.text === '' || server.text === base.text) await this.send(chat, text, server);
    else this.conflict(chat, text, server);
    return true;
  }

  private async send(chat: SessionId, text: string, base: ServerDraft): Promise<void> {
    const expected = base.revision === undefined ? {} : { expectedRevision: base.revision };
    const answer = await this.socket.call('chat.update', { set: 'draft', sessionId: chat, text, ...expected }, this.projectId);
    this.saved(chat, { revision: answer?.draftRevision, text });
  }

  private saved(chat: SessionId, server: ServerDraft): void {
    this.state(chat).base = server;
    this.release(chat, server.text, server.text);
  }

  /** The box's own text is safe in `text`: only what was recovered before it, and is not in `text` too, still waits. */
  private release(chat: SessionId, text: string, theirs: string): void {
    const record = this.earlier(chat);
    const state = this.state(chat);
    state.held = undefined;
    state.unsaved = undefined;
    if (this.recovery(chat) !== null) this.keep(chat, record === null || holds(text, record.text) ? null : { text: record.text, theirs });
  }

  /** The recovery draft without the box's own unsaved text. */
  private earlier(chat: SessionId): RecoveryDraft | null {
    const state = this.state(chat);
    return state.held || state.unsaved !== undefined ? (state.earlier ?? null) : this.recovery(chat);
  }

  private async read(chat: SessionId): Promise<ServerDraft> {
    const item = await this.socket.call('chat.item', { sessionId: chat }, this.projectId);
    return { revision: item.draftRevision, text: item.draftText ?? '' };
  }

  /** An emptied box is refused like any other edit, so the owner sees the newer draft it would have cleared. */
  private conflict(chat: SessionId, text: string, server: ServerDraft): void {
    this.setAside(chat, text, server.text);
    this.state(chat).held = server;
  }

  /** Keeps the box's `text` across a reload, joined to what was already waiting for the owner; `theirs` null if its save only failed. */
  private setAside(chat: SessionId, text: string, theirs: string | null): void {
    if (this.moved.has(chat)) return this.carry(chat, text);
    const state = this.state(chat);
    const earlier = this.earlier(chat);
    state.earlier = earlier;
    state.unsaved = text;
    const record = { text: earlier === null ? text : combined(earlier.text, text), theirs: theirs ?? earlier?.theirs ?? null };
    this.keep(chat, record.text === '' && record.theirs === null ? null : record);
  }

  private keep(chat: SessionId, record: RecoveryDraft | null): void {
    this.records.set(chat, record);
    writeStored(this.key(chat), record);
    for (const listener of this.listeners) listener();
  }

  private cancelPending(): void {
    clearTimeout(this.timer);
    this.pending = null;
  }

  private state(chat: SessionId): ChatState {
    let state = this.chats.get(chat);
    if (state === undefined) this.chats.set(chat, (state = { generation: 0 }));
    return state;
  }

  private key(chat: SessionId): string {
    return `relay:draft-recovery:${this.projectId}:${chat}`;
  }
}

/** The chat (or its scope) that holds `from`'s work now, after every handover in `moved`: `from` itself when there was none. */
export function heirOf<T>(moved: ReadonlyMap<T, T>, from: T): T {
  let heir = from;
  for (let next = moved.get(heir); next !== undefined; next = moved.get(heir)) heir = next;
  return heir;
}

/** Whether `text` carries all of `kept`, continued or on lines of its own. */
const holds = (text: string, kept: string): boolean => text.startsWith(kept.trim()) || `\n${text}\n`.includes(`\n${kept.trim()}\n`);

/** Whether text whose save failed may still replace the saved draft: nothing in that draft is new to it. */
const replaces = (failed: string, saved: string, base: ServerDraft | undefined): boolean => saved === base?.text || failed.startsWith(saved);

/** One recovery draft per chat: a second refused text joins the first rather than replacing it. */
const combined = (earlier: string, text: string): string => {
  if (holds(text, earlier)) return text;
  return earlier.startsWith(text) ? earlier : `${earlier}\n${text}`;
};

function readStored(key: string): RecoveryDraft | null {
  try {
    const stored = JSON.parse(sessionStorage.getItem(key) ?? 'null') as Partial<RecoveryDraft> | null;
    if (typeof stored?.text !== 'string') return null;
    return { text: stored.text, theirs: typeof stored.theirs === 'string' ? stored.theirs : null };
  } catch {
    return null; // unreadable storage: nothing to recover
  }
}

function writeStored(key: string, record: RecoveryDraft | null): void {
  try {
    if (record === null) sessionStorage.removeItem(key);
    else sessionStorage.setItem(key, JSON.stringify(record));
  } catch {
    // storage full or blocked: the text waits in memory for this page
  }
}

const channels = new WeakMap<RelaySocket, Map<string, DraftChannel>>();
export function draftChannel(socket: RelaySocket, projectId: string): DraftChannel {
  let projects = channels.get(socket);
  if (projects === undefined) channels.set(socket, (projects = new Map()));
  let channel = projects.get(projectId);
  if (channel === undefined) projects.set(projectId, (channel = new DraftChannel(socket, projectId)));
  return channel;
}
