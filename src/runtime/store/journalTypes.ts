import type { Item, Session, Turn } from '../../shared/contracts/journal';
import type { StoreCore } from './StoreCore';
import type { Blobs } from './Blobs';

export interface RecoveryCounts {
  turnsInterrupted: number;
  sessionsInterrupted: number;
  /** Chats that were idle: closed, because their runner went with the host. */
  sessionsClosed: number;
}

/** What the journal's item and session writes (`journalItems.ts`, `journalSessions.ts`) reach of their `JournalStore`. */
export interface JournalStoreHost {
  readonly core: StoreCore;
  blobs: Blobs | undefined;
  lastRecovery: { interrupted: string[]; closed: string[] };
  getSession(id: string): Session | undefined;
  getTurn(id: string): Turn | undefined;
  getItem(sessionId: string, itemId: string): Item | undefined;
  listTurnItems(turnId: string): Item[];
}
