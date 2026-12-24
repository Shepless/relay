import type { SessionId } from '@relay-v3/contract';
import { useCallback, useEffect, useState } from 'react';
import type { RelaySocket } from '../transport/ws';
import type { Mention } from './composer-trigger';

/** Text put back in the box: a queued message taken back (added after what is typed), or an unsent one (put ahead of it). */
export interface RewoundMessage {
  readonly text: string;
  readonly unsent?: boolean;
  readonly mentions?: readonly Mention[];
}

/** `added` on a new line after `current`, without stray blank lines. */
function appendText(current: string, added: string): string {
  if (current.trim() === '') return added;
  if (added.trim() === '') return current;
  return `${current}\n${added}`;
}

/**
 * An unsent message put ahead of what was typed since. A `current` that only begins the message is the draft saved
 * while it was being typed, so it is not repeated.
 */
export const mergeUnsent = (unsent: string, current: string): string => (unsent.startsWith(current) ? unsent : appendText(unsent, current));

/** What a box (or saved draft) holding `current` reads once `message` is put back in it. */
export const withReturned = (current: string, message: RewoundMessage): string =>
  message.unsent ? mergeUnsent(message.text, current) : appendText(current, message.text);

interface Returned {
  readonly chat: SessionId | null;
  readonly message: RewoundMessage;
}

/**
 * Gives text that came back after an RPC (a rewound or unsent message) to the chat it belongs to, whichever is open by
 * then: `deliver`ed to the box once that chat is open and its draft read (`hydrated`), else added to its saved draft.
 * A new chat not opened yet keeps no draft, so its text waits for it.
 */
export function useReturnedText(
  socket: RelaySocket,
  projectId: string,
  opened: SessionId | null,
  hydrated: boolean,
  deliver: (message: RewoundMessage) => void,
  fail: (failure: unknown) => void,
) {
  const [waiting, setWaiting] = useState<readonly Returned[]>([]);
  useEffect(() => {
    const next = waiting.find(({ chat }) => (chat === opened ? hydrated : chat !== null));
    if (next === undefined) return;
    setWaiting((now) => now.filter((each) => each !== next));
    const { chat, message } = next;
    if (chat === opened || chat === null) {
      deliver(message);
      return;
    }
    socket
      .call('chat.item', { sessionId: chat }, projectId)
      .then(({ draftText = '' }) => {
        return socket.call('chat.update', { set: 'draft', sessionId: chat, text: withReturned(draftText, message) }, projectId);
      })
      .catch(fail);
  }, [waiting, opened, hydrated, socket, projectId, deliver, fail]);
  return useCallback((chat: SessionId | null, message: RewoundMessage) => setWaiting((now) => [...now, { chat, message }]), []);
}
