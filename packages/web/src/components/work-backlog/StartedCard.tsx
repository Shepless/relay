// The work an issue was already started into, with where it stands now. A link names its work only by ids, so what kind of
// work it is comes from which id is set, and its status from that kind's own live view (only that one is read).
import { sliceStatusOf, type MilestoneId, type SessionId, type SliceId } from '@relay-v3/contract';
import { navigate, projectHref } from '../../layouts/nav';
import { useLastReady, useView } from '../../transport/react';
import { useQuickTasks } from '../QuickTaskSection';
import { workspaceStateOf, type Workspace } from '../worktrees/worktree-state';
import { Button } from '../relay/Button';
import { Skeleton } from '../relay/Extras';
import { Icon, type IconName } from '../relay/Icon';
import { MILESTONE_STATUS_TONE, SliceStatusBadge, StatusBadge, type StatusTone } from '../relay/Status';

interface LinkedWork {
  readonly sliceId: SliceId | null;
  readonly sessionId: SessionId | null;
  readonly milestoneId: MilestoneId | null;
}

type Kind = { readonly kind: 'milestone'; readonly id: MilestoneId } | { readonly kind: 'worktree'; readonly id: SessionId } | { readonly kind: 'quick'; readonly id: SliceId };

/**
 * A plan's milestone first (its Lead chat is a session too), then a pairing workspace (a handed-off one also holds the
 * slice it made), then a quick task.
 */
function kindOf(work: LinkedWork): Kind | null {
  if (work.milestoneId !== null) return { kind: 'milestone', id: work.milestoneId };
  if (work.sessionId !== null) return { kind: 'worktree', id: work.sessionId };
  return work.sliceId === null ? null : { kind: 'quick', id: work.sliceId };
}

const SHOWN: Readonly<Record<Kind['kind'], { readonly label: string; readonly icon: IconName }>> = {
  milestone: { label: 'Build plan', icon: 'square-kanban' },
  worktree: { label: 'Worktree pairing', icon: 'git-branch' },
  quick: { label: 'Quick task', icon: 'wrench' },
};

const WORKSPACE_STATE: Readonly<Record<Workspace['state'], { readonly word: string; readonly tone: StatusTone }>> = {
  working: { word: 'Working', tone: 'building' },
  handed_to_lead: { word: 'With Lead', tone: 'review' },
  handed_off: { word: 'Handed off', tone: 'review' },
  discarded: { word: 'Discarded', tone: 'archived' },
};

const hrefOf = (projectId: string, work: Kind): string =>
  work.kind === 'milestone' ? projectHref(projectId, 'work', { milestone: work.id })
    : work.kind === 'worktree' ? projectHref(projectId, 'work', { view: 'worktrees', worktree: work.id })
      : projectHref(projectId, 'work', { slice: work.id });

const Loading = () => <span role="status" aria-label="Loading status" aria-busy="true"><Skeleton className="h-5 w-16" /></span>;

function QuickStatus({ projectId, sliceId }: { readonly projectId: string; readonly sliceId: SliceId }) {
  const { tasks } = useQuickTasks(projectId);
  if (tasks === null) return <Loading />;
  const task = tasks.find((each) => each.sliceId === sliceId);
  return task === undefined ? null : <SliceStatusBadge status={sliceStatusOf(task)} />;
}

function MilestoneStatus({ projectId, milestoneId }: { readonly projectId: string; readonly milestoneId: MilestoneId }) {
  const plan = useLastReady(useView({ name: 'plan', projectId }));
  if (plan === null) return <Loading />;
  const milestone = plan.milestones.find((each) => each.milestoneId === milestoneId);
  if (milestone === undefined) return null;
  const { word, tone } = MILESTONE_STATUS_TONE[milestone.status];
  return <StatusBadge tone={tone}>{word}</StatusBadge>;
}

function WorktreeStatus({ projectId, sessionId }: { readonly projectId: string; readonly sessionId: SessionId }) {
  const listing = useLastReady(useView({ name: 'worktrees', projectId }));
  if (listing === null) return <Loading />;
  const workspace = listing.workspaces.find((each) => each.sessionId === sessionId);
  if (workspace === undefined) return null;
  const { word, tone } = WORKSPACE_STATE[workspaceStateOf(workspace)];
  return <StatusBadge tone={tone}>{word}</StatusBadge>;
}

function LiveStatus({ projectId, work }: { readonly projectId: string; readonly work: Kind }) {
  if (work.kind === 'milestone') return <MilestoneStatus projectId={projectId} milestoneId={work.id} />;
  if (work.kind === 'worktree') return <WorktreeStatus projectId={projectId} sessionId={work.id} />;
  return <QuickStatus projectId={projectId} sliceId={work.id} />;
}

/** `Started as` with the work's kind, its live status and the way to it; the issue is not offered to start again. */
export function StartedCard({ projectId, work, onOpen }: { readonly projectId: string; readonly work: LinkedWork; readonly onOpen: () => void }) {
  const found = kindOf(work);
  const shown = found === null ? { label: 'Work in progress', icon: 'circle-play' as const } : SHOWN[found.kind];
  return (
    <section aria-label="Started as" className="flex flex-col gap-2">
      <h4 className="relay-overline text-muted-foreground">Started as</h4>
      <div className="flex min-w-0 items-center gap-2 rounded-md bg-secondary px-3 py-2">
        <Icon name={shown.icon} size={14} className="text-muted-foreground" />
        <span className="label min-w-0 flex-1 truncate">{shown.label}</span>
        {found !== null && <LiveStatus projectId={projectId} work={found} />}
      </div>
      {found !== null && <div><Button variant="primary" iconRight="chevron-right" onClick={() => { onOpen(); navigate(hrefOf(projectId, found)); }}>Open</Button></div>}
      <p className="small text-muted-foreground">This issue is already being worked on, so it is not offered to start again.</p>
    </section>
  );
}
