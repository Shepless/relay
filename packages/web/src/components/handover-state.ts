// What this tab knows of a Lead chat's handover to a fresh chat: which attempt is running, kept across reconnects and
// reloads, and where a chat that left the list went. The server's status is the only authority; nothing here guesses.
import type { RpcOutput, SessionId } from '@relay-v3/contract';
import { useEffect, useRef } from 'react';
import { useStore } from '../transport/store';
import type { RelaySocket } from '../transport/ws';

type LeadChatSummary = RpcOutput<'chat.list'>['chats'][number];

/** An attempt still being prepared, and the chat handing over. */
interface TrackedHandover {
  readonly sourceId: SessionId;
  readonly requestId: string;
}

// per tab: each tab follows the chat it has open
const key = (projectId: string): string => `relay:handover:${projectId}`;

export function trackedHandover(projectId: string): TrackedHandover | null {
  try {
    const stored = JSON.parse(sessionStorage.getItem(key(projectId)) ?? 'null') as Partial<TrackedHandover> | null;
    return typeof stored?.sourceId === 'string' && typeof stored.requestId === 'string' ? { sourceId: stored.sourceId, requestId: stored.requestId } : null;
  } catch {
    return null; // unreadable storage: the chat list still says where things stand
  }
}

function track(projectId: string, handover: TrackedHandover | null): void {
  try {
    if (handover === null) sessionStorage.removeItem(key(projectId));
    else sessionStorage.setItem(key(projectId), JSON.stringify(handover));
  } catch {
    // storage full or blocked: only a reload loses the place
  }
}

/** Keeps the open chat's running attempt, and forgets it once that chat says it is over or another chat is opened. */
export function useTrackedHandover(projectId: string, opened: SessionId | null, summary: LeadChatSummary | undefined, settled: boolean): void {
  const phase = summary?.handover?.phase;
  const requestId = summary?.handover?.requestId ?? null;
  useEffect(() => {
    if (!settled) return;
    // a chat off the list says nothing: its attempt is kept until another chat is opened
    if (summary === undefined) {
      if (trackedHandover(projectId)?.sourceId !== opened) track(projectId, null);
      return;
    }
    track(projectId, phase === 'preparing' && requestId !== null ? { sourceId: summary.sessionId, requestId } : null);
  }, [projectId, opened, summary, settled, phase, requestId]);
}

/**
 * Asks where chat `leaving` (a primary Lead chat gone from the list) went: `answer`ed with its successor, or null when
 * it was not handed over. A read that fails says nothing, so the chat stays and is asked again on the next connection
 * or list change.
 */
export function useHandoverLookup(
  socket: RelaySocket,
  projectId: string,
  leaving: SessionId | null,
  listing: unknown,
  answer: (from: SessionId, successor: SessionId | null) => void,
): void {
  const online = useStore(socket.connection, (status) => status === 'open');
  const asking = useRef<SessionId | null>(null);
  useEffect(() => {
    if (leaving === null || !online || asking.current === leaving) return;
    asking.current = leaving;
    socket.call('chat.item', { sessionId: leaving }, projectId).then(
      (item) => {
        asking.current = null;
        const handover = item.chat?.handover;
        answer(leaving, handover?.phase === 'committed' ? handover.successorId : null);
      },
      () => void (asking.current = null),
    );
  }, [socket, projectId, leaving, online, listing, answer]);
}
