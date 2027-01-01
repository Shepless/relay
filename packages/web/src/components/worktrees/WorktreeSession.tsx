import type { SessionId } from '@relay-v3/contract';
import { useEffect, useState, type ReactNode } from 'react';
import { useLocation } from '../../layouts/nav';
import { OwnerSurface } from '../relay/OwnerSurface';
import { useTransport, useLastReady, useView } from '../../transport/react';
import { BELOW_MD, useMediaQuery } from '../../ui/use-media-query';
import { useQuickTasks } from '../QuickTaskSection';
import { useChatItems } from '../lead-chat-state';
import { Button, ButtonGroup, IconButton } from '../relay/Button';
import { Skeleton } from '../relay/Extras';
import { EmptyState } from '../relay/Panel';
import { PageHeader } from '../relay/Shell';
import { SegmentedControl } from '../relay/SegmentedControl';
import { StatusDot } from '../relay/Status';
import { TicketLink } from '../TicketLink';
import { PairChat } from './PairChat';
import { PairDiff, PairPreview, useWorkspaceDiff } from './PairStage';
import { DiscardConfirm, HandOffModal } from './WorktreeActions';
import { handOffBlocker, handOffWords, progressOf, replyOf, targetOf, workspaceStateOf, type HandOffTarget, type Workspace } from './worktree-state';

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

interface SessionProps {
  readonly projectId: string;
  readonly sessionId: SessionId;
  readonly onBack: () => void;
}

/** One pairing workspace: chat beside its live diff and preview on a desktop, one tab at a time on a phone. */
export function WorktreeSession({ projectId, sessionId, onBack }: SessionProps) {
  const listing = useLastReady(useView({ name: 'worktrees', projectId }));
  if (listing === null) return <div role="status" aria-label="Loading worktree" aria-busy="true" className="flex flex-col gap-3 p-4"><Skeleton className="shimmer h-5 w-1/3" /><Skeleton className="shimmer h-5 w-1/2" /></div>;
  const workspace = listing.workspaces.find((each) => each.sessionId === sessionId);
  if (workspace === undefined || workspaceStateOf(workspace) === 'discarded') {
    return <EmptyState icon="git-branch" title="This worktree is gone" description="It was discarded. Main is unchanged." action={<Button variant="primary" onClick={onBack}>Back to worktrees</Button>} />;
  }
  return <OpenSession projectId={projectId} workspace={workspace} onBack={onBack} />;
}

type Pane = 'chat' | 'diff' | 'preview';
type Changes = ReturnType<typeof useWorkspaceDiff>;

function OpenSession({ projectId, workspace, onBack }: { readonly projectId: string; readonly workspace: Workspace; readonly onBack: () => void }) {
  const { sessionId } = workspace;
  const socket = useTransport();
  const locked = workspaceStateOf(workspace) === 'handed_off';
  const stream = useChatItems(socket, projectId, sessionId);
  const reply = replyOf(stream.turns, stream.queued);
  const changes = useWorkspaceDiff(projectId, sessionId, `${stream.newest?.ordinal ?? 0}:${reply}`, true);
  const landing = useHandOffTarget(projectId, workspace.milestoneId);
  const [dialog, setDialog] = useState<Dialog | null>(null);
  const files = changes.diff?.totalFiles ?? null;
  const blocker = handOffBlocker(reply, files) ?? landing.problem;
  return (
    <>
      <SessionHeader title={workspace.title} ticket={<TicketLink projectId={projectId} ticket={workspace.ticket} />} locked={locked} blocked={blocker !== null} onBack={onBack} onDialog={setDialog} />
      <div className="flex min-h-0 flex-1 flex-col">
        <SessionBanner projectId={projectId} workspace={workspace} landing={landing} blocker={blocker} files={files} />
        <Panes files={files} changes={changes} projectId={projectId} locked={locked}
          chat={<PairChat projectId={projectId} sessionId={sessionId} locked={locked} reply={reply} stream={stream} />} />
      </div>
      {dialog !== null && <SessionDialog dialog={dialog} projectId={projectId} workspace={workspace} target={landing.target} files={files} onClose={() => setDialog(null)} onBack={onBack} />}
    </>
  );
}

type Dialog = 'handOff' | 'discard';
const bannerLine = 'small border-b border-hairline px-4 py-1.5 text-muted-foreground';

interface BannerProps {
  readonly projectId: string;
  readonly workspace: Workspace;
  readonly landing: TargetRead;
  readonly blocker: string | null;
  readonly files: number | null;
}

/** Above the panes: why hand-off waits while the session is open; once handed off, its progress. */
function SessionBanner({ projectId, workspace, landing, blocker, files }: BannerProps) {
  if ('failure' in landing) return <OwnerSurface variant="banner" prefix={landing.problem} failure={landing.failure} />;
  if (workspaceStateOf(workspace) !== 'handed_off') return blocker === null ? null : <p role="status" className={bannerLine}>{blocker}</p>;
  if (landing.target === null) return <p role="status" className={bannerLine}>{landing.problem}</p>;
  return <HandedOff projectId={projectId} workspace={workspace} target={landing.target} files={files} />;
}

interface DialogProps {
  readonly dialog: Dialog;
  readonly projectId: string;
  readonly workspace: Workspace;
  readonly target: HandOffTarget | null;
  readonly files: number | null;
  readonly onClose: () => void;
  readonly onBack: () => void;
}

/** Hand-off opens only once where it lands and what it sends are known; discard says what it deletes. */
function SessionDialog({ dialog, projectId, workspace, target, files, onClose, onBack }: DialogProps) {
  const { sessionId } = workspace;
  if (dialog === 'discard') return <DiscardConfirm projectId={projectId} sessionId={sessionId} files={files ?? 0} onClose={onClose} onDone={onBack} />;
  if (target === null || files === null) return null;
  return <HandOffModal projectId={projectId} sessionId={sessionId} target={target} facts={{ branch: workspace.branch, files }} onClose={onClose} onDone={onClose} />;
}

interface HeaderProps {
  readonly title: string;
  /** The backlog item the worktree was started from, as its badge. */
  readonly ticket: ReactNode;
  readonly locked: boolean;
  readonly blocked: boolean;
  readonly onBack: () => void;
  readonly onDialog: (dialog: Dialog) => void;
}

function SessionHeader({ title, ticket, locked, blocked, onBack, onDialog }: HeaderProps) {
  return (
    <PageHeader
      title={<span className="flex min-w-0 items-center gap-1.5"><IconButton size="sm" icon="arrow-left" label="Back to worktrees" onClick={onBack} /><h1 className="title m-0 truncate">{title}</h1>{ticket}</span>}
      meta={locked ? 'Read-only' : null}
      actions={locked ? null : (
        <ButtonGroup className="flex-nowrap gap-1.5">
          <Button size="sm" variant="danger" onClick={() => onDialog('discard')}>
            <span>Discard <span className="max-md:sr-only">worktree</span></span>
          </Button>
          <Button size="sm" variant="primary" disabled={blocked} onClick={() => onDialog('handOff')}>
            <span>Hand off <span className="max-md:sr-only">to Review &amp; Merge</span></span>
          </Button>
        </ButtonGroup>
      )}
    />
  );
}

interface PanesProps {
  readonly projectId: string;
  readonly locked: boolean;
  readonly files: number | null;
  readonly changes: Changes;
  readonly chat: ReactNode;
}

/** Desktop: chat beside the diff and preview; a phone: one of the three at a time. */
function Panes({ projectId, locked, files, changes, chat }: PanesProps) {
  const phone = useMediaQuery(BELOW_MD);
  const [pane, setPane] = useState<Pane>('chat');
  const { params, settings } = useLocation();
  // On phones PairChat can only consume a position link while its pane is mounted.
  if (phone && pane !== 'chat' && !settings && params.has('at')) setPane('chat');
  const [stage, setStage] = useState<'diff' | 'preview'>('diff');
  const items = [{ value: 'chat', label: 'Chat' }, { value: 'diff', label: 'Diff', count: files ?? '' }, { value: 'preview', label: 'Preview' }];
  const view = phone ? pane : stage;
  const stagePane = (
    <section aria-label="Changes and preview" className="flex min-h-0 min-w-0 flex-1 flex-col overflow-y-auto">
      {view === 'preview' ? <PairPreview projectId={projectId} changes={changes} locked={locked} /> : <PairDiff changes={changes} locked={locked} />}
    </section>
  );
  if (phone) {
    return (
      <>
        <div className="shrink-0 px-4 py-2"><SegmentedControl aria-label="Show" items={items} value={pane} onValueChange={(value) => setPane(value as Pane)} block /></div>
        <div className="flex min-h-0 flex-1">{pane === 'chat' ? chat : stagePane}</div>
      </>
    );
  }
  return (
    <div className="flex min-h-0 flex-1 divide-x divide-hairline">
      {chat}
      <div className="flex min-h-0 min-w-0 flex-1 flex-col">
        <div className="shrink-0 px-3 py-2"><SegmentedControl aria-label="Show" size="sm" items={items.slice(1)} value={stage} onValueChange={(value) => setStage(value as 'diff' | 'preview')} /></div>
        {stagePane}
      </div>
    </div>
  );
}

/** After hand-off the session is read-only; review and merge progress follows the slice it made. */
function HandedOff({ projectId, workspace, target, files }: { readonly projectId: string; readonly workspace: Workspace; readonly target: HandOffTarget; readonly files: number | null }) {
  const { tasks } = useQuickTasks(projectId);
  const words = handOffWords(target);
  const progress = progressOf(tasks?.find((task) => task.sliceId === workspace.sliceId), words);
  return (
    <section aria-label="Hand-off progress" className="flex shrink-0 flex-col gap-2 border-b border-hairline px-4 py-3">
      <h2 className="label">{progress.merged ? words.done : progress.prUrl !== null ? words.opened : 'Handed off'}</h2>
      <p className="small text-muted-foreground">{progress.merged ? 'The worktree has been cleaned up. This chat stays here to read.' : `Nothing to do. It only comes to your Inbox if Relay needs you. ${files === null ? '' : `${files} ${files === 1 ? 'file' : 'files'} sent.`}`}</p>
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
