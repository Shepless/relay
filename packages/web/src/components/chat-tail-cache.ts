import { opensExchange } from '../transport/chat-resume';
import type { ChatItem, TurnMeta } from './chat-exchanges';

/**
 * The newest part of a chat as the `chat` stream last left it: at most `TAIL_ITEMS` items (starting where an exchange
 * does), the `turnMeta` of their turns, whether older items lie before them, and the newest item's ordinal.
 */
export interface ChatTail {
  readonly items: readonly ChatItem[];
  readonly turnMeta: readonly TurnMeta[];
  readonly hasMoreBefore: boolean;
  readonly newestOrdinal: number | null;
}

/** How many of a chat's newest items its tail keeps. */
export const TAIL_ITEMS = 200;
/** How many chats' tails are kept in memory, and how many in IndexedDB, the least recently written dropped first. */
const IN_MEMORY = 16;
const PERSISTED = 32;

const DB = 'relay-chat-tail';
const STORE = 'tails';
const BY_SAVED = 'savedAt';

/**
 * The tail of a chat whose newest items are `items` (in reading order) and whose turns are `turns`: the last
 * `TAIL_ITEMS`, moved forward to where the first whole exchange in them starts (kept as they are when none starts there).
 */
export function tailOf(items: readonly ChatItem[], turns: ReadonlyMap<number, TurnMeta>, hasMoreBefore: boolean): ChatTail {
  let from = Math.max(0, items.length - TAIL_ITEMS);
  if (from > 0) {
    const start = items.findIndex((item, index) => index >= from && opensExchange(item));
    if (start !== -1) from = start;
  }
  const kept = from === 0 ? items : items.slice(from);
  const turnIds = new Set(kept.flatMap((item) => (item.turnId === null ? [] : [item.turnId])));
  return {
    items: kept,
    turnMeta: [...turnIds].flatMap((id) => turns.get(id) ?? []),
    hasMoreBefore: hasMoreBefore || from > 0,
    newestOrdinal: kept.at(-1)?.ordinal ?? null,
  };
}

/** The key a chat's tail is kept under. */
export const chatKey = (projectId: string, sessionId: string | null): string => `${projectId}/${sessionId}`;

/**
 * Each chat's tail by `chatKey`: read at once from memory, else from IndexedDB, so a chat opened again
 * (even after a reload) paints before its stream answers. Without IndexedDB (or when it fails) it is kept in memory
 * only: the cache is a head start, never the record, so a failed read is a miss and a failed write is dropped.
 */
export class ChatTailCache {
  private readonly memory = new Map<string, ChatTail>();
  /** Chats deleted on this page: their ids never come back, so any later write or a read still in flight is dropped. */
  private readonly evicted = new Set<string>();
  private db: Promise<IDBDatabase | null> | null = null;

  constructor(private readonly idb: IDBFactory | null = globalThis.indexedDB ?? null) {}

  /** Whether tails outlive this page (IndexedDB is there), so one not in memory is worth reading. */
  get persists(): boolean {
    return this.idb !== null;
  }

  /** The tail kept in memory for `chat`, if any: no wait. */
  peek(chat: string): ChatTail | undefined {
    return this.memory.get(chat);
  }

  /** The tail kept for `chat`: from memory, else from IndexedDB (kept in memory from then on). */
  async read(chat: string): Promise<ChatTail | undefined> {
    const kept = this.memory.get(chat);
    if (kept !== undefined) return kept;
    const db = await this.open();
    if (db === null) return undefined;
    const saved = await readSaved(db, chat);
    if (this.evicted.has(chat)) return undefined;
    // a write made while this read waited is newer than what it found
    if (saved === undefined || this.memory.has(chat)) return this.memory.get(chat) ?? saved?.tail;
    this.keep(chat, saved.tail);
    return saved.tail;
  }

  /**
   * Keeps `tail` for `chat` in memory now; `persist` also writes it to IndexedDB (a chat that has settled, or is being
   * left), so a reply streaming in is not written once a frame.
   */
  write(chat: string, tail: ChatTail, persist: boolean): void {
    // the deleted chat's view, still mounted as it is left, writes its last tail on the way out
    if (this.evicted.has(chat)) return;
    this.keep(chat, tail);
    if (persist) void this.persist(chat, tail);
  }

  /** Forgets a deleted chat's tail, in memory now and in IndexedDB as soon as it opens, so it never paints again. */
  evict(projectId: string, sessionId: string): void {
    const chat = chatKey(projectId, sessionId);
    this.evicted.add(chat);
    this.memory.delete(chat);
    void this.forget(chat);
  }

  private keep(chat: string, tail: ChatTail): void {
    this.memory.delete(chat);
    this.memory.set(chat, tail);
    if (this.memory.size > IN_MEMORY) this.memory.delete(this.memory.keys().next().value as string);
  }

  private async persist(chat: string, tail: ChatTail): Promise<void> {
    const db = await this.open();
    if (db === null || this.evicted.has(chat)) return;
    try {
      const store = db.transaction(STORE, 'readwrite').objectStore(STORE);
      store.put({ tail, savedAt: Date.now() }, chat);
      const over = (await request(store.count())) - PERSISTED;
      if (over > 0) await dropOldest(store, over);
    } catch {
      // the tail stays in memory; the next settled write tries again
    }
  }

  private async forget(chat: string): Promise<void> {
    const db = await this.open();
    if (db === null) return;
    try {
      await request(db.transaction(STORE, 'readwrite').objectStore(STORE).delete(chat));
    } catch {
      // left behind, it is the oldest to drop once newer tails are written; reading it back cannot happen (the chat is gone)
    }
  }

  /** The database, opened once; null without IndexedDB or when it cannot be opened. */
  private open(): Promise<IDBDatabase | null> {
    const idb = this.idb;
    if (idb === null) return Promise.resolve(null);
    this.db ??= new Promise<IDBDatabase | null>((resolve) => {
      let opening: IDBOpenDBRequest;
      try {
        opening = idb.open(DB, 1);
      } catch {
        // storage refused outright (a private window, a sandboxed frame): kept in memory only
        return resolve(null);
      }
      opening.onupgradeneeded = () => opening.result.createObjectStore(STORE).createIndex(BY_SAVED, BY_SAVED);
      opening.onsuccess = () => resolve(opening.result);
      opening.onerror = () => resolve(null);
      opening.onblocked = () => resolve(null);
    });
    return this.db;
  }
}

/** What IndexedDB holds for `chat`; undefined when it holds nothing or cannot be read (a miss, never a failure). */
async function readSaved(db: IDBDatabase, chat: string): Promise<{ readonly tail: ChatTail } | undefined> {
  try {
    return await request<{ readonly tail: ChatTail } | undefined>(db.transaction(STORE).objectStore(STORE).get(chat));
  } catch {
    return undefined;
  }
}

/** Deletes the `count` tails written longest ago, walking the `savedAt` index from its oldest. */
function dropOldest(store: IDBObjectStore, count: number): Promise<void> {
  return new Promise((resolve, reject) => {
    let left = count;
    const walk = store.index(BY_SAVED).openCursor();
    walk.onerror = () => reject(walk.error);
    walk.onsuccess = () => {
      const cursor = walk.result;
      if (cursor === null || left === 0) return resolve();
      cursor.delete();
      left -= 1;
      cursor.continue();
    };
  });
}

function request<T>(asked: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    asked.onsuccess = () => resolve(asked.result);
    asked.onerror = () => reject(asked.error);
  });
}
