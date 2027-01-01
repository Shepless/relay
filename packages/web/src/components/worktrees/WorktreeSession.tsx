import { AgentScopeProvider } from '../agent-scope';
import type { RenderedSurface, SessionId } from '@relay-v3/contract';
import { useEffect, useState, type FormEvent, type ReactNode } from 'react';
import { useMobileBack } from '../../layouts/header-slot';
import { useCopyPath } from '../FileViewerModal';
import { openableUrl } from '../preview/preview-state';
import { ActionMenu } from '../relay/Menu';
import { OwnerSurface } from '../relay/OwnerSurface';
import { useTransport, useLastReady, useView } from '../../transport/react';
import { describeSurface } from '../../transport/error';
import { Modal } from '../../ui/modal';
import { navigate, projectHref } from '../../layouts/nav';
import { BELOW_DESKTOP, useMediaQuery } from '../../ui/use-media-query';
import { useQuickTasks } from '../QuickTaskSection';
import { useChatItems } from '../lead-chat-state';
import { Button, ButtonGroup, IconButton } from '../relay/Button';
import { Skeleton } from '../relay/Extras';
import { Input } from '../relay/Form';
import { EmptyState } from '../relay/Panel';
import { PageHeader } from '../relay/Shell';
import { StatusDot } from '../relay/Status';
import { TicketLink } from '../TicketLink';
import { PairChat } from './PairChat';
import { PairStage, useWorkspaceDiff } from './PairStage';
import { DiscardConfirm, HandToLeadModal } from './WorktreeActions';
import { handOffWords, handOverBlocker, NAME_MAX, progressOf, replyOf, targetOf, workspaceStateOf, workspaceTitle, type HandOffTarget, type Workspace } from './worktree-state';

interface SessionProps {
  readonly projectId: string;
  readonly sessionId: SessionId;
  readonly onBack: () => void;
}

/** One pairing workspace: chat beside its live diff and preview on a desktop, one tab at a time on a phone. */
export function WorktreeSession({ projectId, sessionId, onBack }: SessionProps) {
  const listing = useLastReady(useView({ name: 'worktrees', projectId }));
  if (listing === null) return <div role="status" aria-label="Loading prototype" aria-busy="true" className="flex flex-col gap-3 p-4"><Skeleton className="shimmer h-5 w-1/3" /><Skeleton className="shimmer h-5 w-1/2" /></div>;
  const workspace = listing.workspaces.find((each) => each.sessionId === sessionId);
  if (workspace === undefined || workspaceStateOf(workspace) === 'discarded') {
    return <EmptyState icon="git-branch" title="This prototype is gone" description="It was discarded. Main is unchanged." action={<Button variant="primary" onClick={onBack}>Back to prototypes</Button>} />;
  }
  return <OpenSession key={sessionId} projectId={projectId} workspace={workspace} onBack={onBack} />;
}

function OpenSession({ projectId, workspace, onBack }: { readonly projectId: string; readonly workspace: Workspace; readonly onBack: () => void }) {
  const { sessionId } = workspace;
  const socket = useTransport();
  const state = workspaceStateOf(workspace);
  const locked = state !== 'working';
  const stream = useChatItems(socket, projectId, sessionId);
  const reply = replyOf(stream.turns, stream.queued);
  const changes = useWorkspaceDiff(projectId, sessionId, `${stream.newest?.ordinal ?? 0}:${reply}`, true);
  const [dialog, setDialog] = useState<Dialog | null>(null);
  const [draft, setDraft] = useState<string | null>(null);
  const files = changes.diff?.totalFiles ?? null;
  const blocker = handOverBlocker(reply, files);
  return (
    <AgentScopeProvider kind="workspace" projectId={projectId} sessionId={sessionId}
      targetPath={changes.diff?.worktree?.path} draftToAgent={setDraft}>
      <SessionHeader files={files} projectId={projectId} workspace={workspace} ticket={<TicketLink projectId={projectId} ticket={workspace.ticket} />} locked={locked} blocker={blocker} onBack={onBack} onDialog={setDialog} />
      <div className="flex min-h-0 flex-1 flex-col">
        {state === 'handed_to_lead' && <WithLead projectId={projectId} sessionId={sessionId} />}
        {state === 'handed_off' && <HandedOff projectId={projectId} workspace={workspace} files={files} />}
        <PairStage showChat={!locked && draft !== null} files={files} changes={changes} state={state}
          chat={visible => <PairChat visible={visible} draftText={draft} onDraftTaken={() => setDraft(null)} projectId={projectId} sessionId={sessionId} locked={locked} unread={workspace.unread === true} reply={reply} stream={stream} />} />
      </div>
      {dialog !== null && <SessionDialog dialog={dialog} projectId={projectId} workspace={workspace} files={files} onClose={() => setDialog(null)} onBack={onBack} />}
    </AgentScopeProvider>
  );
}

type Dialog = 'rename' | 'handToLead' | 'discard';

/** Locked while Lead inspects it: the way back to editing, and the way to Lead. */
function WithLead({ projectId, sessionId }: { readonly projectId: string; readonly sessionId: SessionId }) {
  const socket = useTransport();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<RenderedSurface | null>(null);
  const unlock = async () => {
    setBusy(true);
    setError(null);
    try {
      await socket.call('git.workspace', { op: 'unlock', sessionId }, projectId);
    } catch (failure) {
      setError(describeSurface(failure));
    }
    setBusy(false);
  };
  return (
    <section aria-label="With Lead" className="flex shrink-0 flex-col gap-2 border-b border-hairline px-4 py-3">
      <div className="flex flex-wrap items-center gap-2">
        <p role="status" className="small min-w-0 flex-1 basis-60 text-muted-foreground">Locked while Lead inspects it. Unlock to keep editing.</p>
        <ButtonGroup>
          <Button size="sm" loading={busy} onClick={() => void unlock()}>Unlock</Button>
          <Button size="sm" variant="primary" icon="message-square" onClick={() => navigate(projectHref(projectId, 'lead'))}>Open Lead Chat</Button>
        </ButtonGroup>
      </div>
      {error !== null && <OwnerSurface variant="inline" surface={error} />}
    </section>
  );
}

interface DialogProps {
  readonly dialog: Dialog;
  readonly projectId: string;
  readonly workspace: Workspace;
  readonly files: number | null;
  readonly onClose: () => void;
  readonly onBack: () => void;
}

/** Rename saves a new title; hand over opens only once what it sends is known; discard says what it deletes. */
function SessionDialog({ dialog, projectId, workspace, files, onClose, onBack }: DialogProps) {
  const { sessionId } = workspace;
  if (dialog === 'rename') return <RenameModal projectId={projectId} workspace={workspace} onClose={onClose} />;
  if (dialog === 'discard') return <DiscardConfirm projectId={projectId} sessionId={sessionId} files={files ?? 0} onClose={onClose} onDone={onBack} />;
  if (files === null) return null;
  return <HandToLeadModal projectId={projectId} sessionId={sessionId} facts={{ branch: workspace.branch, files }} onClose={onClose} />;
}

/** The new title reaches the header and the list through the `worktrees` view. */
function RenameModal({ projectId, workspace, onClose }: Pick<DialogProps, 'projectId' | 'workspace' | 'onClose'>) {
  const socket = useTransport();
  const [name, setName] = useState(() => workspaceTitle(workspace));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<RenderedSurface | null>(null);
  const title = name.trim();
  const save = async (event: FormEvent) => {
    event.preventDefault();
    if (title === '' || busy) return;
    setBusy(true);
    setError(null);
    try {
      await socket.call('chat.update', { set: 'title', sessionId: workspace.sessionId, title }, projectId);
      onClose();
    } catch (failure) {
      setError(describeSurface(failure));
      setBusy(false);
    }
  };
  return (
    <Modal size="dialog" open onOpenChange={(next) => !next && !busy && onClose()} title="Rename prototype" description="Give this prototype a short name. Its branch stays the same.">
      <form className="flex flex-col gap-3 p-4" onSubmit={(event) => void save(event)}>
        <Input autoFocus aria-label="Name" maxLength={NAME_MAX} value={name} readOnly={busy} onChange={(event) => setName(event.target.value)} />
        {error !== null && <OwnerSurface variant="inline" surface={error} />}
        <Button type="submit" variant="primary" className="self-end" loading={busy} disabled={title === ''}>Rename</Button>
      </form>
    </Modal>
  );
}

interface HeaderProps {
  readonly files: number | null;
  readonly projectId: string;
  readonly workspace: Workspace;
  /** The backlog item the prototype was started from, as its badge. */
  readonly ticket: ReactNode;
  readonly locked: boolean;
  /** Why hand over waits, shown on its disabled button. */
  readonly blocker: string | null;
  readonly onBack: () => void;
  readonly onDialog: (dialog: Dialog) => void;
}

function SessionHeader({ files, projectId, workspace, ticket, locked, blocker, onBack, onDialog }: HeaderProps) {
  const compact = useMediaQuery(BELOW_DESKTOP);
  useMobileBack(compact ? { label: 'prototypes', onBack } : null);
  const title = workspaceTitle(workspace);
  const details = files === null ? workspace.branch : `${workspace.branch} · ${files} ${files === 1 ? 'file' : 'files'}`;
  return (
    <PageHeader
      breadcrumb={<span className="flex items-center gap-1">
        {!compact && <IconButton size="sm" icon="arrow-left" label="Back to prototypes" onClick={onBack} />}
        <button type="button" className="cursor-pointer hover:text-foreground" onClick={onBack}>Prototypes</button>
      </span>}
      title={<span className="flex min-w-0 items-center gap-1.5"><h1 title={`${title}\n${details}`} className="title m-0 truncate">{title}</h1>{ticket}</span>}
      meta={locked ? 'Read-only' : null}
      actions={locked ? null : (
        <ButtonGroup className="flex-nowrap gap-1.5">
          <Button size="sm" variant="primary" className="rounded-full" disabled={blocker !== null} title={blocker ?? undefined} onClick={() => onDialog('handToLead')}>Hand over to Lead</Button>
          <WorkspaceMenu projectId={projectId} workspace={workspace} onRename={() => onDialog('rename')} onDiscard={() => onDialog('discard')} />
        </ButtonGroup>
      )}
    />
  );
}

function WorkspaceMenu({ projectId, workspace, onRename, onDiscard }: Pick<HeaderProps, 'projectId' | 'workspace'> & { readonly onRename: () => void; readonly onDiscard: () => void }) {
  const status = useLastReady(useView({ name: 'preview', projectId, sessionId: workspace.sessionId }));
  const url = openableUrl(status?.url ?? null);
  const branch = useCopyPath(workspace.branch);
  return (
    <ActionMenu size="sm" className="rounded-full bg-edge" label="Prototype actions" items={[
      { id: 'rename', label: 'Rename prototype', onSelect: onRename },
      { id: 'copy', label: 'Copy branch', icon: branch.icon, trailing: branch.said === 'Copy failed' ? branch.said : null, onSelect: branch.copy },
      { id: 'open', label: 'Open preview in new tab', icon: 'external-link', disabled: url === null, onSelect: () => url && window.open(url, '_blank', 'noopener,noreferrer') },
      'separator',
      { id: 'discard', label: 'Discard prototype', destructive: true, onSelect: onDiscard },
    ]} />
  );
}

/** Where hand-off lands, or (while it is null) why not yet: still reading the delivery settings, or why they could not be read. */
type TargetRead = { readonly target: HandOffTarget; readonly problem: null } | { readonly target: null; readonly problem: string; readonly failure?: unknown };

/** Where hand-off lands, read once from the project's delivery settings. */
function useHandOffTarget(projectId: string, milestoneId: string | null): TargetRead {
  const socket = useTransport();
  const [read, setRead] = useState<TargetRead>({ target: null, problem: 'Reading where this lands…' });
  useEffect(() => {
    let live = true;
    socket.call('release.settings', { op: 'get' }, projectId).then(
      (settings) => live && setRead({ target: targetOf(settings, milestoneId), problem: null }),
      (failure: unknown) => live && setRead({ target: null, problem: 'Couldn’t read the delivery settings', failure }),
    );
    return () => void (live = false);
  }, [socket, projectId, milestoneId]);
  return read;
}

/** After hand-off the session is read-only; review and merge progress follows the slice it made. */
function HandedOff({ projectId, workspace, files }: { readonly projectId: string; readonly workspace: Workspace; readonly files: number | null }) {
  const landing = useHandOffTarget(projectId, workspace.milestoneId);
  const { tasks } = useQuickTasks(projectId);
  if ('failure' in landing) return <OwnerSurface variant="banner" prefix={landing.problem} failure={landing.failure} />;
  if (landing.target === null) return <p role="status" className="small border-b border-hairline px-4 py-1.5 text-muted-foreground">{landing.problem}</p>;
  const words = handOffWords(landing.target);
  const progress = progressOf(tasks?.find((task) => task.sliceId === workspace.sliceId), words);
  return (
    <section aria-label="Hand-off progress" className="flex shrink-0 flex-col gap-2 border-b border-hairline px-4 py-3">
      <h2 className="label">{progress.merged ? words.done : progress.prUrl !== null ? words.opened : 'Handed off'}</h2>
      <p className="small text-muted-foreground">{progress.merged ? 'The prototype has been cleaned up. This chat stays here to read.' : `Nothing to do. It only comes to your Inbox if Relay needs you. ${files === null ? '' : `${files} ${files === 1 ? 'file' : 'files'} sent.`}`}</p>
      {progress.prUrl !== null && <a className="small text-primary underline-offset-2 hover:underline" href={progress.prUrl} target="_blank" rel="noreferrer">Open the pull request</a>}
      <ol aria-label="Progress" className="flex flex-wrap gap-x-4 gap-y-1 text-sm">
        {progress.steps.map((step) => (
          <li key={step.label} data-state={step.state} className="flex items-center gap-1.5"><StatusDot tone={step.state === 'done' ? 'completed' : step.state === 'now' ? 'building' : 'planned'} />{step.label}</li>
        ))}
      </ol>
      <p role="status" className="small text-muted-foreground">{progress.note}</p>
    </section>
  );
}
