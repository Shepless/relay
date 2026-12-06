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

const need = object({ id: name, sessionId: nullable(sessionId), sliceId: nullable(sliceId), title: string(), at: timestamp });

/** Files attached to a message, by their uploaded path. */
const attachments = optional(array(name));

/** Chats: Lead and agent sessions, their transcripts, the owner's inbox of needs, and files read from a chat. */
export const CHAT_PROCEDURES = {
  /** The latest chats, newest first (`before` an update time), and the folders they are filed in. */
  'chat.list': procedure(
    object({ folder: optional(name), includeDone: optional(boolean()), ...page }),
    object({ chats: array(chatSummary), folders: array(name), more: boolean() }),
  ),
  'chat.item': procedure(object({ sessionId }), object({ chat: chatSummary, options: record(string()) })),
  'chat.transcript': procedure(object({ sessionId, ...page }), object({ turns: array(turn), more: boolean() })),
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
  'chat.files': procedure(
    discriminated(
      'op',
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
  /** Takes back an owner's message still waiting to be sent: it leaves the chat and its text is given back. */
  'chat.rewind': procedure(object({ sessionId, turnId: count }), object({ text: string() })),
} as const;
