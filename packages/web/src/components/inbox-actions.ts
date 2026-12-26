import type { InboxItem } from '@relay-v3/contract';
import { useRef, useState } from 'react';
import { navigate, projectHref } from '../layouts/nav';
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
  const fail = (failure: unknown) => setError(failure instanceof Error ? failure.message : String(failure));
  const run = (call: Promise<unknown>, then?: () => void) => {
    setError(null);
    call.then(then, fail);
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
    /** Starts the reviewed speed-up build the Check Health alert offers. */
    fixChecks(projectId: string) {
      setError(null);
      socket.call('chat.inbox', { op: 'fixChecks' }, projectId).then(({ sliceId }) => {
        socket.pushToast({
          tone: 'success', title: 'Speed-up build started', body: 'It is reviewed before it is merged.',
          ...(sliceId === undefined ? {} : { action: { label: 'Open', run: () => navigate(projectHref(projectId, 'work', { slice: sliceId })) } }),
        });
      }, fail);
    },
    /** Opens Lead Chat with the findings in the message box, for the owner to send. */
    askChecks(projectId: string) {
      run(socket.call('chat.open', { kind: 'lead' }, projectId).then(async ({ sessionId }) => {
        await socket.call('chat.inbox', { op: 'askChecks', sessionId }, projectId);
        navigate(projectHref(projectId, 'lead', { chat: sessionId }));
      }));
    },
    snoozeChecks(projectId: string) {
      run(socket.call('chat.inbox', { op: 'snoozeChecks' }, projectId),
        () => socket.pushToast({ tone: 'success', title: 'Dismissed', body: 'Relay will raise this again only for new or worse findings.' }));
    },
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
