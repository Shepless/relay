import type { SessionId } from '@relay-v3/contract';
import { useLastReady, useRetryView, useView } from '../../transport/react';
import { useQuickTasks } from '../QuickTaskSection';
import { Button } from '../relay/Button';
import { Skeleton } from '../relay/Extras';
import { EmptyState, FlatGroup, FlatList, FlatListRow, StatusRow } from '../relay/Panel';
import { TicketLink } from '../TicketLink';
import { groupWorkspaces, workspaceStateOf, type Workspace } from './worktree-state';

interface ListProps {
  readonly projectId: string;
  readonly onOpen: (sessionId: SessionId) => void;
  readonly onNew: () => void;
}

/** Every worktree of the project: open ones, those handed off to review, and the merged. */
export function WorktreeList({ projectId, onOpen, onNew }: ListProps) {
  const ref = { name: 'worktrees', projectId } as const;
  const entry = useView(ref);
  const retry = useRetryView(ref);
  const listing = useLastReady(entry);
  const { tasks } = useQuickTasks(projectId);
  if (listing === null) {
    return entry.status === 'error'
      ? <div role="alert"><EmptyState size="panel" tone="error" title="Couldn't load your worktrees" description="Your work is safe on this computer. Quick tasks and milestones aren't affected." action={<Button size="sm" onClick={retry}>Try again</Button>} /></div>
      : <div role="status" aria-label="Loading worktrees" aria-busy="true" className="flex flex-col gap-3 p-4"><Skeleton className="shimmer h-5 w-2/5" /><Skeleton className="shimmer h-5 w-1/2" /><Skeleton className="shimmer h-5 w-1/3" /></div>;
  }
  const groups = groupWorkspaces(listing.workspaces.filter((each) => workspaceStateOf(each) !== 'discarded'), tasks ?? []);
  const sections: readonly [string, readonly Workspace[]][] = [['Open', groups.open], ['Handed off', groups.handedOff], ['Merged', groups.merged]];
  if (sections.every(([, rows]) => rows.length === 0)) {
    return <EmptyState icon="git-branch" title="Nothing in the works" description="Start a worktree to shape a change with an agent. Idle worktrees use no build slots." action={<Button variant="primary" icon="plus" onClick={onNew}>New worktree</Button>} />;
  }
  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-y-auto">
      {sections.filter(([, rows]) => rows.length > 0).map(([label, rows]) => (
        <FlatGroup key={label} label={label} count={rows.length}>
          <FlatList aria-label={`${label} worktrees`}>
            {rows.map((workspace) => (
              <FlatListRow key={workspace.sessionId}>
                <StatusRow icon="git-branch" title={workspace.title === '' ? workspace.branch : workspace.title} link={<TicketLink projectId={projectId} ticket={workspace.ticket} />} cue={workspace.branch} onClick={() => onOpen(workspace.sessionId)} />
              </FlatListRow>
            ))}
          </FlatList>
        </FlatGroup>
      ))}
    </div>
  );
}
