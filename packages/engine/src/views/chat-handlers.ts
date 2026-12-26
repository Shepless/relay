// The `chat.*` procedures and the `chats` and `needs` views, answered from `project.db`; a message the owner sends is
// handed to the chat runner once it is queued, a steer interrupts the reply in flight, and a stop, close or delete ends
// the chat's runner. A handover's start and cancel go to what runs it (`Handovers`). `chat.files` is answered from the repository folder (`chat-files.ts`).
import type { RpcHandlerMap, RpcInput, RpcOutput, SessionId } from '@relay-v3/contract';
import type { ChatQueue } from './chat-queue';
import type { ChatReads } from './chat-reads';
import type { CheckActions } from '../efficiency/check-fix';
import type { ChatWrites, NotifyEvent } from './chat-writes';
import type { ViewSource, ViewSources } from './hub';

type ChatProcedures = Pick<RpcHandlerMap,
  'chat.list' | 'chat.item' | 'chat.transcript' | 'chat.itemBlob' | 'chat.inbox' | 'chat.open' | 'chat.send' | 'chat.end' | 'chat.update' | 'chat.rewind'
  | 'chat.sentHistory' | 'chat.queue' | 'chat.compact' | 'chat.retry' | 'chat.edit' | 'chat.btw'>;

const DONE = { ok: true } as const;

/**
 * What runs a chat's turns live (`ChatRunner`): told when the owner wrote to a chat, steered it or stopped it, and when
 * the host's tools are known, so queues left by a restart run.
 */
export interface ChatTurns {
  sent(sessionId: string): Promise<void>;
  steer(sessionId: string): Promise<void>;
  stopped(sessionId: string): Promise<void>;
  /** Compacts the chat's context; answers once its compacting turn is open. */
  compact(sessionId: string, instructions?: string): Promise<RpcOutput<'chat.compact'>>;
  resume(): void;
  /** Tells `notify` each notification a chat's turn raises for the owner (a Lead reply or question). */
  onNotify(notify: (event: NotifyEvent) => void): void;
  close(): Promise<void>;
}

/** What answers the owner's `/btw` side questions (`BtwRunner`): each a hidden one-shot session, stopped like any chat. */
export interface SideQuestions {
  /** Starts side question `question` to Lead chat `sessionId`; answers its own session's id at once. */
  ask(sessionId: string, question: string): SessionId;
  /** Ends side question `sessionId` if it is one still running. */
  stop(sessionId: string): Promise<void>;
  close(): Promise<void>;
}

/** What hands the primary Lead chat over to a fresh one (`HandoverRunner`). */
export interface Handovers {
  /** Reserves the attempt, throwing when it may not start; the brief is then written in the background. */
  start(request: { sessionId: string; requestId: string; previousRequestId: string | null; draftRevision: number }): unknown;
  /** False when that attempt had already ended. */
  cancel(sessionId: string, requestId: string): boolean;
  close(): Promise<void>;
}

export function chatHandlers(
  reads: ChatReads, writes: ChatWrites, queue: ChatQueue, turns?: ChatTurns, btw?: SideQuestions, handovers?: Handovers, checks?: CheckActions,
): ChatProcedures {
  const handingOver = (): Handovers => {
    if (!handovers) throw new Error('This engine runs no chats');
    return handovers;
  };
  const update = (input: RpcInput<'chat.update'>): RpcOutput<'chat.update'> => {
    switch (input.set) {
      case 'handoverStart': {
        const { sessionId, requestId, previousRequestId, draftRevision } = input;
        handingOver().start({ sessionId, requestId, previousRequestId, draftRevision });
        return DONE;
      }
      case 'handoverCancel':
        if (!handingOver().cancel(input.sessionId, input.requestId)) throw new Error('That handover has already ended');
        return DONE;
      case 'handoverSuggestion':
        writes.deferHandover(input.sessionId);
        return DONE;
      default:
        return { ...DONE, ...writes.update(input) };
    }
  };
  /** Runs (or steers) the chat's queue in the background: the call answers once the message is kept, not answered. */
  const run = (sessionId: string, steer = false): void => {
    // A chat's failure is its own: it is logged, never left to end the engine.
    (steer ? turns?.steer(sessionId) : turns?.sent(sessionId))?.catch((error: unknown) => console.error(`relay-engine: running chat ${sessionId}:`, error));
  };
  return {
    'chat.list': (input) => Promise.resolve(reads.list(input)),
    'chat.item': ({ sessionId }) => Promise.resolve(reads.item(sessionId)),
    'chat.transcript': ({ sessionId, ...cursor }) => Promise.resolve(reads.transcriptPage(sessionId, cursor)),
    'chat.itemBlob': ({ sessionId, itemId }) => Promise.resolve(reads.itemBlob(sessionId, itemId)),
    'chat.sentHistory': (input) => Promise.resolve(reads.sent(input)),
    'chat.inbox': async (input) => {
      if (input.op === 'fixChecks' || input.op === 'snoozeChecks' || input.op === 'askChecks') {
        if (!checks) throw new Error('This engine keeps no Check Health');
        if (input.op === 'fixChecks') return { needs: [], sliceId: await checks.fix(input.sessionId) };
        if (input.op === 'snoozeChecks') checks.dismiss();
        else writes.addToDraft(input.sessionId, checks.question());
        return { needs: [] };
      }
      if (input.op === 'dismiss') writes.dismiss(input.needId);
      else if (input.op !== 'list') {
        writes.markInbox(input);
        // The `inbox` view shows the change: listing every waiting chat here would cost more with each and could fail a kept write.
        return { needs: [] };
      }
      return reads.needs();
    },
    'chat.open': (input) => {
      const opened = writes.open(input);
      run(opened.sessionId); // a chat opened with a first message
      return Promise.resolve(opened);
    },
    'chat.send': (input) => {
      writes.send(input);
      run(input.sessionId, input.kind === 'steer');
      return Promise.resolve(DONE);
    },
    'chat.end': async (input) => {
      // A chat stopped keeps its queue until the owner writes again; a closed one has none left; a deleted one is refused
      // before anything stops when it may not go, and its runners end before its rows go, so their process rows go with them.
      const ids = input.how === 'delete' ? input.sessionIds : [input.sessionId];
      if (input.how === 'delete') {
        writes.assertDeletable(ids);
        writes.halt(ids);
      } else writes.end(input);
      await Promise.all(ids.flatMap((sessionId) => [turns?.stopped(sessionId), btw?.stop(sessionId)]));
      if (input.how === 'delete') writes.end(input);
      return DONE;
    },
    'chat.update': (input) => Promise.resolve().then(() => update(input)),
    'chat.queue': (input) => {
      if (input.op === 'edit') queue.edit(input.sessionId, input.turnId, { text: input.text, attachments: input.attachments, mentions: input.mentions });
      else if (input.op === 'remove') queue.remove(input.sessionId, input.turnId);
      else if (input.op === 'steerNow') {
        queue.steerNow(input.sessionId, input.turnId);
        run(input.sessionId, true);
      }
      return Promise.resolve({ queued: queue.list(input.sessionId) });
    },
    'chat.compact': ({ sessionId, instructions }) =>
      (turns ? turns.compact(sessionId, instructions) : Promise.reject(new Error('This engine runs no chats'))),
    'chat.retry': (input) => {
      const retried = writes.retry(input);
      run(input.sessionId);
      return Promise.resolve(retried);
    },
    'chat.edit': (input) => {
      const edited = writes.edit(input);
      run(input.sessionId);
      return Promise.resolve(edited);
    },
    'chat.rewind': ({ sessionId, turnId }) => Promise.resolve(queue.remove(sessionId, turnId)),
    'chat.btw': ({ sessionId, question }) => (btw
      ? Promise.resolve().then(() => ({ btwSessionId: btw.ask(sessionId, question) }))
      : Promise.reject(new Error('This engine runs no chats'))),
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
    // Beside the chats, what the primary Lead chat's handover health reads; never `items`, which change as a reply streams.
    chats: () => reread(['sessions', 'runs', 'step_dispatches', 'slices', 'releases', 'architecture_snapshots', 'architecture_checking'], () => reads.list({})),
    needs: () => reread(['sessions', 'slices'], () => reads.needs()),
  };
}
