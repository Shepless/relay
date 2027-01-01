import type { SessionId } from '@relay-v3/contract';
import { useLastReady, useRetryView, useView } from '../../transport/react';
import { useQuickTasks } from '../QuickTaskSection';
import { OwnerSurface } from '../relay/OwnerSurface';
import { Button } from '../relay/Button';
import { Skeleton } from '../relay/Extras';
import { EmptyState, FlatGroup, FlatList, FlatListRow, StatusRow } from '../relay/Panel';
import { StatusBadge } from '../relay/Status';
import { TicketLink } from '../TicketLink';
import { groupWorkspaces, workspaceStateOf, type Workspace } from './worktree-state';

interface ListProps {
  readonly projectId: string;
  readonly onOpen: (sessionId: SessionId) => void;
  readonly onNew: () => void;
}

/** Every prototype of the project: open ones (also those with Lead), those handed off to review, and the merged. */
export function WorktreeList({ projectId, onOpen, onNew }: ListProps) {
  const ref = { name: 'worktrees', projectId } as const;
  const entry = useView(ref);
  const retry = useRetryView(ref);
  const listing = useLastReady(entry);
  const { tasks } = useQuickTasks(projectId);
  if (listing === null) {
    return entry.status === 'error'
      ? <OwnerSurface prefix="Couldn’t load prototypes" failure={entry.message} onRetry={retry} />
      : <div role="status" aria-label="Loading prototypes" aria-busy="true" className="flex flex-col gap-3 p-4"><Skeleton className="shimmer h-5 w-2/5" /><Skeleton className="shimmer h-5 w-1/2" /><Skeleton className="shimmer h-5 w-1/3" /></div>;
  }
  const groups = groupWorkspaces(listing.workspaces.filter((each) => workspaceStateOf(each) !== 'discarded'), tasks ?? []);
  const sections: readonly [string, readonly Workspace[]][] = [['Open', groups.open], ['Handed off', groups.handedOff], ['Merged', groups.merged]];
  if (sections.every(([, rows]) => rows.length === 0)) {
    return <EmptyState icon="git-branch" title="Nothing in the works" description="Start a prototype to shape a change with an agent. Idle prototypes use no build slots." action={<Button variant="primary" icon="plus" onClick={onNew}>New prototype</Button>} />;
  }
  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-y-auto">
      {sections.filter(([, rows]) => rows.length > 0).map(([label, rows]) => (
        <FlatGroup key={label} label={label} count={rows.length}>
          <FlatList aria-label={`${label} prototypes`}>
            {rows.map((workspace) => (
              <FlatListRow key={workspace.sessionId}>
                <StatusRow icon="git-branch" title={workspace.title === '' ? workspace.branch : workspace.title} link={<TicketLink projectId={projectId} ticket={workspace.ticket} />} cue={workspace.branch} badge={workspaceStateOf(workspace) === 'handed_to_lead' ? <StatusBadge tone="review">With Lead</StatusBadge> : undefined} onClick={() => onOpen(workspace.sessionId)} />
              </FlatListRow>
            ))}
          </FlatList>
        </FlatGroup>
      ))}
    </div>
  );
}
