import { clientPing, clientWatching, serverToEngine, type ServerToEngine } from '@relay-v3/contract';

/** The chat a socket's visible tab is viewing now: the server's own, never forwarded to an engine. */
type ClientWatching = ReturnType<typeof clientWatching.parse>;

type ClientPing = ReturnType<typeof clientPing.parse>;

/** What a browser may send on `/ws`: the subset of the engine-bound union that a client starts, its watch presence and its liveness ping. */
export type ClientMessage = Extract<ServerToEngine, { type: 'rpc.call' | 'view.sub' | 'view.unsub' | 'stream.sub' | 'stream.unsub' }> | ClientWatching | ClientPing;

const CLIENT_TYPES = new Set<string>(['rpc.call', 'view.sub', 'view.unsub', 'stream.sub', 'stream.unsub']);

/**
 * A browser message, checked against the contract. A project procedure's input names no project (its engine is the
 * project's own), so the browser's `rpc.call` names it beside the call: `{ type, callId, projectId?, call }`.
 */
export function parseClient(text: string): { message: ClientMessage; projectId: string | undefined } {
  const raw: unknown = JSON.parse(text);
  if ((raw as { type?: unknown } | null)?.type === 'client.watching') return { message: clientWatching.parse(raw), projectId: undefined };
  if ((raw as { type?: unknown } | null)?.type === 'client.ping') return { message: clientPing.parse(raw), projectId: undefined };
  let projectId: unknown;
  let rest = raw;
  if (typeof raw === 'object' && raw !== null && 'projectId' in raw && (raw as { type?: unknown }).type === 'rpc.call') {
    ({ projectId, ...rest } = raw as { projectId: unknown });
    if (typeof projectId !== 'string' || projectId === '') throw new Error('projectId must name a project');
  }
  const parsed = serverToEngine.parse(rest);
  if (!CLIENT_TYPES.has(parsed.type)) throw new Error(`${parsed.type} is not a client message`);
  return { message: parsed as ClientMessage, projectId: projectId as string | undefined };
}

export function safeJson(text: string): Record<string, unknown> | undefined {
  try {
    const value: unknown = JSON.parse(text);
    return typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Which chats the sockets' visible tabs are viewing: each socket watches at most one, and how many watch each chat is
 * counted, so `isWatched` is one lookup however many sockets are open.
 */
export class WatchPresence {
  private readonly bySocket = new Map<number, string>();
  private readonly count = new Map<string, number>();

  /** Socket `socketId` now watches the chat `message` names; one naming none (or a socket closing) ends its watch. */
  set(socketId: number, message: Pick<ClientWatching, 'projectId' | 'sessionId'>): void {
    const before = this.bySocket.get(socketId);
    if (before !== undefined) {
      const left = (this.count.get(before) ?? 1) - 1;
      if (left > 0) this.count.set(before, left);
      else this.count.delete(before);
      this.bySocket.delete(socketId);
    }
    if (message.projectId === null || message.sessionId === null) return;
    const key = chatKey(message.projectId, message.sessionId);
    this.bySocket.set(socketId, key);
    this.count.set(key, (this.count.get(key) ?? 0) + 1);
  }

  isWatched(projectId: string, sessionId: string): boolean {
    return this.count.has(chatKey(projectId, sessionId));
  }
}

const chatKey = (projectId: string, sessionId: string): string => `${projectId}\0${sessionId}`;
