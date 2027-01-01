import { OwnerSurface } from '../relay/OwnerSurface';
import type { RpcInput, RpcOutput, RenderedSurface } from '@relay-v3/contract';
import { useEffect, useRef, useState } from 'react';
import { describeSurface, ownProblem } from '../../transport/error';
import { useTransport } from '../../transport/react';
import { BELOW_MD, useMediaQuery } from '../../ui/use-media-query';
import { Badge } from '../relay/Badge';
import { Skeleton } from '../relay/Extras';
import { Checkbox } from '../relay/Form';
import { Icon, type IconName } from '../relay/Icon';
import { FlatList, FlatListRow, StatusRow } from '../relay/Panel';
import { Sheet } from '../relay/Templates';
import { StartedCard } from './StartedCard';

type Items = RpcOutput<'external.items'>;
type Inspected = Extract<Items, { op: 'inspect' }>;
type Started = Extract<Items, { op: 'started' }>['started'];
type Destination = Extract<RpcInput<'external.items'>, { op: 'import' }>['destination'];
type Comment = Inspected['comments'][number];

const CHOICES: readonly { readonly destination: Destination; readonly icon: IconName; readonly label: string; readonly note: string }[] = [
  { destination: 'quick', icon: 'wrench', label: 'Quick task', note: 'One focused change, done start to finish.' },
  { destination: 'worktree', icon: 'git-branch', label: 'Worktree pairing', note: 'Work on it together with an agent, step by step.' },
  { destination: 'milestone', icon: 'square-kanban', label: 'Break into a Plan', note: 'Split it into smaller parts that can run side by side.' },
];
/** Reads one issue in full; GitHub being out of reach is a calm note with a retry (a saved copy answers when there is one). */
function useInspect(projectId: string, remoteId: string) {
  const socket = useTransport();
  const [detail, setDetail] = useState<Inspected | null>(null);
  const [fault, setFault] = useState<RenderedSurface | null>(null);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let current = true;
    setDetail(null);
    setFault(null);
    socket.call('external.items', { op: 'inspect', remoteId }, projectId).then(
      (answer) => { if (current) { if (answer.op === 'inspect') setDetail(answer); else if (answer.op === 'fault') setFault(describeSurface(ownProblem(answer.fault.message))); } },
      (failure: unknown) => { if (current) setFault(describeSurface(failure)); },
    );
    return () => { current = false; };
  }, [socket, projectId, remoteId, attempt]);
  return { detail, fault, retry: () => setAttempt((now) => now + 1) };
}

/**
 * Starts work from the issue. A request id is kept per destination until it succeeds, so a retry answers the work already made;
 * `busy` is a ref because two clicks can land before a re-render. Outside contributors' comments go along only when ticked.
 */
function useStart(projectId: string, remoteId: string, shared: ReadonlySet<string>, onStarted: (() => void) | undefined) {
  const socket = useTransport();
  const busy = useRef(false);
  const requests = useRef(new Map<Destination, string>());
  const [pending, setPending] = useState<Destination | null>(null);
  const [error, setError] = useState<RenderedSurface | null>(null);
  const [started, setStarted] = useState<Started | null>(null);
  const start = async (destination: Destination) => {
    if (busy.current) return;
    busy.current = true;
    setPending(destination);
    setError(null);
    try {
      const requestId = requests.current.get(destination) ?? crypto.randomUUID();
      requests.current.set(destination, requestId);
      const answer = await socket.call('external.items', { op: 'import', remoteId, requestId, destination, includeOutsiderCommentIds: [...shared] }, projectId);
      if (answer.op === 'fault') setError(describeSurface(ownProblem(answer.fault.message)));
      else if (answer.op === 'started') {
        requests.current.delete(destination);
        setStarted(answer.started);
        onStarted?.();
      }
    } catch (failure) {
      setError(describeSurface(failure));
    }
    busy.current = false;
    setPending(null);
  };
  return { start, pending, error, started };
}

function CommentCard({ comment, shared, onShare }: { readonly comment: Comment; readonly shared: boolean; readonly onShare: (shared: boolean) => void }) {
  return (
    <li className="flex min-w-0 flex-col gap-1.5 rounded-md bg-secondary px-3 py-2">
      <div className="flex min-w-0 flex-wrap items-center gap-2 text-xs text-muted-foreground">
        <span className="label truncate text-foreground">{comment.author}</span>
        {comment.team && <Badge>Team</Badge>}
        {comment.outsider && <Badge>Outside contributor</Badge>}
      </div>
      <p className="whitespace-pre-wrap wrap-anywhere">{comment.body}</p>
      {comment.outsider && <Checkbox checked={shared} onCheckedChange={onShare}>Share with the agent</Checkbox>}
    </li>
  );
}

function StartChoices({ pending, onStart }: { readonly pending: Destination | null; readonly onStart: (destination: Destination) => void }) {
  return (
    <section aria-label="Start" className="flex flex-col gap-2">
      <h4 className="relay-overline text-muted-foreground">Start</h4>
      <FlatList aria-label="Ways to start">
        {CHOICES.map((choice) => (
          <FlatListRow key={choice.destination}>
            <StatusRow icon={pending === choice.destination ? 'loader-circle' : choice.icon} title={choice.label} meta={choice.note} onClick={() => onStart(choice.destination)} />
          </FlatListRow>
        ))}
      </FlatList>
    </section>
  );
}

interface PaneProps {
  readonly projectId: string;
  readonly remoteId: string;
  /** The list's own title and link, shown until the issue is read (a ticket badge knows no link). */
  readonly title: string;
  readonly url?: string;
  readonly onClose: () => void;
  /** An issue was started: read the list again. */
  readonly onChanged?: () => void;
}

interface ContentProps {
  readonly projectId: string;
  readonly detail: Inspected | null;
  readonly fault: RenderedSurface | null;
  readonly onRetry: () => void;
  readonly onClose: () => void;
  readonly onChanged: (() => void) | undefined;
}

/** Loading, a failed read, or the issue's text and comments with the work started from it (or the ways to start). */
function IssueContent({ projectId, detail, fault, onRetry, onClose, onChanged }: ContentProps) {
  const [shared, setShared] = useState<ReadonlySet<string>>(new Set());
  const { start, pending, error, started } = useStart(projectId, detail?.row.remoteId ?? '', shared, onChanged);
  const share = (id: string, on: boolean) => setShared((now) => {
    const next = new Set(now);
    if (on) next.add(id);
    else next.delete(id);
    return next;
  });
  if (fault !== null) return <OwnerSurface variant="inline" surface={fault} onRetry={onRetry} />;
  if (detail === null) return <div role="status" aria-label="Loading issue" aria-busy="true" className="flex flex-col gap-3 p-4"><Skeleton className="shimmer h-4 w-2/3" /><Skeleton className="shimmer h-4 w-full" /></div>;
  const link = started ?? detail.link;
  return (
    <>
      {detail.body.trim() === '' ? <p className="small text-muted-foreground">No description.</p> : <p className="whitespace-pre-wrap wrap-anywhere">{detail.body}</p>}
      {detail.comments.length > 0 && (
        <ul aria-label="Comments" className="m-0 flex list-none flex-col gap-2 p-0">
          {detail.comments.map((comment) => <CommentCard key={comment.id} comment={comment} shared={shared.has(comment.id)} onShare={(on) => share(comment.id, on)} />)}
        </ul>
      )}
      {link === null ? <StartChoices pending={pending} onStart={(destination) => void start(destination)} /> : <StartedCard projectId={projectId} work={link} onOpen={onClose} />}
      {error !== null && <OwnerSurface variant="inline" surface={error} />}
    </>
  );
}

/** One issue over the list (a right sheet on a desktop, a bottom sheet on a phone), with a link to it on GitHub. */
export function IssueDetailPane({ projectId, remoteId, title, url = '', onClose, onChanged }: PaneProps) {
  const { detail, fault, retry } = useInspect(projectId, remoteId);
  const phone = useMediaQuery(BELOW_MD);
  const href = detail?.row.url ?? url;
  const open = href === '' ? undefined : <a href={href} target="_blank" rel="noreferrer" className="small inline-flex items-center gap-1 text-primary">Open on GitHub<Icon name="external-link" size={14} /></a>;
  return (
    <Sheet open onOpenChange={(next) => !next && onClose()} kind="inspector" title={detail?.row.title ?? title} wrapTitle breadcrumb={detail === null ? 'Issue' : `#${detail.row.number}`}
      actions={phone ? undefined : open} footer={phone ? open : undefined}>
      <div className="flex flex-col gap-4 px-4 pb-4 md:px-6">
        <IssueContent projectId={projectId} detail={detail} fault={fault} onRetry={retry} onClose={onClose} onChanged={onChanged} />
      </div>
    </Sheet>
  );
}
