import type { InboxItem } from '@relay-v3/contract';
import { useRef, useState } from 'react';
import { useTransport } from '../transport/react';
import { backAt, inboxRefOf, tomorrow9am } from './inbox-model';

/**
 * Each thing the owner can do with an Inbox item, in whichever project it belongs to. A refusal (it changed meanwhile) is
 * shown, and nothing is offered to undo.
 */
export function useInboxActions() {
  const socket = useTransport();
  const [error, setError] = useState<string | null>(null);
  const undoToast = useRef<string | null>(null);
  const run = (call: Promise<unknown>, then?: () => void) => {
    setError(null);
    call.then(then, (failure: unknown) => setError(failure instanceof Error ? failure.message : String(failure)));
  };
  const act = (op: 'archive' | 'unarchive' | 'unsnooze', projectId: string, item: InboxItem, then?: () => void) =>
    run(socket.call('chat.inbox', { op, ...inboxRefOf(item) }, projectId), then);
  /** Undo is for the last change only, in the app's one toast stack, so no notification covers it. */
  const offerUndo = (title: string, body: string, undo: () => void) => {
    if (undoToast.current !== null) socket.dismissToast(undoToast.current);
    undoToast.current = socket.pushToast({ tone: 'success', title, body, action: { label: 'Undo', run: undo } });
  };
  return {
    error,
    moveBack: (projectId: string, item: InboxItem) => act('unarchive', projectId, item),
    bringBack: (projectId: string, item: InboxItem) => act('unsnooze', projectId, item),
    done: (projectId: string, item: InboxItem) =>
      act('archive', projectId, item, () => offerUndo('Marked done', item.title, () => act('unarchive', projectId, item))),
    snooze(projectId: string, item: InboxItem) {
      const until = tomorrow9am(Date.now());
      run(socket.call('chat.inbox', { op: 'snooze', until, ...inboxRefOf(item) }, projectId),
        () => offerUndo('Snoozed', backAt(until), () => act('unsnooze', projectId, item)));
    },
    markRead(projectId: string, item: InboxItem) {
      run(socket.call('chat.inbox', { op: 'markRead', read: item.readAt === null, ...inboxRefOf(item) }, projectId));
    },
  };
}
