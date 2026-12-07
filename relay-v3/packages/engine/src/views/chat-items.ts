// A chat's `items` rows turned into the contract's `ChatItem`s, and the flat transcript turn its messages still give
// until the web client reads items (M6/05b). A payload is read inline, or from `blobs/` when it was too large to keep
// inline; what each kind shows is picked from it field by field, so a payload with more (or less) never breaks a read.
import type { RpcOutput } from '@relay-v3/contract';

type Transcript = RpcOutput<'chat.transcript'>;
type ChatItem = NonNullable<Transcript['items']>[number];
type Turn = Transcript['turns'][number];
type Payload = Readonly<Record<string, unknown>>;

/** Reads a payload kept in `blobs/` by its hash. */
export type ReadBlob = (hash: string) => string;

/** The columns `ItemRow` reads, from `items AS i` joined to its blob `b` and turn `t`. */
export const ITEM_COLUMNS = `i.id AS id, i.ordinal AS ordinal, i.turn_id AS turnId, i.created_at AS createdAt, i.updated_at AS at,
  i.kind AS kind, i.payload_json AS payload, b.hash AS hash, coalesce(t.state = 'running', 0) AS streaming
  FROM items AS i LEFT JOIN item_blobs AS b ON b.item_id = i.id LEFT JOIN turns AS t ON t.id = i.turn_id`;

export interface ItemRow {
  readonly id: number;
  readonly ordinal: number;
  readonly turnId: number | null;
  readonly createdAt: number;
  readonly at: number;
  readonly kind: string;
  readonly payload: string | null;
  readonly hash: string | null;
  readonly streaming: number;
}

const text = (value: unknown): string => (typeof value === 'string' ? value : '');
const textOrNull = (value: unknown): string | null => (typeof value === 'string' ? value : null);
const lineCount = (value: unknown): number | null => (Number.isInteger(value) && (value as number) >= 0 ? (value as number) : null);
const records = (value: unknown): Payload[] =>
  Array.isArray(value) ? value.filter((entry): entry is Payload => typeof entry === 'object' && entry !== null) : [];

type Base = 'id' | 'ordinal' | 'turnId' | 'at' | 'streaming';
/** An item without the fields every kind shares: its kind and what that kind shows. */
type Fields = ChatItem extends infer I ? (I extends ChatItem ? Omit<I, Base> : never) : never;

const message = (kind: 'assistant_message' | 'reasoning') => (p: Payload): Fields => ({ kind, text: text(p.text) });

/** What a message payload says: its text and the files attached to it. */
const messageFields = (p: Payload): { text: string; attachments: string[] } => ({
  text: text(p.text),
  attachments: Array.isArray(p.attachments) ? p.attachments.filter((path): path is string => typeof path === 'string' && path !== '') : [],
});

/** The text and attachments of a `user_message` payload as stored (inline JSON, or null for none). */
export function messageOf(raw: string | null): { text: string; attachments: string[] } {
  const parsed: unknown = raw === null ? {} : JSON.parse(raw);
  return messageFields(typeof parsed === 'object' && parsed !== null ? parsed as Payload : {});
}

/**
 * How each stored kind a chat shows is picked from its payload: v2's own kinds, and the ACP text runs the engine writes
 * (`agent_message_chunk`, `agent_thought_chunk`) shown as the messages and reasoning they are.
 */
const SHOWN_AS: Readonly<Record<string, (p: Payload) => Fields>> = {
  user_message: (p) => ({ kind: 'user_message', ...messageFields(p), source: p.source === 'system' ? 'system' : 'owner' }),
  assistant_message: message('assistant_message'),
  agent_message_chunk: message('assistant_message'),
  reasoning: message('reasoning'),
  agent_thought_chunk: message('reasoning'),
  tool_call: (p) => ({
    kind: 'tool_call', callId: text(p.callId ?? p.toolCallId), title: text(p.title),
    toolKind: textOrNull(p.toolKind ?? p.kind), state: text(p.state ?? p.status) || 'pending',
  }),
  edits: (p) => ({
    kind: 'edits',
    files: records(p.files).flatMap((file) =>
      (typeof file.path === 'string' && file.path !== '' ? [{ path: file.path, added: lineCount(file.added), removed: lineCount(file.removed) }] : [])),
  }),
  question: (p) => ({
    kind: 'question', title: text(p.title), questionKind: text(p.questionKind) || 'choice', state: text(p.state) || 'open',
    options: records(p.options).flatMap((option) => (typeof option.id === 'string' ? [{ id: option.id, label: text(option.label) }] : [])),
    answer: textOrNull(p.answer),
  }),
  notice: (p) => ({ kind: 'notice', noticeKind: textOrNull(p.noticeKind), text: text(p.text), state: textOrNull(p.state) }),
};

/** The `items.kind` values a chat shows, as an SQL list. */
export const SHOWN_KINDS = `(${Object.keys(SHOWN_AS).map((kind) => `'${kind}'`).join(', ')})`;

/** One stored item as the chat shows it, with the flat turn it gives when it is a message; null for a kind not shown. */
export function chatItem(row: ItemRow, readBlob: ReadBlob): { item: ChatItem; turn: Turn | null } | null {
  const pick = Object.hasOwn(SHOWN_AS, row.kind) ? SHOWN_AS[row.kind] : undefined;
  if (pick === undefined) return null;
  const raw = row.hash === null ? row.payload : readBlob(row.hash);
  const parsed: unknown = raw === null ? {} : JSON.parse(raw);
  const payload = typeof parsed === 'object' && parsed !== null ? parsed as Payload : {};
  const item = { id: row.id, ordinal: row.ordinal, turnId: row.turnId, at: row.at, streaming: row.streaming === 1, ...pick(payload) } as ChatItem;
  return { item, turn: turnOf(item, row.createdAt) };
}

/** The flat turn a message item gives: who wrote it, its text, numbered by its ordinal. */
function turnOf(item: ChatItem, at: number): Turn | null {
  if (item.kind === 'assistant_message') return { id: item.ordinal, author: 'agent', text: item.text, at };
  if (item.kind === 'user_message') return { id: item.ordinal, author: item.source === 'system' ? 'system' : 'owner', text: item.text, at };
  return null;
}

/** A transcript chunk from item rows in reading order. */
export function chunkOf(rows: readonly ItemRow[], readBlob: ReadBlob, more: boolean): Transcript {
  const items: ChatItem[] = [];
  const turns: Turn[] = [];
  for (const row of rows) {
    const shown = chatItem(row, readBlob);
    if (!shown) continue;
    items.push(shown.item);
    if (shown.turn) turns.push(shown.turn);
  }
  return { items, turns, more };
}
