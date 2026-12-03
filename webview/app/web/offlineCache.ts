/**
 * Tiny zero-dependency IndexedDB snapshot cache for PWA offline/weak-signal resilience.
 * Stores the latest `projects` snapshot and key project views (`plan`, `dashboard`) so reopening
 * the iPhone/Mac PWA renders immediately while the WebSocket reconnects in the background.
 */

const DB_NAME = 'relay-offline-v1';
const STORE_NAME = 'snapshots';

let dbPromise: Promise<IDBDatabase | null> | null = null;

function openDb(): Promise<IDBDatabase | null> {
  if (typeof indexedDB === 'undefined') {
    return Promise.resolve(null);
  }
  if (!dbPromise) {
    dbPromise = new Promise((resolve) => {
      try {
        const req = indexedDB.open(DB_NAME, 1);
        req.onupgradeneeded = () => {
          const db = req.result;
          if (!db.objectStoreNames.contains(STORE_NAME)) {
            db.createObjectStore(STORE_NAME);
          }
        };
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => resolve(null);
      } catch {
        resolve(null);
      }
    });
  }
  return dbPromise;
}

export async function readOfflineSnapshot<T = unknown>(key: string): Promise<T | null> {
  const db = await openDb();
  if (!db) {
    return null;
  }
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(STORE_NAME, 'readonly');
      const req = tx.objectStore(STORE_NAME).get(key);
      req.onsuccess = () => {
        const rec = req.result as { value?: T } | undefined;
        resolve(rec && 'value' in rec ? (rec.value as T) : null);
      };
      req.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}

export function writeOfflineSnapshot(key: string, value: unknown): void {
  void openDb().then((db) => {
    if (!db) {
      return;
    }
    try {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      tx.objectStore(STORE_NAME).put({ value, at: Date.now() }, key);
    } catch {
      // ignore quota / private mode errors
    }
  });
}
