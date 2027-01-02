// A chat's `items` rows turned into the contract's `ChatItem`s. A payload is read inline, or from `blobs/` when it was
// too large to keep inline, except a tool call's past 4 KB: it shows its inline summary, and its long output stays in
// `blobs/` until it is opened (`chat.itemBlob`).
// What each kind shows is picked from its payload field by field, so a payload with more (or less) never breaks a read.
import { CARD_BINDING_KINDS, isId, RELEASE_OUTCOMES, type CardBinding, type Id, type QuestionDetailBlock, type ReleaseOutcome, type RpcOutput, type SessionId } from '@relay-v3/contract';
import { toolCallOutput, type BlobStore, type SqlConnection } from '@relay-v3/storage';
import { randomUUID } from 'node:crypto';

type Transcript = RpcOutput<'chat.transcript'>;
type ChatItem = NonNullable<Transcript['items']>[number];
type Payload = Readonly<Record<string, unknown>>;

/** Reads a payload kept in `blobs/` by its hash. */
export type ReadBlob = (hash: string) => string;

const PENDING_COMPACTION = `i.kind = 'model_switch' AND json_valid(i.payload_json)
  AND json_extract(i.payload_json, '$.reason') = 'compacted' AND json_extract(i.payload_json, '$.status') = 'pending'`;

/**
 * A successful ACP prompt records its telemetry before the chat runner finalizes the compaction handoff.
 * Keep the pending divider streaming during that interval so a subscriber resumes before its ordinal.
 * A later started turn or an idle session (including recovery after restart) settles any abandoned divider.
 */
const ITEM_STREAMING = `CASE WHEN t.state = 'running' THEN 1
  WHEN t.state = 'done' AND t.source = 'compact' AND ${PENDING_COMPACTION}
    AND (SELECT state FROM sessions WHERE id = i.session_id) = 'running'
    AND NOT EXISTS (SELECT 1 FROM turns AS later WHERE later.session_id = i.session_id AND later.ordinal > t.ordinal AND later.started_at IS NOT NULL)
  THEN 1 ELSE 0 END`;

/** The columns `ItemRow` reads, from `items AS i` joined to its blob `b` and turn `t`. */
export const ITEM_COLUMNS = `i.id AS id, i.ordinal AS ordinal, i.turn_id AS turnId, i.updated_at AS at,
  i.kind AS kind, i.payload_json AS payload, b.hash AS hash, b.size_bytes AS blobSize, ${ITEM_STREAMING} AS streaming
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

/** A switch's handoff as a field to spread: none unless it names a known strategy, so a row from before handoffs, or a malformed one, still reads. */
function handoffField(value: unknown): { handoff?: Handoff } {
  const h = (typeof value === 'object' && value !== null ? value : {}) as Payload;
  const strategy = STRATEGIES.find((each) => each === h.strategy);
  if (strategy === undefined) return {};
  const summary = textOrNull(h.carriedSummary);
  const hash = named(h.handoffBlobHash);
  return {
    handoff: {
      beforeTokens: lineCount(h.beforeTokens), carriedTokens: lineCount(h.carriedTokens), droppedTurns: lineCount(h.droppedTurns) ?? 0,
      droppedToolCalls: lineCount(h.droppedToolCalls) ?? 0,
      attachedDocs: Array.isArray(h.attachedDocs) ? h.attachedDocs.filter((doc): doc is string => typeof doc === 'string' && doc !== '') : [],
      strategy, ...(summary === null ? {} : { carriedSummary: summary }), ...(hash === null ? {} : { handoffBlobHash: hash }),
    },
  };
}

/** A question's domain target as a field to spread: none unless what is kept is a known kind with an id, so an old or hand-written row never fails the page. */
function bindingField(value: unknown): { binding?: CardBinding } {
  const { kind, id } = (typeof value === 'object' && value !== null ? value : {}) as Payload;
  const known = CARD_BINDING_KINDS.find((each) => each === kind);
  return known !== undefined && typeof id === 'string' && id !== '' ? { binding: { kind: known, id } } : {};
}

function detailField(value: unknown): { detail?: readonly QuestionDetailBlock[] } {
  if (!Array.isArray(value)) return {};
  const detail: QuestionDetailBlock[] = [];
  for (const block of records(value)) {
    if (block.kind === 'note' && typeof block.text === 'string') {
      detail.push({ kind: 'note', text: block.text });
    } else if (block.kind === 'code' && typeof block.text === 'string') {
      const { location } = block;
      detail.push({ kind: 'code', text: block.text, ...(typeof location === 'string' ? { location } : {}) });
    } else if (block.kind === 'list' && Array.isArray(block.items)) {
      const items = records(block.items).flatMap(({ label, tag, lines }) => {
        if (typeof label !== 'string') return [];
        const status = (['added', 'updated', 'removed', 'unchanged'] as const).find((each) => each === tag);
        return [{
          label, ...(status ? { tag: status } : {}),
          ...(Array.isArray(lines) ? { lines: lines.filter((line): line is string => typeof line === 'string') } : {}),
        }];
      });
      detail.push({ kind: 'list', items });
    }
  }
  return detail.length ? { detail } : {};
}

function releaseOutcomeField(value: unknown): { releaseOutcome?: ReleaseOutcome } {
  const known = RELEASE_OUTCOMES.find((each) => each === value);
  return known === undefined ? {} : { releaseOutcome: known };
}

type Base = 'id' | 'ordinal' | 'turnId' | 'at' | 'streaming';
/** An item without the fields every kind shares: its kind and what that kind shows. */
type Fields = ChatItem extends infer I ? (I extends ChatItem ? Omit<I, Base> : never) : never;

const REASONS = ['rate_limit', 'you_chose', 'compacted'] as const;
const ROADMAP_OPS = ['created', 'edited', 'removed'] as const;
const STRATEGIES = ['native_compact', 'fresh_handoff', 'same_provider_switch'] as const;
const named = (value: unknown): string | null => (typeof value === 'string' && value !== '' ? value : null);
const id = <K extends 'milestone' | 'slice'>(kind: K, value: unknown): value is Id<K> => typeof value === 'string' && isId(kind, value);
/** A slice's milestone: null for a standalone quick task, a real id otherwise. */
const sliceParent = (value: unknown): value is Id<'milestone'> | null => value === null || id('milestone', value);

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
    if (!op || !id('slice', s.sliceId) || !sliceParent(s.milestoneId)) return [];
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
const INSERT_HANDOFF_BLOB = 'INSERT INTO item_blobs (item_id, hash, size_bytes) VALUES (?, ?, ?)';

type Handoff = NonNullable<Extract<ChatItem, { kind: 'model_switch' }>['handoff']>;
/** A handoff ready to keep, and the blob holding its full text when that was too long to keep inline. */
export interface PreparedHandoff { readonly handoff: Handoff; readonly blob: { readonly hash: string; readonly sizeBytes: number } | null }
/** Makes a handoff once a switch is known to be written (inside its transaction), so a turn with nothing pending does none of its reads. */
export type HandoffMaker = () => PreparedHandoff;

/** Writes `change` (made by turn `turnId`, if any) into chat `sessionId`'s timeline, inside the caller's transaction, and announces it. Answers the new item's id. */
export function addModelSwitch(conn: Pick<SqlConnection, 'prepare' | 'changed'>, sessionId: string, change: ModelSwitch & { readonly handoff?: Handoff }, at: number,
  turnId: number | null = null, blob: PreparedHandoff['blob'] = null): number {
  const { id } = conn.prepare(INSERT_SWITCH).get(sessionId, `model_switch:${randomUUID()}`, JSON.stringify(change), at, turnId) as { id: number };
  if (blob !== null) conn.prepare(INSERT_HANDOFF_BLOB).run(id, blob.hash, blob.sizeBytes);
  conn.changed('items', Number(id));
  return Number(id);
}

/** Keep the row even on failure so a resuming chat can replace its cached spinner with the non-streaming row. */
export function addCompacting(conn: Pick<SqlConnection, 'prepare' | 'changed'>, sessionId: string, turnId: number,
  { runner, model }: { runner: string; model: string | null }, at: number): void {
  addModelSwitch(conn, sessionId, { fromRunner: runner, fromModel: model, toRunner: runner, toModel: model, reason: 'compacted', status: 'pending' }, at, turnId);
}

const COMPACTING = `i.turn_id = ?1 AND ${PENDING_COMPACTION}`;

/** Resends an abandoned divider after the chat goes idle, replacing the cached spinner on followers. */
export function discardCompacting(conn: Pick<SqlConnection, 'prepare' | 'changed'>, turnId: number): void {
  const row = conn.prepare(`SELECT id FROM items AS i WHERE ${COMPACTING}
    AND EXISTS (SELECT 1 FROM turns WHERE id = ?1 AND state = 'done')`).get(turnId) as { id: number } | undefined;
  if (row) conn.changed('items', row.id);
}

/** Inside the caller's transaction, after the turn has finished and its usage is available. */
export function completeCompacted(conn: Pick<SqlConnection, 'prepare' | 'changed'>, turnId: number, at: number, made: PreparedHandoff): void {
  const row = conn.prepare(`UPDATE items AS i SET payload_json = json_set(payload_json, '$.status', 'switched', '$.handoff', json(?2)),
    revision = revision + 1, updated_at = ?3 WHERE ${COMPACTING} RETURNING id`).get(turnId, JSON.stringify(made.handoff), at) as { id: number } | undefined;
  if (!row) return;
  if (made.blob !== null) conn.prepare(INSERT_HANDOFF_BLOB).run(row.id, made.blob.hash, made.blob.sizeBytes);
  conn.changed('items', row.id);
}

/**
 * The chat's (`chat`) pending moves turn `turn` runs on: only those since the latest turn that completed began (a failed or
 * stopped turn never ran on a move), so the read covers that turn's items, not the whole chat.
 */
const pendingSwitches = (chat: string, turn: string): string => `session_id = ${chat} AND kind = 'model_switch' AND json_extract(payload_json, '$.status') = 'pending'
    AND json_extract(payload_json, '$.reason') <> 'compacted'
    AND ordinal > coalesce((SELECT min(i.ordinal) FROM items AS i WHERE i.turn_id = (SELECT id FROM turns
      WHERE session_id = ${chat} AND id <> ${turn} AND state IN ('done', 'completed') ORDER BY ordinal DESC LIMIT 1)), 0)`;
const SWITCHED = `UPDATE items SET payload_json = json_set(payload_json, '$.status', 'switched'), revision = revision + 1, updated_at = ?1
  WHERE ${pendingSwitches('?2', '?3')} RETURNING id`;
const HAS_PENDING = `SELECT 1 AS yes FROM items WHERE ${pendingSwitches('?1', '?2')} LIMIT 1`;

/** Whether chat `sessionId` has a move turn `turnId` would run on, so a handoff's blob is written (before its transaction) only when there is one to keep it. */
export function hasPendingSwitch(conn: Pick<SqlConnection, 'prepare'>, sessionId: string, turnId: number): boolean {
  return conn.prepare(HAS_PENDING).get(sessionId, turnId) !== undefined;
}

const SET_HANDOFF = "UPDATE items SET payload_json = json_set(payload_json, '$.handoff', json(?1)) WHERE id = ?2";

/**
 * Marks chat `sessionId`'s pending moves switched as turn `turnId` runs, inside the caller's transaction, announcing
 * each, and records on the newest how the conversation was carried on (`handoff`, made only when there is one); true when there was one.
 */
export function markSwitched(conn: Pick<SqlConnection, 'prepare' | 'changed'>, sessionId: string, turnId: number, at: number, handoff?: HandoffMaker): boolean {
  const ids = (conn.prepare(SWITCHED).all(at, sessionId, turnId) as { id: number }[]).map(({ id }) => Number(id));
  // The newest move is the one the turn ran on; an earlier one it superseded is switched without a handoff of its own.
  if (handoff && ids.length > 0) {
    const made = handoff();
    const newest = Math.max(...ids);
    conn.prepare(SET_HANDOFF).run(JSON.stringify(made.handoff), newest);
    if (made.blob !== null) conn.prepare(INSERT_HANDOFF_BLOB).run(newest, made.blob.hash, made.blob.sizeBytes);
  }
  for (const id of ids) conn.changed('items', id);
  return ids.length > 0;
}

/** The sections of the outgoing Lead's recollection, as a handover brief's `conversation` holds them. */
export const HANDOVER_SECTIONS = ['focus', 'decisions', 'deferredRejected', 'preferences', 'openQuestions'] as const;
const SOURCE_MODES = ['fork', 'transcript'] as const;
/** A brief whose payload is longer than this is kept in `blobs/`. */
const HANDOVER_INLINE_BYTES = 2048;

/** `value` when it is a whole handover brief (JSON with the captured `snapshot` and every recollection section), else null. */
function handoverText(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  let brief: unknown;
  try {
    brief = JSON.parse(value);
  } catch {
    return null;
  }
  const isObject = (part: unknown): part is Payload => typeof part === 'object' && part !== null && !Array.isArray(part);
  if (!isObject(brief) || !isObject(brief.snapshot) || !isObject(brief.conversation)) return null;
  const said = brief.conversation;
  return HANDOVER_SECTIONS.every((key) => typeof said[key] === 'string' && said[key] !== '') ? value : null;
}

/** What a handover item says about its brief without the brief itself. */
interface HandoverPreview {
  readonly from: SessionId;
  readonly capturedAt: number;
  readonly sourceMode: (typeof SOURCE_MODES)[number];
}

/** A brief ready for its item: `payload` for `items.payload_json`, and the `item_blobs` reference when it is too long for that. */
interface StagedHandover {
  readonly payload: string;
  readonly blob: { readonly hash: string; readonly sizeBytes: number } | null;
  /** Call once the item's transaction has committed or failed: until then no sweep removes the blob. */
  release(): void;
}

/**
 * Readies the canonical brief `text` for its `lead_handover` item, before the transaction that writes it: inline when
 * small, else staged durably in `blobs/` (as `{ text }`) with only its preview inline. Throws, leaving nothing to
 * release, on a brief that is not whole or a blob that cannot be kept.
 */
export function stageHandover(blobs: Pick<BlobStore, 'stage'>, { from, capturedAt, sourceMode }: HandoverPreview, text: string): StagedHandover {
  if (handoverText(text) === null) throw new Error('The handover brief is not whole');
  const preview = { from, capturedAt, sourceMode };
  const content = JSON.stringify({ text });
  if (Buffer.byteLength(content, 'utf8') <= HANDOVER_INLINE_BYTES) {
    return { payload: JSON.stringify({ ...preview, text }), blob: null, release: () => undefined };
  }
  const { hash, sizeBytes, release } = blobs.stage(content);
  return { payload: JSON.stringify(preview), blob: { hash, sizeBytes }, release };
}

/** A handover item from its inline payload; null when that does not say who handed over, when and how. */
function handover(p: Payload): Fields | null {
  const sourceMode = SOURCE_MODES.find((mode) => mode === p.sourceMode);
  const capturedAt = lineCount(p.capturedAt);
  if (typeof p.from !== 'string' || !isId('session', p.from) || sourceMode === undefined || capturedAt === null) return null;
  const brief = handoverText(p.text);
  return { kind: 'lead_handover', from: p.from, capturedAt, sourceMode, ...(brief === null ? {} : { text: brief }) };
}

const message = (kind: 'assistant_message' | 'reasoning') => (p: Payload): Fields => ({ kind, text: text(p.text) });

/** The mentions a message payload keeps, each only when it names real ids, so a stored payload never breaks the contract. */
function mentionsOf(value: unknown): Mention[] {
  return records(value).flatMap((m): Mention[] => {
    const [code, title] = [named(m.code), text(m.title)];
    if (m.kind === 'milestone' && id('milestone', m.milestoneId)) return [{ kind: 'milestone', milestoneId: m.milestoneId, code, title }];
    if (m.kind === 'slice' && id('slice', m.sliceId) && sliceParent(m.milestoneId)) {
      return [{ kind: 'slice', sliceId: m.sliceId, milestoneId: m.milestoneId, code, title }];
    }
    return [];
  });
}

/** Where an answer card puts the uploaded paths sent with question `<q>`: under `<q>.files`, one per line. */
export const ANSWER_FILES = '.files';
const questionOf = (key: string): string => (key.endsWith(ANSWER_FILES) ? key.slice(0, -ANSWER_FILES.length) : key);

type AnswerPairs = NonNullable<Extract<ChatItem, { kind: 'user_message' }>['answers']>;

/** Group each question and its uploads once, in the order they were sent. */
export function answerPairs(value: unknown): AnswerPairs {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return [];
  const answers = value as Payload;
  const keys = Object.keys(answers).filter((key) => typeof answers[key] === 'string');
  return [...new Set(keys.map(questionOf))].map((question) => {
    const answer = text(answers[question]).trim();
    const files = text(answers[`${question}${ANSWER_FILES}`]).split('\n').map((path) => path.trim()).filter(Boolean);
    return { question, answer, ...(files.length > 0 ? { files } : {}) };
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
const SHOWN_AS: Readonly<Record<string, (p: Payload) => Fields | null>> = {
  user_message: (p) => {
    const answers = answerPairs(p.answers);
    return {
      kind: 'user_message', ...messageFields(p), source: p.source === 'system' ? 'system' : 'owner',
      ...(answers.length > 0 ? { answers } : {}), ...(p.steered === true ? { steered: true } : {}),
    };
  },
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
    ...detailField(p.detail),
    ...bindingField(p.binding),
    ...releaseOutcomeField(p.releaseOutcome),
  }),
  notice: (p) => ({ kind: 'notice', noticeKind: textOrNull(p.noticeKind), text: text(p.text), state: textOrNull(p.state) }),
  model_switch: (p) => ({
    kind: 'model_switch', fromRunner: textOrNull(p.fromRunner), fromModel: textOrNull(p.fromModel), toRunner: text(p.toRunner),
    toModel: textOrNull(p.toModel), reason: REASONS.find((reason) => reason === p.reason) ?? 'you_chose', status: p.status === 'switched' ? 'switched' : 'pending',
    ...handoffField(p.handoff),
  }) as Fields,
  roadmap_changes: roadmapChanges,
  lead_handover: handover,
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

/**
 * What a stored item shows, by its kind; null for a kind not shown, or a handover item whose preview is damaged. Reads
 * `blobs/` for any blob-held payload but a summarised long tool call's, a switch's and a handover's.
 */
function shownFields(row: ItemRow, readBlob: ReadBlob): Fields | null {
  const pick = Object.hasOwn(SHOWN_AS, row.kind) ? SHOWN_AS[row.kind] : undefined;
  if (pick === undefined) return null;
  if (row.hash === null) return pick(payloadOf(row.payload));
  if (row.kind === 'tool_call' && (row.blobSize ?? 0) > LAZY_BYTES) return lazyToolCall(row.payload, row.hash, readBlob);
  // A switch and a handover keep their preview inline: the blob beside them is only the full text, read when opened.
  if (row.kind === 'model_switch') return pick(payloadOf(row.payload));
  if (row.kind === 'lead_handover') {
    const preview = pick(payloadOf(row.payload));
    return preview && { ...preview, ...(row.hash === null ? {} : { textBlobHash: row.hash }) } as Fields;
  }
  return pick(payloadOf(readBlob(row.hash)));
}

/** One stored item as the chat shows it; null when it shows nothing (see `shownFields`). */
export function chatItem(row: ItemRow, readBlob: ReadBlob): ChatItem | null {
  const fields = shownFields(row, readBlob);
  return fields && { id: row.id, ordinal: row.ordinal, turnId: row.turnId, at: row.at, streaming: row.streaming === 1, ...fields } as ChatItem;
}

/**
 * The full text a blob-held item shows when opened: a tool call's output, a switch's carried summary, any other item's
 * text. A handover brief that is not whole throws.
 */
export function blobText(kind: string, raw: string): string {
  const payload = payloadOf(raw);
  if (kind === 'lead_handover') {
    const brief = handoverText(payload.text);
    if (brief === null) throw new Error('The handover brief is damaged');
    return brief;
  }
  if (kind === 'tool_call') return toolOutput(payload).output ?? '';
  return kind === 'model_switch' ? text(payload.carriedSummary) : text(payload.text);
}

/** A transcript chunk from item rows in reading order, with the ordinals of its first and last item when it has any. */
export function chunkOf(rows: readonly ItemRow[], readBlob: ReadBlob, more: boolean): Transcript {
  const items = rows.flatMap((row) => chatItem(row, readBlob) ?? []);
  const first = rows[0];
  const last = rows.at(-1);
  return first && last ? { items, more, oldestOrdinal: first.ordinal, newestOrdinal: last.ordinal } : { items, more };
}

/** `prompt` told the conversation so far first (`summary`, from `handoffSummaryWithMeta`), when a runner thread is opened new (a move, a retry, a runner that lost the conversation). */
export function withHandOver(summary: string, prompt: string): string {
  return summary === '' ? prompt : `${summary}\n\n---\n\n${prompt}`;
}

/**
 * What compacting a chat sends: the runner's own `/compact` (`native`), else, to a fresh session, the conversation so far
 * (`summary`, from `handoffSummaryWithMeta`) (`handoff`); either with the owner's `instructions`.
 */
export function compactPrompt(summary: string, mode: 'native' | 'handoff', instructions?: string): string {
  if (mode === 'native') return instructions ? `/compact ${instructions}` : '/compact';
  const kept = instructions && `Keep in mind: ${instructions}`;
  return [summary, kept, 'Reply in one line that you have the context.'].filter(Boolean).join('\n\n');
}

/** How many of a chat's latest messages a hand-over carries, and at most how many bytes of them. */
const HANDOFF_MESSAGES = 20;
const HANDOFF_BYTES = 8 * 1024;
const HANDOFF_HEADER = 'This conversation carries on from an earlier session. The latest of it:\n\n';
/** Room kept within HANDOFF_BYTES for the line that says what was left out. */
const HANDOFF_NOTE_BYTES = 200;
const HANDED_ON = `FROM items AS i LEFT JOIN item_blobs AS b ON b.item_id = i.id
  LEFT JOIN turns AS t ON t.id = i.turn_id
  WHERE i.session_id = ?1 AND i.hidden = 0 AND i.kind IN ('user_message', 'assistant_message', 'agent_message_chunk') AND i.turn_id IS NOT ?2
    AND (i.turn_id IS NULL OR i.turn_id IS NOT (SELECT supersedes_turn_id FROM turns WHERE id = ?2)) AND t.state IS NOT 'queued'`;
const RECENT_MESSAGES = `SELECT i.ordinal AS ordinal, i.turn_id AS turnId, t.state AS turnState, i.kind AS kind, i.payload_json AS payload, b.hash AS hash ${HANDED_ON}
  ORDER BY i.ordinal DESC LIMIT ${HANDOFF_MESSAGES}`;
/** Every message with something to say; one kept in `blobs/` has no inline payload, and is long. */
const MESSAGE_COUNT = `SELECT count(*) AS n ${HANDED_ON}
  AND (i.payload_json IS NULL OR trim(coalesce(json_extract(i.payload_json, '$.text'), ''), char(9, 10, 13, 32)) <> '')`;

/**
 * A runner starting a chat afresh (another AI tool, or a compaction) is told the conversation so far: its latest visible
 * messages (but turn `exceptTurn`'s, the one it is about to run, and the one that turn replaces), oldest first, the newest kept first, within
 * HANDOFF_BYTES. Says how many of how many it shows when any is left out or cut short. Empty when the chat has none.
 */
export function handoffSummary(conn: Pick<SqlConnection, 'prepare'>, readBlob: ReadBlob, sessionId: string, exceptTurn: number | null): string {
  return summarise(conn, readBlob, sessionId, exceptTurn, false).text;
}

/** `handoffSummary`, and how many distinct finished turns of the current session its messages came from (what a handoff records as carried of the turns it could drop). */
export function handoffSummaryWithMeta(conn: Pick<SqlConnection, 'prepare'>, readBlob: ReadBlob, sessionId: string, exceptTurn: number | null): { text: string; carriedTurns: number } {
  return summarise(conn, readBlob, sessionId, exceptTurn, true);
}

/** `countTurns` false skips finding where the session began, for a caller that only reads the text (`carriedTurns` is then 0). */
/** The hand-over's messages under its header, saying first what was left out; '' with none. Only a chat's own later session can read on with `chat_history`: a side question's would read itself. */
function handedOn(lines: readonly string[], total: number, cut: boolean, ownChat: boolean): string {
  if (lines.length === 0) return '';
  const rest = ownChat ? ' Read the rest with the `chat_history` tool, passing `before` to page back.' : '';
  const note = cut || lines.length < total ? `(showing ${lines.length} of ${total} messages${cut ? ', some cut short' : ''}.${rest})\n\n` : '';
  return `${HANDOFF_HEADER}${note}${lines.join('\n\n')}`;
}

function summarise(conn: Pick<SqlConnection, 'prepare'>, readBlob: ReadBlob, sessionId: string, exceptTurn: number | null, ownChat: boolean): { text: string; carriedTurns: number } {
  const rows = conn.prepare(RECENT_MESSAGES).all(sessionId, exceptTurn) as unknown as { ordinal: number; turnId: number | null; turnState: string | null; kind: string; payload: string | null; hash: string | null }[];
  // Not counting: no ordinal is past +∞, so no turn is counted and the epoch seek is skipped.
  const since = ownChat ? epochStart(conn, sessionId) : Number.POSITIVE_INFINITY;
  const lines: string[] = [];
  const turns = new Set<number>();
  let budget = HANDOFF_BYTES - HANDOFF_NOTE_BYTES - Buffer.byteLength(HANDOFF_HEADER, 'utf8');
  let cut = false;
  for (const row of rows) {
    const stored = row.hash === null ? row.payload : readBlob(row.hash);
    const who = row.kind !== 'user_message' ? 'You' : payloadOf(stored).source === 'system' ? 'Relay' : 'Owner';
    const said = messageOf(stored).text.trim();
    if (said === '') continue;
    const whole = `${who}: ${said}`;
    const line = clip(whole, budget);
    cut ||= line !== whole;
    lines.unshift(line);
    // A failed or stopped turn, or one an earlier session already left, is not one the dropped count was taken from.
    if (row.turnId !== null && row.turnState === 'done' && row.ordinal > since) turns.add(row.turnId);
    budget -= Buffer.byteLength(line, 'utf8') + 2;
    if (budget < 4) break; // room for no more than the mark of a cut
  }
  const total = (conn.prepare(MESSAGE_COUNT).get(sessionId, exceptTurn) as { n: number }).n;
  const said = handedOn(lines, total, cut, ownChat);
  return { text: [said, ownerPlaybookNote(conn, readBlob, sessionId, null)].filter(Boolean).join('\n\n'), carriedTurns: turns.size };
}

/** The tokens the chat held before turn `?2`: its latest earlier finished turn's measured context, else what that turn used. */
const PRIOR_CONTEXT = `SELECT coalesce(context_used, input_tokens + cache_read_tokens + cache_write_tokens + output_tokens) AS tokens FROM turns
  WHERE session_id = ?1 AND state = 'done' AND ordinal < (SELECT ordinal FROM turns WHERE id = ?2) ORDER BY ordinal DESC LIMIT 1`;
/**
 * Where chat `?1`'s current session began: the ordinal of its latest move that started one afresh (a summary told to a fresh
 * session, or a `/compact`), 0 when none has. Reads only the chat's `model_switch:` keys: the range `['model_switch:', 'model_switch;')`
 * (';' follows ':') is a prefix seek of `UNIQUE (session_id, item_key)`, so the cost grows with the moves made, never with the chat's length.
 */
const EPOCH_START = `SELECT ordinal FROM items WHERE session_id = ?1 AND item_key >= 'model_switch:' AND item_key < 'model_switch;' AND kind = 'model_switch'
  AND json_extract(payload_json, '$.handoff.strategy') IN ('fresh_handoff', 'native_compact') ORDER BY ordinal DESC LIMIT 1`;
/** The finished turns before turn `?2` of the current session (`?3`, from EPOCH_START): those with an item past its start, through `items_turn`. */
const PRIOR_TURNS = `SELECT count(*) AS n FROM turns AS t WHERE t.session_id = ?1 AND t.state = 'done' AND t.id < ?2
  AND EXISTS (SELECT 1 FROM items AS i WHERE i.turn_id = t.id AND i.ordinal > ?3)`;
const PRIOR_TOOL_CALLS = "SELECT count(*) AS n FROM items WHERE session_id = ?1 AND ordinal > ?3 AND kind = 'tool_call' AND turn_id < ?2";
const TURN_CONTEXT = 'SELECT context_used AS tokens FROM turns WHERE id = ?';
/** A carried summary is kept inline up to this many bytes; past it, only a preview is, and the whole is in `blobs/`. */
const HANDOFF_INLINE_BYTES = 2048;
const HANDOFF_PREVIEW_BYTES = 512;

/** How turn `turnId` carried chat `sessionId` on: its own `/compact`, a summary told to a fresh session, or the same provider's thread resumed. */
export type HandoffSource =
  | { readonly strategy: 'same_provider_switch'; readonly turnId: number }
  | { readonly strategy: 'native_compact'; readonly turnId: number }
  | { readonly strategy: 'fresh_handoff'; readonly turnId: number; readonly text: string; readonly carriedTurns: number; readonly attachedDocs: readonly string[] };

const epochStart = (conn: Pick<SqlConnection, 'prepare'>, sessionId: string): number =>
  Number((conn.prepare(EPOCH_START).get(sessionId) as { ordinal: number } | undefined)?.ordinal ?? 0);
const countOf = (conn: Pick<SqlConnection, 'prepare'>, sql: string, sessionId: string, turnId: number, since: number): number =>
  Number((conn.prepare(sql).get(sessionId, turnId, since) as { n: number }).n);

/** Where a fresh handoff's summary past HANDOFF_INLINE_BYTES is kept whole: written to `blobs/` (as `{ carriedSummary }`) before the transaction that keeps the switch, so no file is written under the write lock. */
export function handoffBlob(blobs: Pick<BlobStore, 'put'>, source: HandoffSource): PreparedHandoff['blob'] {
  if (source.strategy !== 'fresh_handoff' || Buffer.byteLength(source.text, 'utf8') <= HANDOFF_INLINE_BYTES) return null;
  return blobs.put(JSON.stringify({ carriedSummary: source.text }));
}

/**
 * The structured handoff of `source`: the context before it, what was carried, and what the fresh session left behind (the
 * current session's earlier turns and tool calls its summary dropped; those of a session an earlier move or compaction
 * already left were dropped then). A summary kept whole in `blob` (from `handoffBlob`) is kept inline as a preview. SQLite reads only,
 * so it runs inside the caller's transaction; a blob whose transaction fails stays unreferenced until the orphan sweep.
 */
export function prepareHandoff(conn: Pick<SqlConnection, 'prepare'>, sessionId: string, source: HandoffSource, blob: PreparedHandoff['blob'] = null): PreparedHandoff {
  const { turnId } = source;
  const beforeTokens = (conn.prepare(PRIOR_CONTEXT).get(sessionId, turnId) as { tokens: number | null } | undefined)?.tokens ?? null;
  if (source.strategy === 'same_provider_switch') {
    return { handoff: { beforeTokens, carriedTokens: beforeTokens, droppedTurns: 0, droppedToolCalls: 0, attachedDocs: [], strategy: source.strategy }, blob: null };
  }
  const since = epochStart(conn, sessionId);
  const droppedToolCalls = countOf(conn, PRIOR_TOOL_CALLS, sessionId, turnId, since);
  const priorTurns = countOf(conn, PRIOR_TURNS, sessionId, turnId, since);
  if (source.strategy === 'native_compact') {
    const carriedTokens = (conn.prepare(TURN_CONTEXT).get(turnId) as { tokens: number | null } | undefined)?.tokens ?? null;
    return { handoff: { beforeTokens, carriedTokens, droppedTurns: priorTurns, droppedToolCalls, attachedDocs: [], strategy: source.strategy }, blob: null };
  }
  const { text, carriedTurns, attachedDocs } = source;
  const shown = blob === null ? text : clip(text, HANDOFF_PREVIEW_BYTES);
  return {
    handoff: {
      beforeTokens, carriedTokens: Math.ceil(text.length / 4), droppedTurns: Math.max(0, priorTurns - carriedTurns), droppedToolCalls, attachedDocs: [...attachedDocs], strategy: source.strategy,
      ...(shown === '' ? {} : { carriedSummary: shown }), ...(blob === null ? {} : { handoffBlobHash: blob.hash }),
    },
    blob,
  };
}

/** How many owner-started runs a note names per kind, how many cards it reads to find them, and how long each playbook objective is. */
const OWNER_RUNS_NOTED = 3;
const RUN_CARDS = 20;
const PLAYBOOK_OBJECTIVE_BYTES = 200;
// A run's card is one `notice` keyed `<kind>:<runId>` (`;` is the character after `:`, so the range seeks the index), rewritten as
// the run goes, so `updated_at` says when it last changed. `?2` is the turn about to run: only cards changed since the chat's
// previous started turn began (its prompt was read then, however the turn ended: a failed or interrupted one has been told too).
const cardsSince = (kind: 'playbook' | 'abtest'): string => `SELECT payload_json AS payload, (SELECT hash FROM item_blobs WHERE item_id = items.id) AS hash FROM items
  WHERE session_id = ?1 AND item_key >= '${kind}:' AND item_key < '${kind};'
  AND updated_at > coalesce((SELECT p.started_at FROM turns AS p WHERE p.session_id = ?1 AND p.started_at IS NOT NULL
    AND p.ordinal < (SELECT ordinal FROM turns WHERE id = ?2) ORDER BY p.ordinal DESC LIMIT 1), -1)
  ORDER BY ordinal DESC LIMIT ${RUN_CARDS}`;
const PLAYBOOK_CARDS_SINCE = cardsSince('playbook');
const ABTEST_CARDS_SINCE = cardsSince('abtest');

/** The owner-started runs among the cards `sql` reads, newest first, each as one line `describe` writes. */
function ownerRunLines(conn: Pick<SqlConnection, 'prepare'>, readBlob: ReadBlob, sql: string, sessionId: string, turnId: number | null, describe: (card: Record<string, unknown>) => string): string[] {
  const rows = conn.prepare(sql).all(sessionId, turnId) as unknown as { payload: string | null; hash: string | null }[];
  return rows.flatMap(({ payload, hash }) => {
    const raw = hash === null ? payload : readBlob(hash);
    const card = raw === null ? {} : payloadOf(payloadOf(raw).text as string | null);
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
export function ownerPlaybookNote(conn: Pick<SqlConnection, 'prepare'>, readBlob: ReadBlob, sessionId: string, turnId: number | null): string {
  const playbooks = ownerRunLines(conn, readBlob, PLAYBOOK_CARDS_SINCE, sessionId, turnId, playbookLine);
  const abTests = ownerRunLines(conn, readBlob, ABTEST_CARDS_SINCE, sessionId, turnId, abTestLine);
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
export function clip(line: string, bytes: number): string {
  const whole = Buffer.from(line, 'utf8');
  if (whole.length <= bytes) return line;
  return `${whole.subarray(0, Math.max(0, bytes - 3)).toString('utf8').replace(/\uFFFD+$/u, '')}…`;
}
