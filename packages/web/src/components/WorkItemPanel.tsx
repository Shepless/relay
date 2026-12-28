import type { RpcInput, RpcOutput, SessionId } from '@relay-v3/contract';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { navigate, projectHref } from '../layouts/nav';
import { messageOf } from '../transport/error';
import { useTransport } from '../transport/react';
import { PAIRING_AGENT } from './worktrees/worktree-state';
import { Button } from './relay/Button';
import { Input, Textarea } from './relay/Form';
import { Icon, type IconName } from './relay/Icon';
import { EmptyState, FlatList, FlatListRow, StatusRow } from './relay/Panel';
import { Skeleton } from './relay/Extras';
import { Sheet } from './relay/Templates';
import { StatusBadge, type StatusTone } from './relay/Status';

type Detail = Extract<RpcOutput<'work.get'>, { op: 'read' }>['detail'];
type Started = Extract<RpcOutput<'work.act'>, { op: 'started' }>['started'];
export type BacklogRow = Extract<RpcOutput<'work.get'>, { op: 'list' }>['rows'][number];
type WorkKey = BacklogRow['key'];
type How = 'quick' | 'pair' | 'plan';

const CHOICES: readonly { readonly how: How; readonly icon: IconName; readonly label: string; readonly note: string }[] = [
  { how: 'quick', icon: 'wrench', label: 'Quick task', note: 'One focused change, done start to finish.' },
  { how: 'pair', icon: 'git-branch', label: 'Worktree pairing', note: 'Work on it together with an agent, step by step.' },
  { how: 'plan', icon: 'square-kanban', label: 'Break into a Plan', note: 'Split it into smaller parts that can run side by side.' },
];
/** How far an item's started work has come, in the one tone and word every row and card uses. */
export const PROGRESS: Readonly<Record<BacklogRow['progress'], { readonly tone: StatusTone; readonly word: string }>> = {
  not_started: { tone: 'planned', word: 'Not started' },
  in_progress: { tone: 'building', word: 'In progress' },
  done: { tone: 'completed', word: 'Done' },
};
const KIND_LABEL: Readonly<Record<string, string>> = { quick: 'Quick task', pair: 'Worktree pairing', pairing: 'Worktree pairing', plan: 'Build plan' };

/** Where a started item's work lives, so the card can open it. */
function linkedHref(projectId: string, started: Started): string | null {
  if (started.sliceId !== null) return projectHref(projectId, 'work', { slice: started.sliceId });
  if (started.sessionId !== null) return projectHref(projectId, 'work', { view: 'worktrees', worktree: started.sessionId });
  return started.milestoneId === null ? null : projectHref(projectId, 'work', { milestone: started.milestoneId });
}

/** What the agent is asked: the item's title, then its description when it has one. */
const intentOf = (detail: Detail): string => (detail.body.trim() === '' ? detail.row.title : `${detail.row.title}\n\n${detail.body}`);

/** The `work.act` request that starts a Quick task or a Build Plan (one slice carrying the item's text) from an item. */
function startInput(how: 'quick' | 'plan', base: { readonly key: WorkKey; readonly requestId: string }, detail: Detail, text: string): RpcInput<'work.act'> {
  const title = detail.row.title;
  return how === 'quick'
    ? { op: 'quick', ...base, intent: text, title }
    : { op: 'plan', ...base, milestoneTitle: title, goal: detail.body, slices: [{ title, plan: text }] };
}

/**
 * Starts work from one item. A request id is kept per way of starting until it succeeds, so a retry or a second press
 * answers the work already made instead of starting it twice; `busy` is a ref because two clicks can land before a re-render.
 */
function useStart(projectId: string, itemKey: WorkKey, detail: Detail | null, onStarted: () => void) {
  const socket = useTransport();
  const busy = useRef(false);
  const requests = useRef(new Map<How, string>());
  const pairing = useRef<{ sessionId: SessionId | null; workspace: boolean }>({ sessionId: null, workspace: false });
  const [pending, setPending] = useState<How | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [started, setStarted] = useState<Started | null>(null);
  /** The pairing chat and its own copy of the project, each made once however often a failed start is retried. */
  const pairingSession = async (): Promise<SessionId> => {
    const made = pairing.current;
    made.sessionId ??= (await socket.call('chat.open', { kind: 'agent', agent: PAIRING_AGENT }, projectId)).sessionId;
    if (!made.workspace) {
      await socket.call('git.workspace', { op: 'start', sessionId: made.sessionId }, projectId);
      made.workspace = true;
    }
    return made.sessionId;
  };
  /** A start that was made: the pairing agent hears the item, and the next start of this kind is a new request. */
  const settle = async (how: How, made: Started, text: string) => {
    const { sessionId } = pairing.current;
    if (how === 'pair' && !made.repeated && sessionId !== null) await socket.call('chat.send', { kind: 'message', sessionId, text }, projectId);
    requests.current.delete(how);
    pairing.current = { sessionId: null, workspace: false };
    setStarted(made);
    onStarted();
  };
  const start = async (how: How) => {
    if (busy.current || detail === null) return;
    busy.current = true;
    setPending(how);
    setError(null);
    try {
      const requestId = requests.current.get(how) ?? crypto.randomUUID();
      requests.current.set(how, requestId);
      const text = intentOf(detail);
      const base = { key: itemKey, requestId };
      const input = how === 'pair' ? { op: 'pair' as const, ...base, sessionId: await pairingSession() } : startInput(how, base, detail, text);
      const answer = await socket.call('work.act', input, projectId);
      if (answer.op === 'fault') setError(answer.fault.message);
      else if (answer.op === 'started') await settle(how, answer.started, text);
    } catch (failure) {
      setError(messageOf(failure));
    }
    busy.current = false;
    setPending(null);
  };
  return { start, pending, error, started };
}

function LinkedCard({ projectId, row, started }: { readonly projectId: string; readonly row: BacklogRow; readonly started: Started | null }) {
  const progress = PROGRESS[row.progress];
  const href = started === null ? null : linkedHref(projectId, started);
  return (
    <section aria-label="Started as" className="flex flex-col gap-2">
      <h4 className="overline">Started as</h4>
      <div className="flex min-w-0 items-center gap-2 rounded-md bg-secondary px-3 py-2">
        <Icon name={started?.kind === 'plan' ? 'square-kanban' : 'wrench'} size={14} className="text-muted-foreground" />
        <span className="label min-w-0 flex-1 truncate">{started === null ? 'Work in progress' : (KIND_LABEL[started.kind] ?? started.kind)}</span>
        <StatusBadge tone={progress.tone}>{progress.word}</StatusBadge>
      </div>
      {href !== null && <div><Button variant="primary" iconRight="chevron-right" onClick={() => navigate(href)}>Open</Button></div>}
      <p className="small text-muted-foreground">This item is already being worked on, so it is not offered to start again.</p>
    </section>
  );
}

function StartChoices({ pending, onStart }: { readonly pending: How | null; readonly onStart: (how: How) => void }) {
  return (
    <section aria-label="Start" className="flex flex-col gap-2">
      <h4 className="overline">Start</h4>
      <FlatList aria-label="Ways to start">
        {CHOICES.map((choice) => (
          <FlatListRow key={choice.how}>
            <StatusRow icon={pending === choice.how ? 'loader-circle' : choice.icon} title={choice.label} meta={choice.note} onClick={() => onStart(choice.how)} />
          </FlatListRow>
        ))}
      </FlatList>
    </section>
  );
}

function EditForm({ detail, onSaved, onCancel, itemKey, projectId }: { readonly detail: Detail; readonly itemKey: WorkKey; readonly projectId: string; readonly onSaved: (next: Detail) => void; readonly onCancel: () => void }) {
  const socket = useTransport();
  const [title, setTitle] = useState(detail.row.title);
  const [body, setBody] = useState(detail.body);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const save = async () => {
    setBusy(true);
    setError(null);
    try {
      const answer = await socket.call('work.act', { op: 'edit', key: itemKey, title: title.trim(), body, rev: detail.rev }, projectId);
      if (answer.op === 'saved') onSaved(answer.detail);
      else if (answer.op === 'fault') setError(answer.fault.code === 'conflict' ? 'This item changed since you opened it. Close it and open it again to see the latest.' : answer.fault.message);
    } catch (failure) {
      setError(messageOf(failure));
    }
    setBusy(false);
  };
  return (
    <form className="flex flex-col gap-3" onSubmit={(event) => { event.preventDefault(); if (!busy && title.trim() !== '') void save(); }}>
      <Input aria-label="Item title" value={title} onChange={(event) => setTitle(event.target.value)} />
      <Textarea aria-label="Item description" rows={6} value={body} onChange={(event) => setBody(event.target.value)} />
      {error !== null && <p role="alert" className="small text-destructive">{error}</p>}
      <div className="flex gap-2">
        <Button type="submit" variant="primary" loading={busy} disabled={title.trim() === ''}>Save</Button>
        <Button variant="ghost" disabled={busy} onClick={onCancel}>Cancel</Button>
      </div>
    </form>
  );
}

/** Reads one item in full; a failure (or a source that answers with a fault) is a calm note with a retry. */
function useDetail(projectId: string, itemKey: WorkKey) {
  const socket = useTransport();
  const [detail, setDetail] = useState<Detail | null>(null);
  const [fault, setFault] = useState<{ readonly message: string } | null>(null);
  const [attempt, setAttempt] = useState(0);
  const { source, namespace, remoteId } = itemKey;
  useEffect(() => {
    let current = true;
    setDetail(null);
    setFault(null);
    socket.call('work.get', { op: 'read', key: { source, namespace, remoteId } }, projectId).then(
      (answer) => { if (current) { if (answer.op === 'read') setDetail(answer.detail); else if (answer.op === 'fault') setFault(answer.fault); } },
      (failure: unknown) => { if (current) setFault({ message: messageOf(failure) }); },
    );
    return () => { current = false; };
  }, [socket, projectId, source, namespace, remoteId, attempt]);
  return { detail, setDetail, fault, retry: () => setAttempt((now) => now + 1) };
}

interface PanelProps {
  readonly projectId: string;
  readonly row: BacklogRow;
  readonly canEdit: boolean;
  readonly onClose: () => void;
  /** The list changed (an edit or a start): read it again. */
  readonly onChanged: () => void;
}

/** The preview of one backlog item: its text, how to start work from it (or the work already started), and edit when the source allows. */
interface BodyProps {
  readonly projectId: string;
  readonly row: BacklogRow;
  readonly shown: BacklogRow;
  readonly detail: Detail | null;
  readonly fault: { readonly message: string } | null;
  readonly editing: boolean;
  readonly started: Started | null;
  readonly pending: How | null;
  readonly error: string | null;
  readonly onRetry: () => void;
  readonly onStart: (how: How) => void;
  readonly onEdit: (editing: boolean) => void;
  readonly onSaved: (next: Detail) => void;
}

/** Loading, a failed read, the edit form, or the item's text with its Start choices (or the work already started from it). */
function PanelBody({ projectId, row, shown, detail, fault, editing, started, pending, error, onRetry, onStart, onEdit, onSaved }: BodyProps): ReactNode {
  if (fault !== null) return <EmptyState size="panel" tone="error" description={fault.message} action={<Button size="sm" onClick={onRetry}>Try again</Button>} />;
  if (detail === null) return <div role="status" aria-label="Loading item" aria-busy="true" className="flex flex-col gap-3 p-4"><Skeleton className="shimmer h-4 w-2/3" /><Skeleton className="shimmer h-4 w-full" /><Skeleton className="shimmer h-4 w-1/2" /></div>;
  if (editing) return <EditForm detail={detail} itemKey={row.key} projectId={projectId} onCancel={() => onEdit(false)} onSaved={onSaved} />;
  const linked = started !== null || shown.progress !== 'not_started';
  return (
    <>
      {detail.body.trim() === '' ? <p className="small text-muted-foreground">No description.</p> : <p className="whitespace-pre-wrap wrap-anywhere">{detail.body}</p>}
      {linked ? <LinkedCard projectId={projectId} row={shown} started={started} /> : <StartChoices pending={pending} onStart={onStart} />}
      {error !== null && <p role="alert" className="small text-destructive">{error}</p>}
    </>
  );
}

export function WorkItemPanel({ projectId, row, canEdit, onClose, onChanged }: PanelProps) {
  const { detail, setDetail, fault, retry } = useDetail(projectId, row.key);
  const [editing, setEditing] = useState(false);
  const { start, pending, error, started } = useStart(projectId, row.key, detail, onChanged);
  const shown = detail?.row ?? row;
  const body = (
    <PanelBody projectId={projectId} row={row} shown={shown} detail={detail} fault={fault} editing={editing} started={started} pending={pending} error={error}
      onRetry={retry} onStart={(how) => void start(how)} onEdit={setEditing} onSaved={(next) => { setDetail(next); setEditing(false); onChanged(); }} />
  );
  return (
    <Sheet open onOpenChange={(open) => !open && onClose()} kind="inspector" title={shown.title} wrapTitle breadcrumb={`${shown.key.remoteId} · ${shown.key.source}`}
      actions={canEdit && detail !== null && !editing ? <Button variant="ghost" size="sm" icon="pen-line" onClick={() => setEditing(true)}>Edit</Button> : undefined}>
      <div className="flex flex-col gap-4 px-4 pb-4 md:px-6">{body}</div>
    </Sheet>
  );
}
