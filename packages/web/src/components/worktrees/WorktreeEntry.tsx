import type { SessionId } from '@relay-v3/contract';
import { useState } from 'react';
import { useLastReady, useView } from '../../transport/react';
import { Icon } from '../relay/Icon';
import { RailItem } from '../relay/Templates';
import { Button } from '../relay/Button';
import { Menu } from '../relay/Menu';
import { FlatList, FlatListRow, StatusRow } from '../relay/Panel';
import { WorkStatus } from '../SliceRow';
import { NewWorktreeModal } from './NewWorktreeModal';
import { workspaceStateOf } from './worktree-state';

/** How many worktrees are being worked in, from the live `worktrees` view. */
function useOpenCount(projectId: string): number | null {
  const listing = useLastReady(useView({ name: 'worktrees', projectId }));
  return listing === null ? null : listing.workspaces.filter((each) => workspaceStateOf(each) === 'working').length;
}

interface EntryProps {
  readonly projectId: string;
  readonly onClick: () => void;
}

function WorktreesBadge({ projectId }: { readonly projectId: string }) {
  const open = useOpenCount(projectId);
  const word = open === null ? 'Loading' : open === 0 ? 'None open' : `${open} open`;
  return <WorkStatus tone={open ? 'building' : 'planned'} word={word} />;
}

export function WorktreesRailItem({ projectId, onClick }: EntryProps) {
  return (
    <RailItem selected={false} onClick={onClick}>
      <span className="flex min-w-0 flex-1 flex-col gap-1.5 rounded-md p-1">
        <span className="flex items-center gap-2"><Icon name="git-branch" size={14} className="text-muted-foreground" /><span className="label min-w-0 flex-1 truncate">Worktrees</span></span>
        <WorktreesBadge projectId={projectId} />
      </span>
    </RailItem>
  );
}

export function WorktreesEntry({ projectId, onClick }: EntryProps) {
  return (
    <FlatList aria-label="Worktrees" className="border-b border-hairline">
      <FlatListRow>
        <StatusRow icon="git-branch" title="Worktrees" badge={<WorktreesBadge projectId={projectId} />} onClick={onClick} />
      </FlatListRow>
    </FlatList>
  );
}

interface NewMenuProps {
  readonly projectId: string;
  readonly onQuickTask: () => void;
  readonly onWorktrees: () => void;
  readonly onStarted: (sessionId: SessionId) => void;
}

/** Work's `+ New`: a quick task, or a worktree to pair on with an agent. */
export function NewWorkMenu({ projectId, onQuickTask, onWorktrees, onStarted }: NewMenuProps) {
  const [starting, setStarting] = useState(false);
  return (
    <>
      <Menu
        trigger={<Button size="sm" variant="primary" icon="plus">New</Button>}
        items={[
          { id: 'quick', label: 'Quick task', icon: 'wrench', onSelect: onQuickTask },
          { id: 'worktree', label: 'Worktree', icon: 'git-branch', onSelect: () => setStarting(true) },
          { id: 'all', label: 'All worktrees', icon: 'git-branch', onSelect: onWorktrees },
        ]}
      />
      <NewWorktreeModal projectId={projectId} open={starting} onClose={() => setStarting(false)} onStarted={(sessionId) => { setStarting(false); onStarted(sessionId); }} />
    </>
  );
}
