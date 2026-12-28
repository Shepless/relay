// The one contract every backlog speaks: Relay Local today, an external tracker later. A source lists and reads items and,
// only if it declares the `edit` capability, edits them. Browsing never writes anything. Nothing here imports Node or the DOM.
import { object, oneOf, optional, string } from './schema';

/** Only the failures a screen shows differently: no network, signed out, gone, changed by someone else, not offered by this source. */
export interface Fault {
  readonly code: 'offline' | 'signed_out' | 'not_found' | 'conflict' | 'unsupported';
  readonly message: string;
}

/** An item's address in whichever backlog it lives in; `namespace` is the board or repository ('' when the source has one). */
export interface Key {
  readonly source: string;
  readonly namespace: string;
  readonly remoteId: string;
}

/** Longer ids (a random id) are cut to this many characters on a badge; a tracker's own short key is shown whole. */
const TICKET_SHOWN = 8;

/** The short name a ticket badge shows for an item, the same for every source. */
export function ticketLabel(key: Key): string {
  return key.remoteId.length > TICKET_SHOWN + 4 ? key.remoteId.slice(0, TICKET_SHOWN) : key.remoteId;
}

/** How far the work started from an item has come, derived from the attached work and never stored on the item. */
export interface Row {
  readonly key: Key;
  readonly title: string;
  readonly open: boolean;
  readonly progress: 'not_started' | 'in_progress' | 'done';
  readonly updatedAt: string | null;
}

/** `rev` is opaque: the source's own revision, handed back on edit so a stale edit is refused. */
export interface Detail {
  readonly row: Row;
  readonly body: string;
  readonly rev: string;
}

/** An owner's edit of an item, made against the revision they read. */
export interface Brief {
  readonly title: string;
  readonly body: string;
  readonly rev: string;
}

/** What a source can do beyond listing and reading. */
export interface WorkCapabilities {
  readonly edit: boolean;
}

export type WorkResult<T> = { readonly ok: true; readonly value: T } | { readonly ok: false; readonly fault: Fault };

export interface WorkPage {
  readonly rows: readonly Row[];
  /** Pass back as `cursor` for the next page; null when this was the last. */
  readonly next: string | null;
}

/** One backlog. `edit` and `create` exist exactly when `capabilities.edit` is true. */
export interface WorkSourceAdapter {
  readonly capabilities: WorkCapabilities;
  list(input: { readonly cursor: string | null; readonly limit: number }): Promise<WorkResult<WorkPage>>;
  read(key: Key): Promise<WorkResult<Detail>>;
  edit?(key: Key, brief: Brief): Promise<WorkResult<Detail>>;
  create?(draft: { readonly title: string; readonly body: string }): Promise<WorkResult<Detail>>;
}

/** The three ways to start work from an item, and the request id that makes a repeated press start it once. */
export const startSchema = object({
  key: object({ source: string(1), namespace: string(), remoteId: string(1) }),
  how: oneOf(['quick', 'pairing', 'plan']),
  requestId: string(1),
  note: optional(string()),
});
