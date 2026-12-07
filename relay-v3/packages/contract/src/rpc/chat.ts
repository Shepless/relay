import { array, boolean, discriminated, literal, nullable, object, oneOf, optional, record, string } from '../schema';
import { count, done, fileChange, milestoneId, name, page, procedure, runner, sessionId, sliceId, timestamp } from './common';

const chatSummary = object({
  sessionId,
  title: string(),
  role: name,
  state: oneOf(['running', 'idle', 'waiting', 'closed']),
  done: boolean(),
  folder: nullable(name),
  updatedAt: timestamp,
});

const turn = object({ id: count, author: oneOf(['owner', 'agent', 'system']), text: string(), at: timestamp });

/**
 * What every chat item carries: its row `id`, its place in the chat (`ordinal`, which a page or stream resumes from), the
 * turn it belongs to, when it last changed, and whether it is still `streaming` (its turn is running).
 */
const itemBase = { id: count, ordinal: count, turnId: nullable(count), at: timestamp, streaming: boolean() } as const;
const text = string();
/** Free-form state words the runtime writes (a tool call's `running`, a question's `open`): shown, not branched on. */
const state = string();

/**
 * One item of a chat as `project.db` holds it, its payload read from `blobs/` when kept there. A revised item (a tool
 * call finishing, a question answered) is sent again whole, under the same `id`; text streaming in is sent as appends.
 */
const chatItem = discriminated(
  'kind',
  object({ kind: literal('user_message'), ...itemBase, text, source: oneOf(['owner', 'system']), attachments: array(name) }),
  object({ kind: literal('assistant_message'), ...itemBase, text }),
  object({ kind: literal('reasoning'), ...itemBase, text }),
  object({ kind: literal('tool_call'), ...itemBase, callId: string(), title: text, toolKind: nullable(string()), state }),
  object({ kind: literal('edits'), ...itemBase, files: array(object({ path: name, added: nullable(count), removed: nullable(count) })) }),
  object({
    kind: literal('question'), ...itemBase, title: text, questionKind: string(), state,
    options: array(object({ id: string(), label: text })), answer: nullable(string()),
  }),
  object({ kind: literal('notice'), ...itemBase, noticeKind: nullable(string()), text, state: nullable(state) }),
);

/**
 * Text added to a streaming message or reasoning item the subscriber was already sent: its text from character `from`
 * on is `append`. Only a `chat` stream chunk carries these, each instead of the item whole.
 */
const textAppend = object({ id: count, from: count, append: string(), at: timestamp, streaming: boolean() });

const need = object({ id: name, sessionId: nullable(sessionId), sliceId: nullable(sliceId), title: string(), at: timestamp });

/** Files attached to a message, by their uploaded path. */
const attachments = optional(array(name));

/**
 * An owner message waiting while the chat's agent replies: kept in `project.db`, out of the transcript's `items` until
 * it is taken. `steer` ones are taken first; the rest are taken together, in order, as one next turn.
 */
const queuedMessage = object({ turnId: count, text: string(), attachments: array(name), at: timestamp, steer: boolean() });

/** Chats: Lead and agent sessions, their transcripts, the owner's inbox of needs, and files read from a chat. */
export const CHAT_PROCEDURES = {
  /** The latest chats, newest first (`before` an update time), and the folders they are filed in. */
  'chat.list': procedure(
    object({ folder: optional(name), includeDone: optional(boolean()), ...page }),
    object({ chats: array(chatSummary), folders: array(name), more: boolean() }),
  ),
  'chat.item': procedure(object({ sessionId }), object({ chat: chatSummary, options: record(string()) })),
  /**
   * A page of a chat's `items`, newest first before `before` (an item's ordinal), given in reading order. `turns` are its
   * messages in the older flat shape, and `items` optional, only until M6/05b moves the web client onto `items`; a `chat`
   * stream chunk leaves `turns` empty, and gives text added to an item it already sent as `appends`. `queued` is the
   * chat's whole queue, oldest first after any steer; a `chat` stream chunk carries it whenever it changed.
   */
  'chat.transcript': procedure(
    object({ sessionId, ...page }),
    object({
      items: optional(array(chatItem)), appends: optional(array(textAppend)), turns: array(turn), more: boolean(),
      queued: optional(array(queuedMessage)),
    }),
  ),
  /** The files a chat changed since its base: listed, kept (one, or all without a path) or one undone back to the base. */
  'chat.changes': procedure(
    discriminated(
      'op',
      object({ op: literal('list'), sessionId }),
      object({ op: literal('keep'), sessionId, path: optional(name) }),
      object({ op: literal('undo'), sessionId, path: name }),
    ),
    object({ files: array(fileChange) }),
  ),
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
    object({ files: array(object({ path: name, content: nullable(string()) })) }),
  ),
  /** What the owner typed and sent, newest first (`before` a message's position): for a message box to go back through. */
  'chat.sentHistory': procedure(object(page), object({ messages: array(string()), more: boolean() })),
  'chat.inbox': procedure(
    discriminated('op', object({ op: literal('list') }), object({ op: literal('dismiss'), needId: name })),
    object({ needs: array(need) }),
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
      object({ kind: literal('message'), sessionId, text: string(), attachments }),
      object({ kind: literal('answer'), sessionId, answers: record(string()) }),
      object({ kind: literal('steer'), sessionId, text: string(), attachments }),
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
  /** Changes a chat: its title, done, a picker option, or moves it to another AI tool (and model) where it carries on. */
  'chat.update': procedure(
    discriminated(
      'set',
      object({ set: literal('title'), sessionId, title: name }),
      object({ set: literal('done'), sessionId, done: boolean() }),
      object({ set: literal('option'), sessionId, key: name, value: string() }),
      object({ set: literal('move'), sessionId, runner, model: optional(name) }),
    ),
    done,
  ),
  /**
   * A chat's queue of messages waiting while its agent replies: listed, one edited or removed before it is taken, or one
   * made a steer (`steerNow`), which interrupts the reply in flight and is taken next. Answers the queue as it now is.
   */
  'chat.queue': procedure(
    discriminated(
      'op',
      object({ op: literal('list'), sessionId }),
      object({ op: literal('edit'), sessionId, turnId: count, text: string(), attachments }),
      object({ op: literal('remove'), sessionId, turnId: count }),
      object({ op: literal('steerNow'), sessionId, turnId: count }),
    ),
    object({ queued: array(queuedMessage) }),
  ),
  /** Takes back an owner's message still waiting to be sent: it leaves the chat and its text is given back. */
  'chat.rewind': procedure(object({ sessionId, turnId: count }), object({ text: string() })),
} as const;
