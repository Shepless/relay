// A chat's `items` rows turned into the contract's `ChatItem`s. A payload is read inline, or from `blobs/` when it was
// too large to keep inline, except a tool call's past 4 KB: it shows its inline summary, and its long output stays in
// `blobs/` until it is opened (`chat.itemBlob`).
// What each kind shows is picked from its payload field by field, so a payload with more (or less) never breaks a read.
import { CARD_BINDING_KINDS, isId, type CardBinding, type Id, type RpcOutput } from '@relay-v3/contract';
import { toolCallOutput, type SqlConnection } from '@relay-v3/storage';
import { randomUUID } from 'node:crypto';

type Transcript = RpcOutput<'chat.transcript'>;
type ChatItem = NonNullable<Transcript['items']>[number];
type Payload = Readonly<Record<string, unknown>>;

/** Reads a payload kept in `blobs/` by its hash. */
export type ReadBlob = (hash: string) => string;

/** The columns `ItemRow` reads, from `items AS i` joined to its blob `b` and turn `t`. */
export const ITEM_COLUMNS = `i.id AS id, i.ordinal AS ordinal, i.turn_id AS turnId, i.updated_at AS at,
  i.kind AS kind, i.payload_json AS payload, b.hash AS hash, b.size_bytes AS blobSize, coalesce(t.state = 'running', 0) AS streaming
  FROM items AS i LEFT JOIN item_blobs AS b ON b.item_id = i.id LEFT JOIN turns AS t ON t.id = i.turn_id`;

export interface ItemRow {
  readonly id: number;
  readonly ordinal: number;
  readonly turnId: number | null;
  readonly at: number;
  readonly kind: string;
  readonly payload: string | null;
  readonly hash: string | null;
  readonly blobSize: number | null;
  readonly streaming: number;
}

const text = (value: unknown): string => (typeof value === 'string' ? value : '');
const textOrNull = (value: unknown): string | null => (typeof value === 'string' ? value : null);
const lineCount = (value: unknown): number | null => (Number.isInteger(value) && (value as number) >= 0 ? (value as number) : null);
const records = (value: unknown): Payload[] =>
  Array.isArray(value) ? value.filter((entry): entry is Payload => typeof entry === 'object' && entry !== null) : [];

/** A question's domain target as a field to spread: none unless what is kept is a known kind with an id, so an old or hand-written row never fails the page. */
function bindingField(value: unknown): { binding?: CardBinding } {
  const { kind, id } = (typeof value === 'object' && value !== null ? value : {}) as Payload;
  const known = CARD_BINDING_KINDS.find((each) => each === kind);
  return known !== undefined && typeof id === 'string' && id !== '' ? { binding: { kind: known, id } } : {};
}

type Base = 'id' | 'ordinal' | 'turnId' | 'at' | 'streaming';
/** An item without the fields every kind shares: its kind and what that kind shows. */
type Fields = ChatItem extends infer I ? (I extends ChatItem ? Omit<I, Base> : never) : never;

const REASONS = ['rate_limit', 'you_chose', 'compacted'] as const;
const ROADMAP_OPS = ['created', 'edited', 'removed'] as const;
const named = (value: unknown): string | null => (typeof value === 'string' && value !== '' ? value : null);
const id = <K extends 'milestone' | 'slice'>(kind: K, value: unknown): value is Id<K> => typeof value === 'string' && isId(kind, value);

/** A milestone or slice the owner `@`-named in a message, as `roadmap.search` offered it. */
export type Mention = RpcOutput<'roadmap.search'>['candidates'][number];

/** A turn's roadmap changes, each kept only when it names a real id and op, so a stored payload never breaks the contract. */
function roadmapChanges(p: Payload): Fields {
  const opOf = (change: Payload) => ROADMAP_OPS.find((op) => op === change.op);
  const milestones = records(p.milestones).flatMap((m) => {
    const op = opOf(m);
    return op && id('milestone', m.milestoneId) ? [{ milestoneId: m.milestoneId, op, code: named(m.code), title: text(m.title) }] : [];
  });
  const slices = records(p.slices).flatMap((s) => {
    const op = opOf(s);
    const workflowSlug = named(s.workflowSlug);
    if (!op || !id('slice', s.sliceId) || !id('milestone', s.milestoneId)) return [];
    return [{ sliceId: s.sliceId, milestoneId: s.milestoneId, op, title: text(s.title), ...(workflowSlug === null ? {} : { workflowSlug }) }];
  });
  return { kind: 'roadmap_changes', milestones, slices } as Fields;
}

/** What a `model_switch` item records: the route the chat left and the one it took, why, and whether it has run there yet. */
interface ModelSwitch {
  readonly fromRunner: string | null;
  readonly fromModel: string | null;
  readonly toRunner: string;
  readonly toModel: string | null;
  readonly reason: (typeof REASONS)[number];
  readonly status: 'pending' | 'switched';
}

const INSERT_SWITCH = `INSERT INTO items (session_id, turn_id, item_key, ordinal, kind, payload_json, created_at, updated_at)
  VALUES (?1, ?5, ?2, (SELECT coalesce(max(ordinal), 0) + 1 FROM items WHERE session_id = ?1), 'model_switch', ?3, ?4, ?4) RETURNING id`;

/** Writes `change` (made by turn `turnId`, if any) into chat `sessionId`'s timeline, inside the caller's transaction, and announces it. */
export function addModelSwitch(conn: Pick<SqlConnection, 'prepare' | 'changed'>, sessionId: string, change: ModelSwitch, at: number,
  turnId: number | null = null): void {
  const { id } = conn.prepare(INSERT_SWITCH).get(sessionId, `model_switch:${randomUUID()}`, JSON.stringify(change), at, turnId) as { id: number };
  conn.changed('items', Number(id));
}

const TURN_DONE = "SELECT 1 AS yes FROM turns WHERE id = ? AND state = 'done'";

/**
 * Shows compacting turn `turnId` on `route` in the chat's timeline once it has run (`done`; a failed or stopped one shows
 * nothing): announcing the divider also brings the context that turn has just measured.
 */
export function addCompacted(conn: Pick<SqlConnection, 'prepare' | 'transaction' | 'changed'>, sessionId: string, turnId: number,
  { runner, model }: { runner: string; model: string | null }, at: number): void {
  conn.transaction(() => {
    if (!conn.prepare(TURN_DONE).get(turnId)) return;
    const change = { fromRunner: runner, fromModel: model, toRunner: runner, toModel: model, reason: 'compacted', status: 'switched' } as const;
    addModelSwitch(conn, sessionId, change, at, turnId);
  });
}

/**
 * Marks the chat's pending moves switched as turn `?3` runs: only those since the latest turn that completed began (a
 * failed or stopped turn never ran on a move), so the read covers that turn's items, not the whole chat.
 */
const SWITCHED = `UPDATE items SET payload_json = json_set(payload_json, '$.status', 'switched'), revision = revision + 1, updated_at = ?1
  WHERE session_id = ?2 AND kind = 'model_switch' AND json_extract(payload_json, '$.status') = 'pending'
    AND ordinal > coalesce((SELECT min(i.ordinal) FROM items AS i WHERE i.turn_id = (SELECT id FROM turns
      WHERE session_id = ?2 AND id <> ?3 AND state IN ('done', 'completed') ORDER BY ordinal DESC LIMIT 1)), 0)
  RETURNING id`;

/**
 * Marks chat `sessionId`'s pending moves switched as turn `turnId` runs, inside the caller's transaction, announcing
 * each; true when there was one.
 */
export function markSwitched(conn: Pick<SqlConnection, 'prepare' | 'changed'>, sessionId: string, turnId: number, at: number): boolean {
  const ids = conn.prepare(SWITCHED).all(at, sessionId, turnId) as { id: number }[];
  for (const { id } of ids) conn.changed('items', Number(id));
  return ids.length > 0;
}

const message = (kind: 'assistant_message' | 'reasoning') => (p: Payload): Fields => ({ kind, text: text(p.text) });

/** The mentions a message payload keeps, each only when it names real ids, so a stored payload never breaks the contract. */
function mentionsOf(value: unknown): Mention[] {
  return records(value).flatMap((m): Mention[] => {
    const [code, title] = [named(m.code), text(m.title)];
    if (m.kind === 'milestone' && id('milestone', m.milestoneId)) return [{ kind: 'milestone', milestoneId: m.milestoneId, code, title }];
    if (m.kind === 'slice' && id('slice', m.sliceId) && id('milestone', m.milestoneId)) {
      return [{ kind: 'slice', sliceId: m.sliceId, milestoneId: m.milestoneId, code, title }];
    }
    return [];
  });
}

/** What a message payload says: its text, the files attached to it and the roadmap items it mentions (absent when none). */
const messageFields = (p: Payload): { text: string; attachments: string[]; mentions?: Mention[] } => {
  const mentions = mentionsOf(p.mentions);
  return {
    text: text(p.text),
    attachments: Array.isArray(p.attachments) ? p.attachments.filter((path): path is string => typeof path === 'string' && path !== '') : [],
    ...(mentions.length > 0 ? { mentions } : {}),
  };
};

/** A payload as stored (inline JSON, or null for none), as an object: empty when it is none or not one. */
export function payloadOf(raw: string | null): Payload {
  const parsed: unknown = raw === null ? {} : JSON.parse(raw);
  return typeof parsed === 'object' && parsed !== null ? parsed as Payload : {};
}

/** The text, attachments and mentions of a `user_message` payload as stored (inline JSON, or null for none). */
export function messageOf(raw: string | null): ReturnType<typeof messageFields> {
  return messageFields(payloadOf(raw));
}

/**
 * What an ACP tool call returned, escape codes kept verbatim: its `rawOutput` (a string, or an object's `output`), else
 * the text of its `content` blocks; nothing when it returned no text.
 */
function toolOutput(p: Payload): { output?: string } {
  const output = toolCallOutput(p);
  return output === null ? {} : { output };
}

/** A tool call as its payload (or the summary kept inline for one held in `blobs/`) says. */
const toolCall = (p: Payload): Fields => ({
  kind: 'tool_call', callId: text(p.callId ?? p.toolCallId), title: text(p.title),
  toolKind: textOrNull(p.toolKind ?? p.kind), state: text(p.state ?? p.status) || 'pending', ...toolOutput(p),
});

/**
 * How each stored kind a chat shows is picked from its payload: v2's own kinds, and the ACP text runs the engine writes
 * (`agent_message_chunk`, `agent_thought_chunk`) shown as the messages and reasoning they are.
 */
const SHOWN_AS: Readonly<Record<string, (p: Payload) => Fields>> = {
  user_message: (p) => ({
    kind: 'user_message', ...messageFields(p), source: p.source === 'system' ? 'system' : 'owner', ...(p.steered === true ? { steered: true } : {}),
  }),
  assistant_message: message('assistant_message'),
  agent_message_chunk: message('assistant_message'),
  reasoning: message('reasoning'),
  agent_thought_chunk: message('reasoning'),
  tool_call: toolCall,
  edits: (p) => ({
    kind: 'edits',
    files: records(p.files).flatMap((file) =>
      (typeof file.path === 'string' && file.path !== '' ? [{ path: file.path, added: lineCount(file.added), removed: lineCount(file.removed) }] : [])),
  }),
  question: (p) => ({
    kind: 'question', title: text(p.title), questionKind: text(p.questionKind) || 'choice', state: text(p.state) || 'open',
    options: records(p.options).flatMap((option) => (typeof option.id === 'string' ? [{ id: option.id, label: text(option.label) }] : [])),
    answer: textOrNull(p.answer),
    ...bindingField(p.binding),
  }),
  notice: (p) => ({ kind: 'notice', noticeKind: textOrNull(p.noticeKind), text: text(p.text), state: textOrNull(p.state) }),
  model_switch: (p) => ({
    kind: 'model_switch', fromRunner: textOrNull(p.fromRunner), fromModel: textOrNull(p.fromModel), toRunner: text(p.toRunner),
    toModel: textOrNull(p.toModel), reason: REASONS.find((reason) => reason === p.reason) ?? 'you_chose', status: p.status === 'switched' ? 'switched' : 'pending',
  }) as Fields,
  roadmap_changes: roadmapChanges,
};

/** The `items.kind` values a chat shows, as an SQL list. */
export const SHOWN_KINDS = `(${Object.keys(SHOWN_AS).map((kind) => `'${kind}'`).join(', ')})`;

/** Past how many bytes a tool call held in `blobs/` is paged without reading its blob, and how long its output preview is. */
const LAZY_BYTES = 4 * 1024;
const PREVIEW_BYTES = 512;

type ToolCall = Extract<Fields, { kind: 'tool_call' }>;

/**
 * A tool call whose payload in `blobs/` is past LAZY_BYTES (its output is what makes it long), named by `outputBlobHash`
 * for `chat.itemBlob` to read in full when opened. It shows the summary kept inline beside it (its call id, title, kind,
 * state, and a short preview of its output as `rawOutput`) without reading the blob; one
 * written before summaries were kept has none, so its blob is read once more, its output cut to the same preview.
 */
function lazyToolCall(summary: string | null, hash: string, readBlob: ReadBlob): Fields {
  const call = toolCall(payloadOf(summary ?? readBlob(hash))) as ToolCall;
  const preview = call.output === undefined ? {} : { output: clip(call.output, PREVIEW_BYTES) };
  return { ...call, ...preview, outputBlobHash: hash, outputTruncated: true } as Fields;
}

/** One stored item as the chat shows it; null for a kind not shown. Reads `blobs/` for any blob-held payload but a summarised long tool call's. */
export function chatItem(row: ItemRow, readBlob: ReadBlob): ChatItem | null {
  const pick = Object.hasOwn(SHOWN_AS, row.kind) ? SHOWN_AS[row.kind] : undefined;
  if (pick === undefined) return null;
  const lazy = row.hash !== null && row.kind === 'tool_call' && (row.blobSize ?? 0) > LAZY_BYTES;
  const fields = lazy ? lazyToolCall(row.payload, row.hash as string, readBlob) : pick(payloadOf(row.hash === null ? row.payload : readBlob(row.hash)));
  return { id: row.id, ordinal: row.ordinal, turnId: row.turnId, at: row.at, streaming: row.streaming === 1, ...fields } as ChatItem;
}

/** The full text a blob-held item shows when opened: a tool call's output, any other item's text. */
export function blobText(kind: string, raw: string): string {
  const payload = payloadOf(raw);
  return kind === 'tool_call' ? toolOutput(payload).output ?? '' : text(payload.text);
}

/** A transcript chunk from item rows in reading order, with the ordinals of its first and last item when it has any. */
export function chunkOf(rows: readonly ItemRow[], readBlob: ReadBlob, more: boolean): Transcript {
  const items = rows.flatMap((row) => chatItem(row, readBlob) ?? []);
  const first = rows[0];
  const last = rows.at(-1);
  return first && last ? { items, more, oldestOrdinal: first.ordinal, newestOrdinal: last.ordinal } : { items, more };
}

/**
 * `prompt` for turn `turnId`: on a runner thread opened new (`fresh`: a move, a retry, a runner that lost the conversation) the runner is
 * told the conversation so far first, but for the turn being run and the one it replaces (a retry's).
 */
export function withHandOver(conn: Pick<SqlConnection, 'prepare'>, readBlob: ReadBlob, turn: { sessionId: string; turnId: number; fresh: boolean }, prompt: string): string {
  const summary = turn.fresh ? handoffSummary(conn, readBlob, turn.sessionId, turn.turnId) : '';
  return summary === '' ? prompt : `${summary}\n\n---\n\n${prompt}`;
}

/**
 * What compacting chat `sessionId` sends: the runner's own `/compact` (`native`), else, to a fresh session, the
 * conversation so far (`handoff`); either with the owner's `instructions`.
 */
export function compactPrompt(conn: Pick<SqlConnection, 'prepare'>, readBlob: ReadBlob, sessionId: string, mode: 'native' | 'handoff',
  instructions?: string): string {
  if (mode === 'native') return instructions ? `/compact ${instructions}` : '/compact';
  const kept = instructions && `Keep in mind: ${instructions}`;
  return [handoffSummary(conn, readBlob, sessionId, null), kept, 'Reply in one line that you have the context.'].filter(Boolean).join('\n\n');
}

/** How many of a chat's latest messages a hand-over carries, and at most how many bytes of them. */
const HANDOFF_MESSAGES = 20;
const HANDOFF_BYTES = 8 * 1024;
const HANDOFF_HEADER = 'This conversation carries on from an earlier session. The latest of it:\n\n';
const RECENT_MESSAGES = `SELECT i.kind AS kind, i.payload_json AS payload, b.hash AS hash FROM items AS i LEFT JOIN item_blobs AS b ON b.item_id = i.id
  LEFT JOIN turns AS t ON t.id = i.turn_id
  WHERE i.session_id = ?1 AND i.hidden = 0 AND i.kind IN ('user_message', 'assistant_message', 'agent_message_chunk') AND i.turn_id IS NOT ?2
    AND (i.turn_id IS NULL OR i.turn_id IS NOT (SELECT supersedes_turn_id FROM turns WHERE id = ?2)) AND t.state IS NOT 'queued'
  ORDER BY i.ordinal DESC LIMIT ${HANDOFF_MESSAGES}`;

/**
 * A runner starting a chat afresh (another AI tool, or a compaction) is told the conversation so far: its latest visible
 * messages (but turn `exceptTurn`'s, the one it is about to run, and the one that turn replaces), oldest first, the newest kept first, within
 * HANDOFF_BYTES. Empty when the chat has none.
 */
export function handoffSummary(conn: Pick<SqlConnection, 'prepare'>, readBlob: ReadBlob, sessionId: string, exceptTurn: number | null): string {
  const rows = conn.prepare(RECENT_MESSAGES).all(sessionId, exceptTurn) as unknown as { kind: string; payload: string | null; hash: string | null }[];
  const lines: string[] = [];
  let budget = HANDOFF_BYTES - Buffer.byteLength(HANDOFF_HEADER, 'utf8');
  for (const row of rows) {
    const stored = row.hash === null ? row.payload : readBlob(row.hash);
    const who = row.kind !== 'user_message' ? 'You' : payloadOf(stored).source === 'system' ? 'Relay' : 'Owner';
    const said = messageOf(stored).text.trim();
    if (said === '') continue;
    const line = clip(`${who}: ${said}`, budget);
    lines.unshift(line);
    budget -= Buffer.byteLength(line, 'utf8') + 2;
    if (budget < 4) break; // room for no more than the mark of a cut
  }
  const said = lines.length === 0 ? '' : `${HANDOFF_HEADER}${lines.join('\n\n')}`;
  return [said, ownerPlaybookNote(conn, sessionId, null)].filter(Boolean).join('\n\n');
}

/** How many owner-started runs a note names per kind, how many cards it reads to find them, and how long each playbook objective is. */
const OWNER_RUNS_NOTED = 3;
const RUN_CARDS = 20;
const PLAYBOOK_OBJECTIVE_BYTES = 200;
// A run's card is one `notice` keyed `<kind>:<runId>` (`;` is the character after `:`, so the range seeks the index), rewritten as
// the run goes, so `updated_at` says when it last changed. `?2` is the turn about to run: only cards changed since the chat's
// previous started turn began (its prompt was read then, however the turn ended: a failed or interrupted one has been told too).
const cardsSince = (kind: 'playbook' | 'abtest'): string => `SELECT payload_json AS payload FROM items WHERE session_id = ?1 AND item_key >= '${kind}:' AND item_key < '${kind};'
  AND updated_at > coalesce((SELECT p.started_at FROM turns AS p WHERE p.session_id = ?1 AND p.started_at IS NOT NULL
    AND p.ordinal < (SELECT ordinal FROM turns WHERE id = ?2) ORDER BY p.ordinal DESC LIMIT 1), -1)
  ORDER BY ordinal DESC LIMIT ${RUN_CARDS}`;
const PLAYBOOK_CARDS_SINCE = cardsSince('playbook');
const ABTEST_CARDS_SINCE = cardsSince('abtest');

/** The owner-started runs among the cards `sql` reads, newest first, each as one line `describe` writes. */
function ownerRunLines(conn: Pick<SqlConnection, 'prepare'>, sql: string, sessionId: string, turnId: number | null, describe: (card: Record<string, unknown>) => string): string[] {
  const rows = conn.prepare(sql).all(sessionId, turnId) as unknown as { payload: string | null }[];
  return rows.flatMap(({ payload }) => {
    const card = payload === null ? {} : payloadOf(payloadOf(payload).text as string | null);
    return card.initiatedBy === 'owner' ? [describe(card)] : [];
  }).slice(0, OWNER_RUNS_NOTED);
}

const playbookLine = (card: Record<string, unknown>): string => {
  const objective = clip(text(card.objective).replace(/\s+/gu, ' ').trim(), PLAYBOOK_OBJECTIVE_BYTES);
  return `- /${text(card.workflowSlug)} "${text(card.title)}" (runId: ${text(card.runId)}, ${text(card.state)}): ${objective}`;
};

const abTestLine = (card: Record<string, unknown>): string => {
  const challenger = typeof card.challenger === 'object' && card.challenger !== null ? card.challenger as Record<string, unknown> : {};
  return `- /abtest ${text(card.workflowSlug)}.${text(card.stepName)} vs ${text(challenger.runner)}/${text(challenger.model)} (runId: ${text(card.runId)}, ${text(card.state)})`;
};

/**
 * The playbook runs and A/B tests the owner started from the composer in chat `sessionId`, changed since its previous started
 * turn began (all of them when `turnId` is null), so Lead never starts one the owner already has going. Empty when there is none.
 */
export function ownerPlaybookNote(conn: Pick<SqlConnection, 'prepare'>, sessionId: string, turnId: number | null): string {
  const playbooks = ownerRunLines(conn, PLAYBOOK_CARDS_SINCE, sessionId, turnId, playbookLine);
  const abTests = ownerRunLines(conn, ABTEST_CARDS_SINCE, sessionId, turnId, abTestLine);
  return [
    playbooks.length === 0 ? '' : `The owner started these playbook runs from the composer; do not start a duplicate:\n${playbooks.join('\n')}`,
    abTests.length === 0 ? '' : `The owner started these A/B tests from the composer; do not start a duplicate:\n${abTests.join('\n')}`,
  ].filter(Boolean).join('\n\n');
}

const ACTIVE_TOOL_CALLS = 10;
const ACTIVE_TURN_BYTES = 500;
const ACTIVE_TITLE_BYTES = 80;
const RUNNING_TOOL_CALLS = `SELECT payload_json AS payload FROM items WHERE kind = 'tool_call' AND turn_id = (
  SELECT id FROM turns WHERE session_id = ? AND state = 'running' ORDER BY ordinal DESC LIMIT 1) ORDER BY ordinal DESC LIMIT ${ACTIVE_TOOL_CALLS}`;

/**
 * What chat `sessionId`'s running turn is doing: its latest tool calls' titles and states, oldest first, within ACTIVE_TURN_BYTES,
 * never its reasoning. Empty when the chat is idle or the turn has called no tool.
 */
export function activeTurnSummary(conn: Pick<SqlConnection, 'prepare'>, sessionId: string): string {
  const rows = conn.prepare(RUNNING_TOOL_CALLS).all(sessionId) as unknown as { payload: string | null }[];
  const lines = rows.flatMap(({ payload }) => {
    const call = payload === null ? null : toolCall(payloadOf(payload)) as ToolCall;
    return call === null ? [] : [`- ${clip(call.title, ACTIVE_TITLE_BYTES)} (${call.state})`];
  });
  const header = 'Lead is mid-turn right now; its latest tool calls:\n';
  const kept: string[] = [];
  let budget = ACTIVE_TURN_BYTES - Buffer.byteLength(header, 'utf8');
  for (const line of lines) { // newest first, so a cut drops the oldest
    budget -= Buffer.byteLength(line, 'utf8') + 1;
    if (budget < 0) break;
    kept.unshift(line);
  }
  return kept.length === 0 ? '' : `${header}${kept.join('\n')}`;
}

/** `line` cut to at most `bytes` UTF-8 bytes, marked when cut (a character split by the cut is dropped). */
function clip(line: string, bytes: number): string {
  const whole = Buffer.from(line, 'utf8');
  if (whole.length <= bytes) return line;
  return `${whole.subarray(0, Math.max(0, bytes - 3)).toString('utf8').replace(/\uFFFD+$/u, '')}…`;
}
