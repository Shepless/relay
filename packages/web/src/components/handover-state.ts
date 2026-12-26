// What this tab knows of a Lead chat's handover to a fresh chat: which attempt is running, kept across reconnects and
// reloads, and where a chat that left the list went. The server's status is the only authority; nothing here guesses.
import type { RpcOutput, SessionId } from '@relay-v3/contract';
import { useEffect, useRef, useState } from 'react';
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

// a lookup refused on an open connection is asked again this often, this many times in a row
const RETRY_MS = 2_000;
const MAX_RETRIES = 5;

/** The listed chat that took over from `from`, as the list itself names it. */
const listedHeir = (chats: readonly LeadChatSummary[], from: SessionId): SessionId | undefined =>
  chats.find((chat) => chat.handover?.incoming?.from === from)?.sessionId;

/**
 * Where chat `from` went, through every handover since: the first successor `listed` now, or the last one named when the
 * list has not caught up with it. Null when `from` was not handed over.
 */
async function successorOf(socket: RelaySocket, projectId: string, from: SessionId, listed: () => readonly LeadChatSummary[]): Promise<SessionId | null> {
  let successor: SessionId | null = null;
  for (let chat = from; ; chat = successor) {
    const heir = listedHeir(listed(), chat);
    if (heir !== undefined) return heir;
    const handover = (await socket.call('chat.item', { sessionId: chat }, projectId)).chat?.handover;
    if (handover?.phase !== 'committed' || handover.successorId === null) return successor;
    successor = handover.successorId;
    if (listed().some(({ sessionId }) => sessionId === successor)) return successor;
  }
}

/**
 * Finds where chat `leaving` (a primary Lead chat gone from the list) went: `answer`ed with its successor, or null when
 * it was not handed over. The list usually names it; otherwise the server is asked. A read that fails says nothing, so
 * the chat stays and is asked again shortly, and on the next connection or list change.
 */
export function useHandoverLookup(
  socket: RelaySocket,
  projectId: string,
  leaving: SessionId | null,
  leadChats: readonly LeadChatSummary[],
  answer: (from: SessionId, successor: SessionId | null) => void,
): void {
  const online = useStore(socket.connection, (status) => status === 'open');
  const asking = useRef<SessionId | null>(null);
  const listing = useRef(leadChats);
  listing.current = leadChats;
  const [failures, setFailures] = useState(0);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    if (failures === 0 || failures > MAX_RETRIES) return undefined;
    const timer = setTimeout(() => setAttempt((count) => count + 1), RETRY_MS);
    return () => clearTimeout(timer);
  }, [failures]);
  useEffect(() => {
    if (leaving === null) return;
    const heir = listedHeir(leadChats, leaving);
    if (heir !== undefined) return answer(leaving, heir);
    if (!online || asking.current === leaving) return;
    asking.current = leaving;
    const done = () => {
      if (asking.current === leaving) asking.current = null;
    };
    successorOf(socket, projectId, leaving, () => listing.current).then(
      (successor) => {
        done();
        setFailures(0);
        answer(leaving, successor);
      },
      () => {
        done();
        setFailures((count) => count + 1);
      },
    );
  }, [socket, projectId, leaving, online, leadChats, attempt, answer]);
}
