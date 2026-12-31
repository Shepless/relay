/** How long a handed-off draft waits for its screen to open before it is dropped as stale. */
const DRAFT_HANDOFF_TTL_MS = 15 * 60_000;

interface Waiting<T> {
  readonly value: T;
  readonly savedAt: number;
}

/**
 * Unsent drafts one screen leaves for another, one per key. They survive a reload in this tab, and nothing is
 * saved or sent until the screen that takes the draft does so. `parse` checks what the tab stored.
 */
export function draftHandoff<T>(name: string, parse: (stored: unknown) => T | null) {
  const memory = new Map<string, Waiting<T>>();
  const listeners = new Set<() => void>();
  const storageKey = (key: string): string => `relay:${name}:${key}`;

  function readStored(key: string): Waiting<T> | null {
    try {
      const raw = JSON.parse(sessionStorage.getItem(storageKey(key)) ?? 'null') as Partial<Waiting<unknown>> | null;
      const value = parse(raw?.value);
      return value === null || typeof raw?.savedAt !== 'number' ? null : { value, savedAt: raw.savedAt };
    } catch {
      return null;
    }
  }

  function store(key: string, waiting: Waiting<T> | null): void {
    if (waiting === null) memory.delete(key);
    else memory.set(key, waiting);
    try {
      if (waiting === null) sessionStorage.removeItem(storageKey(key));
      else sessionStorage.setItem(storageKey(key), JSON.stringify(waiting));
    } catch {
      // storage full or blocked: the draft waits in memory for this tab session
    }
  }

  return {
    /** The draft waiting under `key`, dropping an expired one. The same draft is the same object on every read. */
    read(key: string, now = Date.now()): T | null {
      const waiting = memory.get(key) ?? readStored(key);
      if (waiting === null) return null;
      if (now - waiting.savedAt > DRAFT_HANDOFF_TTL_MS) {
        store(key, null);
        return null;
      }
      memory.set(key, waiting);
      return waiting.value;
    },
    /** Saves the draft waiting under `key`, or clears it with null. */
    write(key: string, value: T | null): void {
      store(key, value === null ? null : { value, savedAt: Date.now() });
      listeners.forEach((listener) => listener());
    },
    subscribe(listener: () => void): () => void {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
  };
}
