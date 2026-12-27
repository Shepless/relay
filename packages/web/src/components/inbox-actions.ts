import type { InboxItem } from '@relay-v3/contract';
import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { navigate, projectHref } from '../layouts/nav';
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

/** Where an item went before the server says so: out of To do, into Snoozed, Done or (being worked on) Agents. */
export type InboxMove =
  | { readonly to: 'snoozed'; readonly until: number }
  | { readonly to: 'done'; readonly at: number; readonly how: 'done' | 'answered'; readonly answer?: string | undefined }
  | { readonly to: 'agents' };

/** One occurrence of one item: a newer occurrence is listed again whatever was done to the last one. */
export const moveKey = ({ projectId }: InboxTarget, { kind, entityId, occurrence }: InboxItem): string =>
  `${projectId ?? ''}/${kind}:${entityId}@${occurrence}`;

/**
 * Each thing the owner can do with an Inbox item, in whichever project it belongs to. The item leaves To do at once; a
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
   * Takes a list's To do rows as last reported (null once it is gone). A move is only ahead of the server: once no list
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
  const triage = (target: InboxTarget, item: InboxItem, op: 'archive' | 'unarchive' | 'unsnooze' | 'snooze', until?: number) => {
    const input = { ...(op === 'snooze' ? { op, until: until! } : { op }), ...inboxRefOf(item) };
    return target.host || target.projectId === null
      ? socket.call('global.inbox.triage', input)
      : socket.call('chat.inbox', input, target.projectId);
  };
  /** Takes back a move: the item is listed again at once, and the server is told. */
  const restore = (target: InboxTarget, item: InboxItem, op: 'unarchive' | 'unsnooze') => {
    move(moveKey(target, item), null);
    run(() => triage(target, item, op));
  };
  /** Undo is for the last change only, in the app's one toast stack, so no notification covers it. */
  const offerUndo = (title: string, body: string, undo: () => void) => {
    if (undoToast.current !== null) socket.dismissToast(undoToast.current);
    undoToast.current = socket.pushToast({ tone: 'success', title, body, action: { label: 'Undo', run: undo } });
  };
  const open = (target: InboxTarget, item: InboxItem) => navigate(inboxHref(target.projectId, item));
  const toAgents = (target: InboxTarget, item: InboxItem) => ({ key: moveKey(target, item), to: { to: 'agents' } as const });
  /** Each button that does more than open where the item is dealt with. */
  const press: Partial<Record<InboxButton['verb'], (target: InboxTarget & { readonly projectId: string }, item: InboxItem) => void>> = {
    retry(target, item) {
      const { sliceId } = item;
      // Only a build can be tried again from here: a failed run is started again where it is shown.
      if (sliceId === undefined) return open(target, item);
      run(() => socket.call('pipeline.retry', { target: 'slice', sliceId }, target.projectId), undefined, toAgents(target, item));
    },
    restart_preview(target, item) {
      run(() => socket.call('preview.control', { action: 'restart' }, target.projectId), undefined, toAgents(target, item));
    },
    /** Starts the reviewed speed-up build the Check Health alert offers. */
    fix_checks(target, item) {
      let started: string | undefined;
      run(() => socket.call('chat.inbox', { op: 'fixChecks' }, target.projectId).then(({ sliceId }) => void (started = sliceId)), () => {
        socket.pushToast({
          tone: 'success', title: 'Speed-up build started', body: 'It is reviewed before it is merged.',
          ...(started === undefined ? {} : { action: { label: 'Open', run: () => navigate(projectHref(target.projectId, 'work', { slice: started })) } }),
        });
      }, toAgents(target, item));
    },
    /** Opens Lead Chat with the findings in the message box, for the owner to send. */
    ask_checks(target) {
      run(() => socket.call('chat.open', { kind: 'lead' }, target.projectId).then(async ({ sessionId }) => {
        await socket.call('chat.inbox', { op: 'askChecks', sessionId }, target.projectId);
        navigate(projectHref(target.projectId, 'lead', { chat: sessionId }));
      }));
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
        return run(() => socket.call('global.workers', { op, requestId: item.entityId }), undefined,
          { key: moveKey(target, item), to: { to: 'done', at: Date.now(), how: 'answered', answer: verb === 'approve' ? 'Approved' : 'Denied' } });
      }
      const handler = press[verb];
      if (handler && target.projectId !== null) handler({ ...target, projectId: target.projectId }, item);
      else open(target, item);
    },
    /** A card answered where it is listed; an answer cannot be taken back. */
    answered(target: InboxTarget, item: InboxItem, answer: string) {
      move(moveKey(target, item), { to: 'done', at: Date.now(), how: 'answered', answer });
    },
    moveBack: (target: InboxTarget, item: InboxItem) => restore(target, item, 'unarchive'),
    bringBack: (target: InboxTarget, item: InboxItem) => restore(target, item, 'unsnooze'),
    done(target: InboxTarget, item: InboxItem) {
      run(() => triage(target, item, 'archive'), () => offerUndo('Marked done', item.title, () => restore(target, item, 'unarchive')),
        { key: moveKey(target, item), to: { to: 'done', at: Date.now(), how: 'done' } });
    },
    /** Marks every dismissible item of a priority done: each project's on all its pages, and the listed host ones. */
    clear(priority: 'normal' | 'low', projectIds: Iterable<string>, hosted: readonly InboxItem[]) {
      let cleared = hosted.length;
      run(async () => {
        const [answers] = await Promise.all([
          Promise.all([...projectIds].map((projectId) => socket.call('chat.inbox', { op: 'archivePriority', priority }, projectId))),
          Promise.all(hosted.map((item) => triage({ projectId: null, host: true }, item, 'archive'))),
        ]);
        for (const { archived = 0 } of answers) cleared += archived;
      }, () => {
        if (cleared > 0) socket.pushToast({ tone: 'success', title: `Marked ${cleared} done`, body: `Every ${priority === 'low' ? 'Low' : 'Normal'} item that can be dismissed.` });
      });
    },
    snooze(target: InboxTarget, item: InboxItem) {
      const until = tomorrow9am(Date.now());
      run(() => triage(target, item, 'snooze', until), () => offerUndo('Snoozed', backAt(until), () => restore(target, item, 'unsnooze')),
        { key: moveKey(target, item), to: { to: 'snoozed', until } });
    },
  };
}

export type InboxActions = ReturnType<typeof useInboxActions>;

/** Keeps `actions` in step with one list's reported To do rows, moved ones included; null until they are read. */
export function useReportedRows({ report }: InboxActions, rows: readonly ReportedRow[] | null): void {
  const list = useId();
  useEffect(() => {
    if (rows !== null) report(list, rows);
  }, [report, list, rows]);
  useEffect(() => () => report(list, null), [report, list]);
}
