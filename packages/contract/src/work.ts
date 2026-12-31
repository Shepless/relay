// Every backlog lists and reads items. Writes require both permission and an implementation.
import { workKey } from './rpc/common';
import { object, oneOf, optional, string, type Infer } from './schema';

export const workFault = object({
  code: oneOf(['offline', 'signed_out', 'not_found', 'conflict', 'rate_limited', 'unsupported']),
  message: string(),
});
export type Fault = Infer<typeof workFault>;

/** The namespace is the board or repository, or '' for a single unnamed backlog. */
export type Key = Infer<typeof workKey>;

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

/** Both create and edit require this permission and the corresponding adapter method. */
export interface WorkCapabilities {
  readonly edit: boolean;
}

export type WorkResult<T> = { readonly ok: true; readonly value: T } | { readonly ok: false; readonly fault: Fault };

export interface WorkPage {
  readonly rows: readonly Row[];
  /** Pass back as `cursor` for the next page; null when this was the last. */
  readonly next: string | null;
}

/** A read must return the canonical key of the item, even when looking it up by ID. */
export interface WorkSourceAdapter {
  readonly capabilities: WorkCapabilities;
  /** A fixed repository or board lets the service reject foreign keys before contacting the source. */
  readonly namespace?: string;
  list(input: { readonly cursor: string | null; readonly limit: number }): Promise<WorkResult<WorkPage>>;
  read(key: Key): Promise<WorkResult<Detail>>;
  edit?(key: Key, brief: Brief): Promise<WorkResult<Detail>>;
  create?(draft: { readonly title: string; readonly body: string }): Promise<WorkResult<Detail>>;
}

/** The three ways to start work from an item, and the request id that makes a repeated press start it once. */
export const startSchema = object({
  key: workKey,
  how: oneOf(['quick', 'pairing', 'plan']),
  requestId: string(1),
  note: optional(string()),
});
