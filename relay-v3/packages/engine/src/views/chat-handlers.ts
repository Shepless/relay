// The `chat.*` procedures and the `chats` and `needs` views, answered from `project.db`. `chat.changes` and
// `chat.files` read a chat's worktree and the project's files, which this engine does not hold yet: they stay unanswered.
import type { RpcHandlerMap } from '@relay-v3/contract';
import type { ChatReads } from './chat-reads';
import type { ChatWrites } from './chat-writes';
import type { ViewSource, ViewSources } from './hub';

type ChatProcedures = Pick<RpcHandlerMap,
  'chat.list' | 'chat.item' | 'chat.transcript' | 'chat.inbox' | 'chat.open' | 'chat.send' | 'chat.end' | 'chat.update' | 'chat.rewind'
  | 'chat.sentHistory'>;

const DONE = { ok: true } as const;

export function chatHandlers(reads: ChatReads, writes: ChatWrites): ChatProcedures {
  return {
    'chat.list': (input) => Promise.resolve(reads.list(input)),
    'chat.item': ({ sessionId }) => Promise.resolve(reads.item(sessionId)),
    'chat.transcript': ({ sessionId, before, limit }) => Promise.resolve(reads.transcript(sessionId, before, limit)),
    'chat.sentHistory': (input) => Promise.resolve(reads.sent(input)),
    'chat.inbox': (input) => {
      if (input.op === 'dismiss') writes.dismiss(input.needId);
      return Promise.resolve(reads.needs());
    },
    'chat.open': (input) => Promise.resolve(writes.open(input)),
    'chat.send': (input) => Promise.resolve(writes.send(input)).then(() => DONE),
    'chat.end': (input) => Promise.resolve(writes.end(input)).then(() => DONE),
    'chat.update': (input) => Promise.resolve(writes.update(input)).then(() => DONE),
    'chat.rewind': (input) => Promise.resolve(writes.rewind(input)),
  };
}

/**
 * A view whose value is one bounded read (a page of chats, the open needs), read again when a table it shows changed
 * and kept as it was when nothing it shows did, so no patch is sent for it.
 */
function reread<V>(tables: readonly string[], read: () => V): ViewSource<V> {
  return {
    tables: new Set(tables),
    load: read,
    update(current) {
      const next = read();
      return JSON.stringify(next) === JSON.stringify(current) ? current : next;
    },
  };
}

export function chatViews(reads: ChatReads): Pick<ViewSources, 'chats' | 'needs'> {
  return {
    chats: () => reread(['sessions'], () => reads.list({})),
    needs: () => reread(['sessions', 'slices'], () => reads.needs()),
  };
}
