import { type RenderedSurface, GITHUB_ALERT_KINDS, inboxSenderOf, type SliceId, type GlobalInbox, type InboxItem, type RpcInput, type RpcOutput } from '@relay-v3/contract';
import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { navigate, openSettings, projectHref } from '../layouts/nav';
import { plainTitle } from './display-subject';
import { enqueueLeadDraftHandoff } from './lead-draft-handoff';
import { useTransport, useView } from '../transport/react';
import { useStore } from '../transport/store';
import { describeSurface } from '../transport/error';
import { RpcFailure } from '../transport/rpc';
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

type ReactAction = RpcInput<'external.react'>['action'];
type AlertKind = RpcInput<'external.react'>['alertKind'];

/** What a GitHub pull-request alert can be handed to, in the order its buttons are shown. */
export const GITHUB_REACTIONS: readonly { readonly action: ReactAction; readonly label: string }[] = [
  { action: 'quick', label: 'Fix in Quick task' },
  { action: 'worktree', label: 'Open in Prototype' },
  { action: 'lead', label: 'Ask Lead' },
];

type Started = Extract<RpcOutput<'external.react'>, { op: 'started' }>['started'];

/** Where the work a reaction started is opened: its quick task, its pairing workspace, or the Lead chat it began. */
function reactionHref(projectId: string, action: ReactAction, { sliceId, sessionId }: Started): string | null {
  if (action === 'quick') return sliceId === null ? null : projectHref(projectId, 'work', { slice: sliceId });
  if (sessionId === null) return null;
  return action === 'worktree' ? projectHref(projectId, 'work', { view: 'worktrees', worktree: sessionId }) : projectHref(projectId, 'lead', { chat: sessionId });
}

const isAlertKind = (kind: string): kind is AlertKind => (GITHUB_ALERT_KINDS as readonly string[]).includes(kind);

/** The pull request a host alert is about (its entity is `<project>#<number>`), or null for any other item. */
export function pullOfAlert(item: InboxItem): { readonly prNumber: number; readonly alertKind: AlertKind } | null {
  const prNumber = Number(item.entityId.slice(item.entityId.lastIndexOf('#') + 1));
  return isAlertKind(item.kind) && Number.isSafeInteger(prNumber) && prNumber > 0 ? { prNumber, alertKind: item.kind } : null;
}

/** One occurrence of one item: a newer occurrence is listed again whatever was done to the last one. */
export const moveKey = ({ projectId }: InboxTarget, { kind, entityId, occurrence }: InboxItem): string =>
  `${projectId ?? ''}/${kind}:${entityId}@${occurrence}`;

export const refreshMessages = {
  reading: 'Reading the Inbox…', waiting: 'Waiting for the next GitHub check.',
  updated: 'This alert has been updated.', gone: 'This alert is no longer in the Inbox.',
};

interface StaleAlert extends ReportedRow {
  readonly message: string;
  readonly state: 'stale' | 'reading' | 'waiting' | 'failed';
}

export function refreshedAlert(inbox: GlobalInbox, { projectId, item }: ReportedRow) {
  if (!inbox.host) return 'failed';
  const next = inbox.host.items.find(entry => entry.projectId === projectId &&
    entry.item.kind === item.kind && entry.item.entityId === item.entityId);
  if (!next) return 'gone';
  return next.item.occurrence === item.occurrence ? 'waiting' : 'updated';
}

function reconcileAlerts(
  alerts: ReadonlyMap<string, StaleAlert>,
  inbox: GlobalInbox | null,
  notify: (title: string, result: 'updated' | 'gone') => void,
) {
  let next: Map<string, StaleAlert> | undefined;
  for (const [key, alert] of alerts) {
    const result = inbox ? refreshedAlert(inbox, alert) : 'failed';
    if (result === 'updated' || result === 'gone') {
      (next ??= new Map(alerts)).delete(key);
      notify(alert.item.title, result);
    } else if (alert.state !== 'stale' && alert.state !== 'failed' && alert.state !== result) {
      (next ??= new Map(alerts)).set(key, { ...alert, state: result });
    }
  }
  return next;
}

/**
 * Each thing the owner can do with an Inbox item, in whichever project it belongs to. The item leaves the waiting list at once; a
 * refusal (it changed meanwhile) puts it back and is shown, and nothing is offered to undo.
 */
export function useInboxActions(onNavigate?: () => void, onOpenSlice?: (projectId: string, sliceId: SliceId) => void) {
  const socket = useTransport();
  const [alerts, setAlerts] = useState<ReadonlyMap<string, StaleAlert>>(new Map());
  const inbox = useView({ name: 'globalInbox' });
  const connected = useStore(socket.connection, status => status === 'open');
  // A resubscription can return the same revision. Only a new entry answers Refresh.
  const readingFrom = useRef<typeof inbox | null>(null);
  useEffect(() => {
    if (!alerts.size || (connected && (inbox.status === 'loading' || inbox === readingFrom.current))) return;
    readingFrom.current = null;
    const snapshot = connected && inbox.status === 'ready' ? inbox.value : null;
    const next = reconcileAlerts(alerts, snapshot, (title, result) => {
      socket.pushToast({ tone: 'info', title, body: refreshMessages[result] });
    });
    if (next) setAlerts(next);
  }, [alerts, inbox, connected, socket]);
  const [error, setError] = useState<RenderedSurface | null>(null);
  /** The reaction being sent, as `<item>:<action>`, so its button shows busy and a second press waits. */
  const [reacting, setReacting] = useState<string | null>(null);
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
      setError(describeSurface(failure));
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
  // Build Settings over the page left after the mobile sheet closes.
  const openDestination = (href: string | (() => string)) => {
    onNavigate?.();
    navigate(typeof href === 'string' ? href : href());
  };
  const open = (target: InboxTarget, item: InboxItem) => {
    if (item.kind === 'slice' && item.sliceId && target.projectId && onOpenSlice) {
      return onOpenSlice(target.projectId, item.sliceId);
    }
    openDestination(() => inboxHref(target.projectId, item));
  };
  const gone = (target: InboxTarget, item: InboxItem) => ({ key: moveKey(target, item), to: GONE });
  /** Each button that does more than open where the item is dealt with. */
  const press: Partial<Record<InboxButton['verb'], (target: InboxTarget & { readonly projectId: string }, item: InboxItem, button: InboxButton) => void>> = {
    ask_lead({ projectId }, item) {
      onNavigate?.();
      enqueueLeadDraftHandoff(projectId, `Please help me unblock the build “${plainTitle(item.title)}”.\n${item.subtitle}`);
    },
    open_settings(target, item, { section }) {
      if (!section) return open(target, item);
      onNavigate?.();
      openSettings(section);
    },
    retry(target, item) {
      const { sliceId } = item;
      // Only a build can be tried again from here: a failed run is started again where it is shown.
      if (sliceId === undefined) return open(target, item);
      run(() => socket.call('pipeline.retry', { target: 'slice', sliceId }, target.projectId),
        () => socket.pushToast({ tone: 'info', title: `Retrying "${item.title}"`, body: '' }), gone(target, item));
    },
    restart_preview(target, item) {
      run(() => socket.call('preview.control', { action: 'restart' }, target.projectId),
        () => socket.pushToast({ tone: 'info', title: 'Restarting preview…', body: '' }), gone(target, item));
    },
  };
  /**
   * Hands a GitHub alert to a Quick task, a pairing workspace or Lead. The request id names this occurrence and action, so
   * a repeat press answers the start already made; no outside contributor's comment goes along. Once work has started the
   * alert is dismissed on the host (so it stays gone after a reload) and the work it started is opened; GitHub's refusal
   * (the alert changed) is shown with the item kept.
   */
  const react = (target: InboxTarget, item: InboxItem, action: ReactAction) => {
    const pull = pullOfAlert(item);
    const { projectId } = target;
    if (pull === null || projectId === null || reacting !== null) return;
    const key = `${moveKey(target, item)}:${action}`;
    setError(null);
    setReacting(key);
    socket.call('external.react', { ...pull, requestId: key, fingerprint: item.occurrence, action, includeOutsiderCommentIds: [] }, projectId).then(
      (answer) => {
        if (answer.op === 'fault') {
          if (answer.fault.code !== 'conflict') return setError(describeSurface(answer.fault.message));
          return setAlerts(now => new Map(now).set(moveKey(target, item), { projectId, item, state: 'stale', message: answer.fault.message }));
        }
        move(moveKey(target, item), GONE);
        dismissing(target, item, 'archive').catch((failure: unknown) => {
          // a conflict means the alert was already cleared (a newer occurrence, or dismissed elsewhere): nothing is lost
          if (!(failure instanceof RpcFailure && failure.code === 'conflict')) setError(describeSurface(failure));
        });
        const href = reactionHref(projectId, action, answer.started);
        if (href !== null) openDestination(href);
      },
      (failure: unknown) => setError(describeSurface(failure)),
    ).finally(() => setReacting(null));
  };
  return {
    error,
    reacting,
    recovery(target: InboxTarget, item: InboxItem) {
      const key = moveKey(target, item);
      const alert = alerts.get(key);
      if (!alert) return null;
      return { ...alert, refresh() {
        readingFrom.current = inbox;
        setAlerts(now => new Map(now).set(key, { ...alert, state: 'reading' }));
        socket.refreshView({ name: 'globalInbox' });
      } };
    },
    react,
    moves,
    report,
    openDestination,
    open,
    act(target: InboxTarget, item: InboxItem, button: InboxButton) {
      const { verb } = button;
      // a machine asking to join is the host's, answered where it is listed
      if (item.kind === 'worker_join' && (verb === 'approve' || verb === 'deny')) {
        const op = verb === 'approve' ? 'approveJoin' : 'denyJoin';
        return run(() => socket.call('global.workers', { op, requestId: item.entityId }), undefined, gone(target, item));
      }
      const handler = press[verb];
      if (handler && target.projectId !== null) handler({ ...target, projectId: target.projectId }, item, button);
      else open(target, item);
    },
    /** A card answered where it is listed; an answer cannot be taken back. */
    answered(target: InboxTarget, item: InboxItem, answerSummary: string) {
      move(moveKey(target, item), GONE);
      socket.pushToast({
        tone: 'success', title: `Sent to ${inboxSenderOf(item).label}`, body: answerSummary,
        ...(item.sessionId === undefined ? {} : { action: { label: 'Open chat', run: () => open(target, item) } }),
      });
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
