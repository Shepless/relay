import { OwnerSurface } from './relay/OwnerSurface';
import type { RpcInput, RpcOutput, SessionId, RenderedSurface } from '@relay-v3/contract';
import { BELOW_MD, useMediaQuery } from '../ui/use-media-query';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { navigate, projectHref } from '../layouts/nav';
import { describeSurface, ownProblem } from '../transport/error';
import { useTransport } from '../transport/react';
import { PAIRING_AGENT } from './worktrees/worktree-state';
import { Button } from './relay/Button';
import { Input, Textarea } from './relay/Form';
import { Icon, type IconName } from './relay/Icon';
import { FlatList, FlatListRow, StatusRow } from './relay/Panel';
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
const KIND_ICON: Readonly<Record<string, IconName>> = { pair: 'git-branch', pairing: 'git-branch', plan: 'square-kanban' };

/** Where a started item's work lives, so the card can open it. */
function linkedHref(projectId: string, started: Started): string | null {
  if (started.sliceId !== null) return projectHref(projectId, 'work', { slice: started.sliceId });
  if (started.sessionId !== null) return projectHref(projectId, 'work', { view: 'worktrees', worktree: started.sessionId });
  return started.milestoneId === null ? null : projectHref(projectId, 'work', { milestone: started.milestoneId });
}

/** What the agent is asked: the item's title, then its description when it has one. */
const intentOf = (detail: Detail): string => (detail.body.trim() === '' ? detail.row.title : `${detail.row.title}\n\n${detail.body}`);

/**
 * The item as one canonical slice plan (`validatePlan`): its text is the Outcome, with the item's own `#`/`##` headings
 * pushed down a level so prose can never open a section of its own; Lead splits the plan further from there.
 */
function itemPlan(detail: Detail): string {
  const body = detail.body.trim().replace(/^#{1,2}(?=[ \t])/gm, '###');
  return [
    `# ${detail.row.title}`, '', '## Outcome', detail.row.title, ...(body === '' ? [] : ['', body]), '',
    'Simpler because: the backlog item is built as written, in one slice, until the plan is split further.', '',
    '## Acceptance', '- [ ] The backlog item is done as it describes (proof: by hand | id: backlog-item-done)', '',
  ].join('\n');
}

/** The `work.act` request that starts a Quick task or a Build Plan (one slice carrying the item as its plan) from an item. */
function startInput(how: 'quick' | 'plan', base: { readonly key: WorkKey; readonly requestId: string }, detail: Detail, text: string): RpcInput<'work.act'> {
  const title = detail.row.title;
  return how === 'quick'
    ? { op: 'quick', ...base, intent: text, title }
    : { op: 'plan', ...base, milestoneTitle: title, goal: detail.body, slices: [{ title, plan: itemPlan(detail) }] };
}

/**
 * Starts work from one item. A request id is kept per way of starting until it succeeds, so a retry or a second press
 * answers the work already made instead of starting it twice; `busy` is a ref because two clicks can land before a re-render.
 */
function useStart(projectId: string, itemKey: WorkKey, detail: Detail | null, onStarted: () => void) {
  const socket = useTransport();
  const busy = useRef(false);
  const requests = useRef(new Map<How, string>());
  // `told`: the agent already heard the item, so a retry after a failed send finishes the send and nothing else.
  const pairing = useRef<{ sessionId: SessionId | null; told: boolean }>({ sessionId: null, told: false });
  const [pending, setPending] = useState<How | null>(null);
  const [error, setError] = useState<RenderedSurface | null>(null);
  const [started, setStarted] = useState<Started | null>(null);
  /** The pairing chat, opened once however often a failed start is retried; `work.act pair` makes its workspace and link together. */
  const pairingSession = async (): Promise<SessionId> => {
    const made = pairing.current;
    made.sessionId ??= (await socket.call('chat.open', { kind: 'agent', agent: PAIRING_AGENT }, projectId)).sessionId;
    return made.sessionId;
  };
  /** A start that was made: the pairing agent hears the item, and the next start of this kind is a new request. */
  const settle = async (how: How, made: Started, text: string) => {
    const chat = pairing.current;
    if (how === 'pair' && !chat.told && chat.sessionId !== null) {
      await socket.call('chat.send', { kind: 'message', sessionId: chat.sessionId, text }, projectId);
      chat.told = true;
    }
    requests.current.delete(how);
    pairing.current = { sessionId: null, told: false };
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
      if (answer.op === 'fault') setError(describeSurface(ownProblem(answer.fault.message)));
      else if (answer.op === 'started') await settle(how, answer.started, text);
    } catch (failure) {
      setError(describeSurface(failure));
    }
    busy.current = false;
    setPending(null);
  };
  return { start, pending, error, started };
}

function LinkedCard({ projectId, row, started, onOpen }: { readonly projectId: string; readonly row: BacklogRow; readonly started: Started | null; readonly onOpen: () => void }) {
  // Just started here, before the list is read again: the work is already under way.
  const progress = PROGRESS[started !== null && row.progress === 'not_started' ? 'in_progress' : row.progress];
  const href = started === null ? null : linkedHref(projectId, started);
  return (
    <section aria-label="Started as" className="flex flex-col gap-2">
      <h4 className="relay-overline text-muted-foreground">Started as</h4>
      <div className="flex min-w-0 items-center gap-2 rounded-md bg-secondary px-3 py-2">
        <Icon name={KIND_ICON[started?.kind ?? ''] ?? 'wrench'} size={14} className="text-muted-foreground" />
        <span className="label min-w-0 flex-1 truncate">{started === null ? 'Work in progress' : (KIND_LABEL[started.kind] ?? started.kind)}</span>
        <StatusBadge tone={progress.tone}>{progress.word}</StatusBadge>
      </div>
      {href !== null && <div><Button variant="primary" iconRight="chevron-right" onClick={() => { onOpen(); navigate(href); }}>Open</Button></div>}
      <p className="small text-muted-foreground">This item is already being worked on, so it is not offered to start again.</p>
    </section>
  );
}

function StartChoices({ pending, onStart }: { readonly pending: How | null; readonly onStart: (how: How) => void }) {
  return (
    <section aria-label="Start" className="flex flex-col gap-2">
      <h4 className="relay-overline text-muted-foreground">Start</h4>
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
  const [error, setError] = useState<RenderedSurface | null>(null);
  const save = async () => {
    setBusy(true);
    setError(null);
    try {
      const answer = await socket.call('work.act', { op: 'edit', key: itemKey, title: title.trim(), body, rev: detail.rev }, projectId);
      if (answer.op === 'saved') onSaved(answer.detail);
      else if (answer.op === 'fault') setError(describeSurface(ownProblem(answer.fault.code === 'conflict' ? 'This item changed since you opened it. Close it and open it again to see the latest.' : answer.fault.message)));
    } catch (failure) {
      setError(describeSurface(failure));
    }
    setBusy(false);
  };
  return (
    <form className="flex flex-col gap-3" onSubmit={(event) => { event.preventDefault(); if (!busy && title.trim() !== '') void save(); }}>
      <Input aria-label="Item title" value={title} onChange={(event) => setTitle(event.target.value)} />
      <Textarea aria-label="Item description" rows={6} value={body} onChange={(event) => setBody(event.target.value)} />
      {error !== null && <OwnerSurface variant="inline" surface={error} />}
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
  const [fault, setFault] = useState<RenderedSurface | null>(null);
  const [attempt, setAttempt] = useState(0);
  const { source, namespace, remoteId } = itemKey;
  useEffect(() => {
    let current = true;
    setDetail(null);
    setFault(null);
    socket.call('work.get', { op: 'read', key: { source, namespace, remoteId } }, projectId).then(
      (answer) => { if (current) { if (answer.op === 'read') setDetail(answer.detail); else if (answer.op === 'fault') setFault(describeSurface(ownProblem(answer.fault.message))); } },
      (failure: unknown) => { if (current) setFault(describeSurface(failure)); },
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
  /** The list's row: its progress is re-read after a start, unlike the detail read when the panel opened. */
  readonly row: BacklogRow;
  readonly detail: Detail | null;
  readonly fault: RenderedSurface | null;
  readonly editing: boolean;
  readonly started: Started | null;
  readonly pending: How | null;
  readonly error: RenderedSurface | null;
  readonly onRetry: () => void;
  readonly onStart: (how: How) => void;
  readonly onEdit: (editing: boolean) => void;
  readonly onSaved: (next: Detail) => void;
  readonly onClose: () => void;
}

/** Loading, a failed read, the edit form, or the item's text with its Start choices (or the work already started from it). */
function PanelBody({ projectId, row, detail, fault, editing, started, pending, error, onRetry, onStart, onEdit, onSaved, onClose }: BodyProps): ReactNode {
  if (fault !== null) return <OwnerSurface variant="inline" surface={fault} onRetry={onRetry} />;
  if (detail === null) return <div role="status" aria-label="Loading item" aria-busy="true" className="flex flex-col gap-3 p-4"><Skeleton className="shimmer h-4 w-2/3" /><Skeleton className="shimmer h-4 w-full" /><Skeleton className="shimmer h-4 w-1/2" /></div>;
  if (editing) return <EditForm detail={detail} itemKey={row.key} projectId={projectId} onCancel={() => onEdit(false)} onSaved={onSaved} />;
  const linked = started !== null || row.progress !== 'not_started';
  return (
    <>
      {detail.body.trim() === '' ? <p className="small text-muted-foreground">No description.</p> : <p className="whitespace-pre-wrap wrap-anywhere">{detail.body}</p>}
      {linked ? <LinkedCard projectId={projectId} row={row} started={started} onOpen={onClose} /> : <StartChoices pending={pending} onStart={onStart} />}
      {error !== null && <OwnerSurface variant="inline" surface={error} />}
    </>
  );
}

export function WorkItemPanel({ projectId, row, canEdit, onClose, onChanged }: PanelProps) {
  const { detail, setDetail, fault, retry } = useDetail(projectId, row.key);
  const [editing, setEditing] = useState(false);
  const { start, pending, error, started } = useStart(projectId, row.key, detail, onChanged);
  const phone = useMediaQuery(BELOW_MD);
  const shown = detail?.row ?? row;
  // The bottom sheet's head carries no actions, so on a phone Edit sits in its footer.
  const edit = canEdit && detail !== null && !editing ? <Button variant="ghost" size="sm" icon="pen-line" onClick={() => setEditing(true)}>Edit</Button> : undefined;
  const body = (
    <PanelBody projectId={projectId} row={row} detail={detail} fault={fault} editing={editing} started={started} pending={pending} error={error}
      onRetry={retry} onStart={(how) => void start(how)} onEdit={setEditing} onSaved={(next) => { setDetail(next); setEditing(false); onChanged(); }} onClose={onClose} />
  );
  return (
    <Sheet open onOpenChange={(open) => !open && onClose()} kind="inspector" title={shown.title} wrapTitle breadcrumb={`${shown.key.remoteId} · ${shown.key.source}`}
      actions={phone ? undefined : edit} footer={phone ? edit : undefined}>
      <div className="flex flex-col gap-4 px-4 pb-4 md:px-6">{body}</div>
    </Sheet>
  );
}
