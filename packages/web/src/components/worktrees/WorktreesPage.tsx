import type { SessionId } from '@relay-v3/contract';
import { useState } from 'react';
import { Button, IconButton } from '../relay/Button';
import { PageHeader } from '../relay/Shell';
import { NewWorktreeModal } from './NewWorktreeModal';
import { WorktreeList } from './WorktreeList';
import { WorktreeSession } from './WorktreeSession';

interface PageProps {
  readonly projectId: string;
  readonly opened: SessionId | null;
  readonly onOpen: (sessionId: SessionId) => void;
  readonly onList: () => void;
  readonly onLeave: () => void;
}

/** Work's Prototypes: the list of pairing workspaces, or one of them opened. */
export function WorktreesPage({ projectId, opened, onOpen, onList, onLeave }: PageProps) {
  const [starting, setStarting] = useState(false);
  if (opened !== null) return <WorktreeSession projectId={projectId} sessionId={opened} onBack={onList} />;
  return (
    <>
      <PageHeader
        title={<span className="flex min-w-0 items-center gap-1.5"><IconButton size="sm" icon="arrow-left" label="Back to Work" onClick={onLeave} /><h1 className="title m-0 truncate">Prototypes</h1></span>}
        actions={<Button size="sm" variant="primary" icon="plus" onClick={() => setStarting(true)}>New prototype</Button>}
      />
      <p className="small px-4 pt-2 text-muted-foreground md:px-6">Shape a change with an agent on its own copy of the project. Idle prototypes use no build slots.</p>
      <WorktreeList projectId={projectId} onOpen={onOpen} onNew={() => setStarting(true)} />
      <NewWorktreeModal projectId={projectId} open={starting} onClose={() => setStarting(false)} onStarted={(sessionId) => { setStarting(false); onOpen(sessionId); }} />
    </>
  );
}
