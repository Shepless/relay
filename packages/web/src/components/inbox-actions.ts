import type { InboxItem, RpcInput } from '@relay-v3/contract';
import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { navigate } from '../layouts/nav';
import { useTransport } from '../transport/react';
import { messageOf } from '../transport/error';
import { backAt, inboxHref, inboxRefOf, tomorrow9am } from './inbox-model';

/** Which Inbox an item lives in: a project's own, or (`projectId` null, or `host`) the host's, triaged by the server. */
export interface InboxTarget {
  readonly projectId: string | null;
  readonly host?: boolean | undefined;
}

interface ReportedRow extends InboxTarget {
  readonly item: InboxItem;
}

export type InboxButton = NonNullable<InboxItem['actions']>[number];

/** Where an item went before the server says so: into Snoozed, or off the list (dealt with, or being worked on). */
export type InboxMove = { readonly to: 'snoozed'; readonly until: number } | { readonly to: 'gone' };

const GONE: InboxMove = { to: 'gone' };

/** One occurrence of one item: a newer occurrence is listed again whatever was done to the last one. */
export const moveKey = ({ projectId }: InboxTarget, { kind, entityId, occurrence }: InboxItem): string =>
  `${projectId ?? ''}/${kind}:${entityId}@${occurrence}`;

/**
 * Each thing the owner can do with an Inbox item, in whichever project it belongs to. The item leaves the waiting list at once; a
 * refusal (it changed meanwhile) puts it back and is shown, and nothing is offered to undo.
 */
export function useInboxActions() {
  const socket = useTransport();
  const [error, setError] = useState<string | null>(null);
  const [moves, setMoves] = useState<ReadonlyMap<string, InboxMove>>(new Map());
  const undoToast = useRef<string | null>(null);
  const move = (key: string, to: InboxMove | null) => setMoves((now) => {
    const next = new Map(now);
    if (to === null) next.delete(key);
    else next.set(key, to);
    return next;
  });
  const lists = useRef(new Map<string, ReadonlySet<string>>());
  /**
   * Takes a list's waiting rows as last reported (null once it is gone). A move is only ahead of the server: once no list
   * holds its item the server has caught up, so the move is dropped and the item shows if it is ever listed again.
   */
  const report = useCallback((list: string, rows: readonly ReportedRow[] | null) => {
    if (rows === null) return void lists.current.delete(list);
    lists.current.set(list, new Set(rows.map((row) => moveKey(row, row.item))));
    const reported = [...lists.current.values()];
    setMoves((now) => {
      const ahead = [...now].filter(([key]) => reported.some((keys) => keys.has(key)));
      return ahead.length === now.size ? now : new Map(ahead);
    });
  }, []);
  /** Moves the item now, and back again if the server refuses. */
  const run = (call: () => Promise<unknown>, then?: () => void, moved?: { readonly key: string; readonly to: InboxMove }) => {
    setError(null);
    if (moved) move(moved.key, moved.to);
    call().then(then, (failure: unknown) => {
      if (moved) move(moved.key, null);
      setError(messageOf(failure));
    });
  };
  const snoozing = (target: InboxTarget, item: InboxItem, until?: number) => {
    const input = { ...(until === undefined ? { op: 'unsnooze' as const } : { op: 'snooze' as const, until }), ...inboxRefOf(item) };
    return target.host || target.projectId === null
      ? socket.call('global.inbox.triage', input)
      : socket.call('chat.inbox', input, target.projectId);
  };
  /** A project's own items are put away in its engine; a host one (only a GitHub pull-request alert may be) on the server. */
  const dismissing = (target: InboxTarget, item: InboxItem, op: 'archive' | 'unarchive') => {
    if (!target.host && target.projectId !== null) return socket.call('chat.inbox', { op, ...inboxRefOf(item) }, target.projectId);
    const kind = item.kind as Extract<RpcInput<'global.inbox.triage'>, { op: 'dismiss' }>['kind'];
    return socket.call('global.inbox.triage', { op: op === 'archive' ? 'dismiss' : 'undismiss', ...inboxRefOf(item), kind });
  };
  /** Takes back a move: the item is listed again at once, and the server is told. */
  const restore = (target: InboxTarget, item: InboxItem, call: () => Promise<unknown>) => {
    move(moveKey(target, item), null);
    run(call);
  };
  /** Undo is for the last change only, in the app's one toast stack, so no notification covers it. */
  const offerUndo = (title: string, body: string, undo: () => void) => {
    if (undoToast.current !== null) socket.dismissToast(undoToast.current);
    undoToast.current = socket.pushToast({ tone: 'success', title, body, action: { label: 'Undo', run: undo } });
  };
  const open = (target: InboxTarget, item: InboxItem) => navigate(inboxHref(target.projectId, item));
  const gone = (target: InboxTarget, item: InboxItem) => ({ key: moveKey(target, item), to: GONE });
  /** Each button that does more than open where the item is dealt with. */
  const press: Partial<Record<InboxButton['verb'], (target: InboxTarget & { readonly projectId: string }, item: InboxItem) => void>> = {
    retry(target, item) {
      const { sliceId } = item;
      // Only a build can be tried again from here: a failed run is started again where it is shown.
      if (sliceId === undefined) return open(target, item);
      run(() => socket.call('pipeline.retry', { target: 'slice', sliceId }, target.projectId), undefined, gone(target, item));
    },
    restart_preview(target, item) {
      run(() => socket.call('preview.control', { action: 'restart' }, target.projectId), undefined, gone(target, item));
    },
  };
  return {
    error,
    moves,
    report,
    open,
    act(target: InboxTarget, item: InboxItem, { verb }: InboxButton) {
      // a machine asking to join is the host's, answered where it is listed
      if (item.kind === 'worker_join' && (verb === 'approve' || verb === 'deny')) {
        const op = verb === 'approve' ? 'approveJoin' : 'denyJoin';
        return run(() => socket.call('global.workers', { op, requestId: item.entityId }), undefined, gone(target, item));
      }
      const handler = press[verb];
      if (handler && target.projectId !== null) handler({ ...target, projectId: target.projectId }, item);
      else open(target, item);
    },
    /** A card answered where it is listed; an answer cannot be taken back. */
    answered(target: InboxTarget, item: InboxItem) {
      move(moveKey(target, item), GONE);
    },
    bringBack: (target: InboxTarget, item: InboxItem) => restore(target, item, () => snoozing(target, item)),
    done(target: InboxTarget, item: InboxItem) {
      run(() => dismissing(target, item, 'archive'),
        () => offerUndo('Marked done', item.title, () => restore(target, item, () => dismissing(target, item, 'unarchive'))), gone(target, item));
    },
    snooze(target: InboxTarget, item: InboxItem) {
      const until = tomorrow9am(Date.now());
      run(() => snoozing(target, item, until), () => offerUndo('Snoozed', backAt(until), () => restore(target, item, () => snoozing(target, item))),
        { key: moveKey(target, item), to: { to: 'snoozed', until } });
    },
  };
}

export type InboxActions = ReturnType<typeof useInboxActions>;

/** Keeps `actions` in step with one list's reported waiting rows, moved ones included; null until they are read. */
export function useReportedRows({ report }: InboxActions, rows: readonly ReportedRow[] | null): void {
  const list = useId();
  useEffect(() => {
    if (rows !== null) report(list, rows);
  }, [report, list, rows]);
  useEffect(() => () => report(list, null), [report, list]);
}
