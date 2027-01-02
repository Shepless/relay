import { isId, type Id } from '../ids';
import { array, branded, boolean, discriminated, literal, nullable, number, object, oneOf, optional, record, string, type Infer } from '../schema';
import { count, done, limit, milestoneId, name, page, procedure, runner, sessionId, sliceId, timestamp } from './common';
import { mentionCandidate } from './roadmap';

/** How a model switch or compaction carried the conversation on: the runner's own `/compact`, a fresh session told a summary, or the same provider's thread resumed. */
const handoffStrategy = oneOf(['native_compact', 'fresh_handoff', 'same_provider_switch']);

const modelSwitchHandoff = object({
  beforeTokens: nullable(count),
  carriedTokens: nullable(count),
  droppedTurns: count,
  droppedToolCalls: count,
  /** The carried-over text: whole up to 2048 bytes, else a 512-byte preview while `handoffBlobHash` names the full text. */
  carriedSummary: optional(string()),
  /** Set when the full carried text is kept in `blobs/`; read lazily through `chat.itemBlob`. */
  handoffBlobHash: optional(name),
  /** Labels for engineering standards and Living Docs included in the fresh session. */
  attachedDocs: array(name),
  strategy: handoffStrategy,
});

const threadModelUsage = object({
  runner,
  model: nullable(string()),
  turns: count,
  inputTokens: count,
  outputTokens: count,
  cacheReadTokens: count,
  cacheWriteTokens: count,
  costUsd: number({ min: 0 }),
  /** Turns of this model that reported no usage, so its totals undercount. */
  partialTurns: count,
});

/** A chat's cumulative usage across every provider and model it has run on, as of its latest finished turn. */
const threadUsage = object({
  asOfTurnId: nullable(count),
  totalTurns: count,
  totalInputTokens: count,
  totalOutputTokens: count,
  totalCacheReadTokens: count,
  totalCacheWriteTokens: count,
  totalCostUsd: number({ min: 0 }),
  hasPartialTelemetry: boolean(),
  byModel: array(threadModelUsage),
});

/** Where a Lead chat's handover to a fresh chat stands; `idle` when none was ever asked for. */
const handoverPhase = oneOf(['idle', 'preparing', 'failed', 'cancelled', 'committed']);
/** Why a handover was refused, stopped or is blocked: a code for the screen to word, never a provider's error text. */
const handoverReason = oneOf([
  'busy', 'queued', 'needs_owner', 'draft_changed', 'unsupported', 'history_unavailable', 'changed',
  'too_large', 'timeout', 'cancelled', 'interrupted', 'generation_failed', 'storage_failed',
]);
/** How the brief's recollection was made: asked of an isolated copy of the live conversation, or read from saved chat history. */
const handoverSource = oneOf(['fork', 'transcript']);
/** The client's id for one handover attempt, so a late retry or cancel cannot touch a newer one. */
const requestId = branded('request id', (value: string): value is Id<'request'> => isId('request', value));
/** How many times a chat's draft has been saved; a save naming a stale one is refused. */
const draftRevision = number({ integer: true, min: 0, max: Number.MAX_SAFE_INTEGER });

/** How long the primary Lead chat has grown, and whether a fresh one is worth suggesting now. */
const handoverHealth = object({
  compactions: count,
  manualCompactions: count,
  autoCompactions: count,
  turns: count,
  createdAt: timestamp,
  /** No suggestion before this time (`not_now`); 0 when none is put off. */
  freshAfter: timestamp,
  eligible: boolean(),
  /** True when the project is at a natural pause. */
  quietProject: boolean(),
  suggest: boolean(),
  /** Why a handover cannot start now; null when it can. */
  blockedBy: nullable(handoverReason),
});

const chatHandover = object({
  /** The outgoing side: this chat's latest attempt to hand over. */
  phase: handoverPhase,
  requestId: nullable(requestId),
  reason: nullable(handoverReason),
  successorId: nullable(sessionId),
  sourceMode: nullable(handoverSource),
  /** The incoming side, when this chat took over from another: it can have handed over again since. */
  incoming: optional(object({ from: sessionId, itemId: count, capturedAt: timestamp, sourceMode: handoverSource })),
  /** Given for the primary Lead chat only. */
  health: optional(handoverHealth),
});

const chatSummary = object({
  sessionId,
  title: string(),
  role: name,
  state: oneOf(['running', 'idle', 'waiting', 'closed']),
  done: boolean(),
  folder: nullable(name),
  updatedAt: timestamp,
  /** True when the chat has news the owner has not read; optional until every reader fills it. */
  unread: optional(boolean()),
  /** When the owner archived the chat; null while it is not. Optional until every reader fills it. */
  archivedAt: optional(nullable(timestamp)),
  /** True for the project's one primary Lead chat, which is never archived or deleted. Optional until every reader fills it. */
  isPrimaryLead: optional(boolean()),
  /** Absent on a chat with no handover history or health to report. */
  handover: optional(chatHandover),
});

/**
 * A live agent session of Lead's work: a step worker of an open playbook run or A/B test (kept, `done` or `failed`,
 * until the run ends), a consult still answering, or an open side chat with an agent other than Lead.
 */
const runningAgent = object({
  sessionId,
  agent: name,
  title: string(),
  kind: oneOf(['worker', 'consult', 'chat']),
  state: oneOf(['running', 'done', 'failed']),
  startedAt: timestamp,
  endedAt: nullable(timestamp),
});

/**
 * What every chat item carries: its row `id`, its place in the chat (`ordinal`, which a page or stream resumes from), the
 * turn it belongs to, when it last changed, and whether it is still `streaming` (its turn is running).
 */
const itemBase = { id: count, ordinal: count, turnId: nullable(count), at: timestamp, streaming: boolean() } as const;
const text = string();
/** Free-form state words the runtime writes (a tool call's `running`, a question's `open`): shown, not branched on. */
const state = string();

/** The domain entities a chat card can be bound to: its live state is read from that entity, never from the card itself. */
export const CARD_BINDING_KINDS = ['release', 'slice', 'milestone', 'chat', 'workflow', 'playbook', 'file'] as const;
/** What became of a release card's release, recorded beside the card's readable `answer` so no screen parses the sentence. */
export const RELEASE_OUTCOMES = ['releasing', 'failed', 'held_back', 'released', 'dismissed', 'milestone_removed'] as const;
export type ReleaseOutcome = (typeof RELEASE_OUTCOMES)[number];

const cardBinding = object({ kind: oneOf(CARD_BINDING_KINDS), id: name });
export type CardBinding = Infer<typeof cardBinding>;

/** Supporting content below a question or approval title. */
const questionDetailBlock = discriminated(
  'kind',
  object({ kind: literal('note'), text }),
  object({ kind: literal('code'), text, location: optional(text) }),
  object({
    kind: literal('list'),
    items: array(object({
      label: text,
      lines: optional(array(text)),
      tag: optional(oneOf(['added', 'updated', 'removed', 'unchanged'])),
    })),
  }),
);
export type QuestionDetailBlock = Infer<typeof questionDetailBlock>;

/** What one Lead turn did to a roadmap entity, its same-turn changes netted (created then edited stays created). */
const roadmapOp = oneOf(['created', 'edited', 'removed']);
const roadmapMilestoneChange = object({ milestoneId, op: roadmapOp, code: nullable(name), title: string() });
/** `workflowSlug`: the slice's workflow when it changed, shown only once the slice itself is gone. */
const roadmapSliceChange = object({ sliceId, milestoneId: nullable(milestoneId), op: roadmapOp, title: string(), workflowSlug: optional(name) });

/**
 * One item of a chat as `project.db` holds it, its payload read from `blobs/` when kept there. A revised item (a tool
 * call finishing, a question answered) is sent again whole, under the same `id`; text streaming in is sent as appends.
 */
const chatItem = discriminated(
  'kind',
  /** `steered`: sent as a steer or promoted with Steer Now; absent on every other message. */
  /** `mentions`: the roadmap items the owner `@`-named, absent when none. */
  object({
    kind: literal('user_message'), ...itemBase, text, source: oneOf(['owner', 'system']), attachments: array(name),
    answers: optional(array(object({ question: text, answer: text, files: optional(array(name)) }))),
    mentions: optional(array(mentionCandidate)), steered: optional(boolean()),
  }),
  object({ kind: literal('assistant_message'), ...itemBase, text }),
  object({ kind: literal('reasoning'), ...itemBase, text }),
  /**
   * `output`: what the tool returned, its terminal escape codes kept verbatim; absent when it returned no text. A long
   * output is left out or cut short (`outputTruncated`) and named by `outputBlobHash`, its full text read with `chat.itemBlob`.
   */
  object({
    kind: literal('tool_call'), ...itemBase, callId: string(), title: text, toolKind: nullable(string()), state, output: optional(string()),
    outputBlobHash: optional(name), outputTruncated: optional(boolean()),
  }),
  object({ kind: literal('edits'), ...itemBase, files: array(object({ path: name, added: nullable(count), removed: nullable(count) })) }),
  object({
    kind: literal('question'), ...itemBase, title: text, questionKind: string(), state,
    detail: optional(array(questionDetailBlock)),
    options: array(object({ id: string(), label: text })), answer: nullable(string()),
    /** The one domain target this card is about; absent on plain `ask_user` questions and on cards with no or several targets. */
    binding: optional(cardBinding),
    /** Set on a release card settled by the engine; absent while open and on cards saved before it was recorded. */
    releaseOutcome: optional(oneOf(RELEASE_OUTCOMES)),
  }),
  object({ kind: literal('notice'), ...itemBase, noticeKind: nullable(string()), text, state: nullable(state) }),
  /** The chat moved to another AI tool or model: kept in the timeline, so it survives a reload. */
  object({
    kind: literal('model_switch'), ...itemBase,
    fromRunner: nullable(runner), fromModel: nullable(string()), toRunner: runner, toModel: nullable(string()),
    reason: oneOf(['rate_limit', 'you_chose', 'compacted']), status: oneOf(['pending', 'switched']),
    /** How the conversation was carried on; absent while pending and on a switch made before it was recorded. */
    handoff: optional(modelSwitchHandoff),
  }),
  /** The milestones and slices Lead's roadmap tools saved or removed in this turn: one item per turn, revised as it goes. */
  object({ kind: literal('roadmap_changes'), ...itemBase, milestones: array(roadmapMilestoneChange), slices: array(roadmapSliceChange) }),
  /**
   * The brief a fresh Lead chat opens with, handed over `from` the chat before it. `text` is the whole brief, left out
   * when it is kept in `blobs/`: `textBlobHash` then names it, read with `chat.itemBlob`.
   */
  object({
    kind: literal('lead_handover'), ...itemBase, from: sessionId, capturedAt: timestamp, sourceMode: handoverSource,
    text: optional(string()), textBlobHash: optional(name),
  }),
);

/**
 * One turn's model, effort, state and telemetry, sent once per turn rather than on each of its items. A retried or edited
 * turn names the turn it `supersedes`, which stays visible marked by `replacedKind`.
 */
const turnMeta = object({
  turnId: count,
  runner: nullable(runner),
  model: nullable(string()),
  effort: nullable(string()),
  state: oneOf(['queued', 'running', 'done', 'failed', 'stopped']),
  startedAt: nullable(timestamp),
  endedAt: nullable(timestamp),
  activeMs: count,
  waitMs: count,
  inputTokens: count,
  outputTokens: count,
  cacheReadTokens: count,
  cacheWriteTokens: count,
  thoughtTokens: count,
  contextUsed: nullable(count),
  contextSize: nullable(count),
  telemetryQuality: nullable(oneOf(['full', 'partial'])),
  replacedKind: nullable(oneOf(['retried', 'edited'])),
  supersedesTurnId: nullable(count),
});

/** One message whose text matched a chat search, with a short snippet around the match. */
const searchMatch = object({
  itemId: count,
  ordinal: count,
  turnId: nullable(count),
  kind: oneOf(['user_message', 'assistant_message']),
  at: timestamp,
  snippet: string(),
});

/**
 * Text added to a streaming message or reasoning item the subscriber was already sent: its text from character `from`
 * on is `append`. Only a `chat` stream chunk carries these, each instead of the item whole.
 */
const textAppend = object({ id: count, from: count, append: string(), at: timestamp, streaming: boolean() });

/** Files attached to a message, by their uploaded path. */
const attachments = optional(array(name));
/**
 * The milestones and slices the owner `@`-named in a message, kept beside its text (never in it) so the agent is given
 * their exact ids.
 */
const mentions = optional(array(mentionCandidate));

/**
 * An owner message waiting while the chat's agent replies: kept in `project.db`, out of the transcript's `items` until
 * it is taken. `steer` ones are taken first; the rest are taken together, in order, as one next turn.
 */
const queuedMessage = object({ turnId: count, text: string(), attachments: array(name), mentions, at: timestamp, steer: boolean() });

/** Which Inbox item, and which version of it, `chat.inbox` acts on. */
const inboxRef = { kind: name, entityId: name, occurrence: name };

/** Chats: Lead and agent sessions, their transcripts, the owner's Inbox actions, and files read from a chat. */
export const CHAT_PROCEDURES = {
  /**
   * The latest chats, newest first (`before` an update time), and the folders they are filed in; the first page also
   * says which agent sessions are live (`running`). `archived` picks unarchived chats (`active`, the default), archived
   * ones only (`only`, newest archived first, `before` an archive time) or both (`all`).
   */
  'chat.list': procedure(
    object({ folder: optional(name), includeDone: optional(boolean()), archived: optional(oneOf(['active', 'only', 'all'])), ...page }),
    object({ chats: array(chatSummary), folders: array(name), more: boolean(), running: optional(array(runningAgent)) }),
  ),
  /** One chat: its summary, picker options, the owner's unsent draft, and how full its context window is when known. */
  'chat.item': procedure(
    object({ sessionId }),
    object({
      chat: chatSummary, options: record(string()), draftText: optional(string()), draftRevision: optional(draftRevision),
      context: optional(nullable(object({ used: count, size: count, quality: oneOf(['full', 'partial']) }))),
      threadUsage: optional(threadUsage),
    }),
  ),
  /**
   * A page of a chat's `items`, given in reading order: newest first before `before`, oldest first after `after`, or
   * centred on `around` (an item's ordinal each, as a search match jumps to). `hasMoreBefore` and `hasMoreAfter` say
   * whether older or newer items lie past the page, whose ends are `oldestOrdinal` and `newestOrdinal`. A `chat` stream
   * chunk gives text added to an item it already sent as `appends`. `queued` is the chat's whole queue, oldest first
   * after any steer; a `chat` stream chunk carries it whenever it changed. `turnMeta` holds each turn of the page (or
   * chunk) once.
   */
  'chat.transcript': procedure(
    object({ sessionId, ...page, after: optional(count), around: optional(count) }),
    object({
      items: optional(array(chatItem)), appends: optional(array(textAppend)), more: boolean(),
      hasMoreBefore: optional(boolean()), hasMoreAfter: optional(boolean()),
      oldestOrdinal: optional(count), newestOrdinal: optional(count),
      queued: optional(array(queuedMessage)), turnMeta: optional(array(turnMeta)),
    }),
  ),
  /** The full text of one chat item kept in `blobs/` (a long tool output named by `outputBlobHash`), read when opened. */
  'chat.itemBlob': procedure(object({ sessionId, itemId: count }), object({ text: string() })),
  /**
   * The project's files, by path from its root: which of `paths` exist (each answered with no content), one file read,
   * or the paths whose name holds `query`. Version control, dependencies and build output are never read.
   */
  'chat.files': procedure(
    discriminated(
      'op',
      object({ op: literal('exists'), paths: array(name) }),
      object({ op: literal('read'), path: name }),
      object({ op: literal('atBase'), sessionId, path: name }),
      object({ op: literal('search'), query: string() }),
    ),
    /** `truncated`: a `search` stopped at its limit, so there may be more matches than these. */
    object({ files: array(object({ path: name, content: nullable(string()) })), truncated: optional(boolean()) }),
  ),
  /**
   * What the owner typed and sent, newest first (`before` a message's position): for a message box to go back through.
   * Given a `sessionId`, only what was sent in that chat.
   */
  'chat.sentHistory': procedure(object({ sessionId: optional(sessionId), ...page }), object({ messages: array(string()), more: boolean() })),
  /**
   * `dismiss` settles everything chat `sessionId` still asks of the owner, and the rest are what the owner does with a
   * project Inbox item: `markRead` (`read` false marks it unread again), `snooze` until a time within the next year,
   * `archive` (Done), and `unsnooze` or `unarchive` to take either back. Each names the item's `occurrence` as the
   * `inbox` view listed it and is refused once the item has changed; none answers or settles it. `markRead` of a chat's
   * reply covers only the messages up to `upToOrdinal`, so one not yet received stays unread. The `inbox` view shows what
   * each did.
   *
   * The efficiency report's Check Health findings have their own two: `fixChecks` creates and starts a reviewed speed-up
   * build (answering its `sliceId`; `sessionId` is the Lead chat that asked), and `snoozeChecks` puts the findings of now
   * off until there are new or worse ones.
   */
  'chat.inbox': procedure(
    discriminated(
      'op',
      object({ op: literal('dismiss'), sessionId }),
      object({ op: literal('markRead'), ...inboxRef, read: optional(boolean()), upToOrdinal: optional(count) }),
      object({ op: literal('snooze'), ...inboxRef, until: timestamp }),
      object({ op: literal('unsnooze'), ...inboxRef }),
      object({ op: literal('archive'), ...inboxRef }),
      object({ op: literal('unarchive'), ...inboxRef }),
      object({ op: literal('fixChecks'), sessionId: optional(sessionId) }),
      object({ op: literal('snoozeChecks') }),
    ),
    object({ sliceId: optional(sliceId) }),
  ),
  'chat.open': procedure(
    discriminated(
      'kind',
      object({ kind: literal('agent'), agent: name, prompt: optional(string()) }),
      object({ kind: literal('lead') }),
      object({ kind: literal('askLead'), topic: name, sliceId: optional(sliceId), milestoneId: optional(milestoneId), note: optional(string()) }),
      object({ kind: literal('resume'), sessionId, mode: oneOf(['resume', 'continue', 'fresh']) }),
    ),
    object({ sessionId }),
  ),
  'chat.send': procedure(
    discriminated(
      'kind',
      object({ kind: literal('message'), sessionId, text: string(), attachments, mentions }),
      /** `cardIds`: the question and approval items these answers are for; without them, cards are matched by title.
       *  An answer skips the questions asked beside it that it does not name, as the chat's card steps through them all; `leaveOthers`
       *  says only the named cards were shown, so the rest stay open. */
      object({ kind: literal('answer'), sessionId, answers: record(string()), cardIds: optional(array(count)), leaveOthers: optional(boolean()) }),
      object({ kind: literal('steer'), sessionId, text: string(), attachments, mentions }),
    ),
    done,
  ),
  'chat.end': procedure(
    discriminated(
      'how',
      object({ how: literal('stop'), sessionId }),
      object({ how: literal('close'), sessionId }),
      object({ how: literal('delete'), sessionIds: array(sessionId) }),
    ),
    done,
  ),
  /**
   * Changes a chat: its title, done, archived (never the primary Lead chat nor one replying), a picker option, moves it to another AI tool (and model and effort) where it carries
   * on, keeps the owner's unsent `draft`, or marks it `read` (up to an item's ordinal, or all of it). It also starts or
   * cancels the primary Lead chat's handover to a fresh chat, and puts its suggestion off. A `draft` save answers the
   * draft's new revision; given `expectedRevision`, one saved from a stale draft is refused.
   */
  'chat.update': procedure(
    discriminated(
      'set',
      object({ set: literal('title'), sessionId, title: name }),
      object({ set: literal('done'), sessionId, done: boolean() }),
      object({ set: literal('archived'), sessionId, archived: boolean() }),
      object({ set: literal('option'), sessionId, key: name, value: string() }),
      object({
        set: literal('move'), sessionId, runner, model: optional(name), effort: optional(name),
        reason: optional(oneOf(['rate_limit', 'you_chose'])),
      }),
      object({ set: literal('draft'), sessionId, text: string(), expectedRevision: optional(draftRevision) }),
      object({ set: literal('read'), sessionId, upToOrdinal: optional(count) }),
      object({ set: literal('handoverStart'), sessionId, requestId, previousRequestId: nullable(requestId), draftRevision }),
      object({ set: literal('handoverCancel'), sessionId, requestId }),
      object({ set: literal('handoverSuggestion'), sessionId, choice: literal('not_now') }),
    ),
    object({ ok: literal(true), draftRevision: optional(draftRevision) }),
  ),
  /**
   * A chat's queue of messages waiting while its agent replies: listed, one edited or removed before it is taken, or one
   * made a steer (`steerNow`), which interrupts the reply in flight and is taken next. Answers the queue as it now is.
   */
  'chat.queue': procedure(
    discriminated(
      'op',
      object({ op: literal('list'), sessionId }),
      object({ op: literal('edit'), sessionId, turnId: count, text: string(), attachments, mentions }),
      object({ op: literal('remove'), sessionId, turnId: count }),
      object({ op: literal('steerNow'), sessionId, turnId: count }),
    ),
    object({ queued: array(queuedMessage) }),
  ),
  /**
   * Asks Lead a side question (`/btw`) without touching the chat's own conversation: answered at once with the hidden
   * one-shot session that answers it, from the chat's latest messages and with no Relay tools, streamed as a `chat`
   * stream of `btwSessionId` and stopped with `chat.end` (`stop`).
   */
  'chat.btw': procedure(object({ sessionId, question: string(1) }), object({ btwSessionId: sessionId })),
  /** Takes back an owner's message still waiting to be sent: it leaves the chat and its text is given back. */
  'chat.rewind': procedure(object({ sessionId, turnId: count }), object({ text: string() })),
  /** Compacts the chat's context window: by the runner's own `/compact` when it offers one, else a fresh-start handoff. Answers as soon as the turn is open, with `mode` only when the chat's runner is already up to say which. */
  'chat.compact': procedure(
    object({ sessionId, instructions: optional(string()) }),
    object({ mode: optional(oneOf(['native', 'handoff'])), turnId: count }),
  ),
  /** Searches the message text of one chat, newest first. `before` (the oldest match's `ordinal`) reads the next page; `total` counts every match. */
  'chat.search': procedure(
    object({ sessionId, query: string(), limit: optional(limit), before: optional(count) }),
    object({ matches: array(searchMatch), total: count }),
  ),
  /** Runs the latest owner turn again as a new turn; the old reply stays, marked retried. */
  'chat.retry': procedure(object({ sessionId, turnId: count }), object({ turnId: count })),
  /** Replaces the latest owner message with edited text and runs it as a new turn; the old one stays, marked edited. */
  'chat.edit': procedure(object({ sessionId, turnId: count, text: string(), attachments, mentions }), object({ turnId: count })),
} as const;
