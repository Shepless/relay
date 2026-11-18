import * as fs from 'node:fs/promises';
import * as path from 'node:path';

import { logError } from '../utils/Logger';

export interface StoredTurn {
  prompt: string;
  /** Agent reply as markdown. */
  response: string;
  /** Titles of the tool calls made during the turn. */
  tools: string[];
  at: number;
  /** The Team summary card of a turn with hand-offs, and its one-click next steps. */
  summary?: string;
  followups?: Array<{ label: string; prompt: string }>;
}

export interface StoredChat {
  /** Path of the chat session resource (`relay:/<id>`), without the leading slash. */
  id: string;
  label: string;
  agentName?: string;
  /** agent session of the agent, used to restore its context with session/load. */
  agentSessionId?: string;
  /** An agent session found outside agent protocol chats (session/list or earlier use); history is loaded when opened. */
  imported?: boolean;
  /** The prompt of a turn still running (the chat is listed, and can be reopened, before it ends). */
  pendingPrompt?: string;
  /** Its last turn ran on one of its agent's fallbacks (the picker shows that model; it is not the user's pick). */
  onFallback?: boolean;
  /**
   * The session on the agent's own runner the chat left for another runner (a fallback or
   * a model only another runner offers), and how many turns it had then: coming back
   * reopens it and tells it only what it missed.
   */
  home?: { agentName: string; sessionId: string; turns: number };
  /** Turns replayed from the agent's saved session when it was opened (not added in Relay). */
  replayedTurns?: number;
  /**
   * A session started outside Relay (a runner's CLI), listed by its runner. It stops being
   * external once continued in Relay. Its agent is the runner itself (Antigravity, ...).
   */
  external?: boolean;
  /** Folder the session belongs to; it is reopened there, not in the current workspace. */
  sessionCwd?: string;
  /** Renamed by the user: the agent's own session titles no longer replace the label. */
  renamed?: boolean;
  /** Archived: out of the lists until restored. */
  archived?: boolean;
  /**
   * The slice spec the chat works on (repo-relative path), when it was started from a
   * roadmap slice: its turns carry it in the run journal, and a run receipt is written
   * after each turn that changed files or ran stages.
   */
  spec?: string;
  /** Picker selections (agent, model, effort, ...) by option group id. */
  selections: Record<string, string>;
  createdAt: number;
  updatedAt: number;
  turns: StoredTurn[];
}

/**
 * Persists agent protocol chat sessions (one JSON file per chat) so they show up in the
 * session list and keep their history across restarts.
 */
export class RelayChatStore {
  private chats = new Map<string, StoredChat>();
  private loaded?: Promise<void>;
  /** Deleted chats: a turn still running in one must not bring it back when it saves. */
  private readonly deleted = new Set<string>();
  /** Per chat, its last save: saves of one chat run one after another. */
  private readonly saving = new Map<string, Promise<void>>();

  constructor(private readonly dir: string) {}

  /** Load all chats once; later calls reuse the in-memory copy. */
  load(): Promise<void> {
    this.loaded ??= (async () => {
      let names: string[] = [];
      try {
        names = (await fs.readdir(this.dir)).filter(n => n.endsWith('.json'));
      } catch {
        return; // nothing stored yet
      }
      await Promise.all(names.map(async name => {
        try {
          const chat = JSON.parse(await fs.readFile(path.join(this.dir, name), 'utf8')) as StoredChat;
          if (chat?.id) { this.chats.set(chat.id, chat); }
        } catch (e) {
          logError(`Relay chat store: unreadable ${name}`, e);
        }
      }));
    })();
    return this.loaded;
  }

  list(): StoredChat[] {
    return [...this.chats.values()].sort((a, b) => b.updatedAt - a.updatedAt);
  }

  get(id: string): StoredChat | undefined {
    return this.chats.get(id);
  }

  /** The chat whose agent session this is, if any (no sorting: used on hot paths). */
  findBySession(agentSessionId: string): StoredChat | undefined {
    for (const c of this.chats.values()) { if (c.agentSessionId === agentSessionId) { return c; } }
    return undefined;
  }

  /** Get the chat, creating an empty one when it does not exist yet. */
  ensure(id: string, label: string): StoredChat {
    let chat = this.chats.get(id);
    if (!chat) {
      this.deleted.delete(id);
      const now = Date.now();
      chat = { id, label, selections: {}, createdAt: now, updatedAt: now, turns: [] };
      this.chats.set(id, chat);
    }
    return chat;
  }

  /**
   * Save a chat: one save of a chat at a time, written to a temporary file and renamed into
   * place (a save is never half-written), and never for a chat that was deleted meanwhile.
   */
  save(chat: StoredChat): Promise<void> {
    if (this.deleted.has(chat.id)) { return Promise.resolve(); }
    chat.updatedAt = Date.now();
    this.chats.set(chat.id, chat);
    const prev = this.saving.get(chat.id) ?? Promise.resolve();
    const next = prev.catch(() => undefined).then(async () => {
      if (this.deleted.has(chat.id)) { return; }
      await fs.mkdir(this.dir, { recursive: true });
      const file = this.file(chat.id);
      const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
      await fs.writeFile(tmp, JSON.stringify(chat));
      await fs.rename(tmp, file);
    });
    this.saving.set(chat.id, next);
    void next.finally(() => { if (this.saving.get(chat.id) === next) { this.saving.delete(chat.id); } }).catch(() => undefined);
    return next;
  }

  async delete(id: string): Promise<void> {
    this.deleted.add(id);
    this.chats.delete(id);
    await (this.saving.get(id) ?? Promise.resolve()).catch(() => undefined);
    await fs.rm(this.file(id), { force: true });
  }

  private file(id: string): string {
    return path.join(this.dir, `${id.replace(/[^\w-]/g, '_')}.json`);
  }
}
