import type { RenderedSurface, SessionId } from '@relay-v3/contract';
import { useCallback, useEffect, useRef, useState } from 'react';
import { navigate, projectHref } from '../../layouts/nav';
import { describeSurface } from '../../transport/error';
import { useTransport } from '../../transport/react';
import { ChangedFilesList } from '../diff/ChangedFilesList';
import type { Diff } from '../diff/diff-state';
import { OwnerSurface } from '../relay/OwnerSurface';
import { Button } from '../relay/Button';
import { Skeleton } from '../relay/Extras';
import { EmptyState } from '../relay/Panel';

/** The workspace's live diff: read when opened and again whenever `signal` changes (the chat moved), never while a read is in flight. */
export function useWorkspaceDiff(projectId: string, sessionId: SessionId, signal: string, enabled: boolean) {
  const socket = useTransport();
  const [state, setState] = useState<{ diff: Diff | null; error: RenderedSurface | null }>({ diff: null, error: null });
  const reading = useRef(false);
  const again = useRef(false);
  const read = useCallback(async () => {
    if (reading.current) { again.current = true; return; }
    reading.current = true;
    try {
      const answer = await socket.call('git.workspace', { op: 'diff', sessionId }, projectId);
      if (answer.op === 'diff') setState({ diff: answer.diff, error: null });
    } catch (failure) {
      setState((now) => ({ ...now, error: describeSurface(failure) }));
    }
    reading.current = false;
    if (again.current) { again.current = false; void read(); }
  }, [socket, projectId, sessionId]);
  useEffect(() => { if (enabled) void read(); }, [read, signal, enabled]);
  return { ...state, retry: read };
}

type WorkspaceDiff = ReturnType<typeof useWorkspaceDiff>;

/** What changed since main, updating as the agent works; a handed-off workspace shows what was sent. */
export function PairDiff({ changes, locked }: { readonly changes: WorkspaceDiff; readonly locked: boolean }) {
  const { diff, error, retry } = changes;
  if (diff === null) {
    return error === null ? (
      <div role="status" aria-label="Loading changes" aria-busy="true" className="flex flex-col gap-2 p-4">
        {['w-1/2', 'w-3/5', 'w-1/3'].map((width) => <Skeleton key={width} className={`shimmer h-4 ${width}`} />)}
      </div>
    ) : (
      <OwnerSurface variant="inline" prefix="Couldn’t read the changes" surface={error} onRetry={retry} />
    );
  }
  if (diff.files.length === 0) return <EmptyState size="panel" icon="file-pen" title="No changes yet" description="Edits show up here as the agent makes them." />;
  return (
    <div className="flex min-w-0 flex-col gap-2 p-3">
      <p role="status" className="small text-muted-foreground">{locked ? 'Sent for review' : 'Updating as the agent works.'}</p>
      {error !== null && <OwnerSurface variant="inline" prefix="Couldn’t read the changes" surface={error} onRetry={retry} />}
      <ChangedFilesList files={diff.files} />
    </div>
  );
}

/** The preview shows this workspace's folder in the project's one Preview screen. */
export function PairPreview({ projectId, changes, locked }: { readonly projectId: string; readonly changes: WorkspaceDiff; readonly locked: boolean }) {
  const path = changes.diff?.worktree?.path ?? null;
  if (locked) return <EmptyState size="panel" icon="eye" title="This preview has closed" description="The change is on its way to main, so you'll see it in the main Preview." action={<Button size="sm" onClick={() => navigate(projectHref(projectId, 'preview'))}>Open Preview</Button>} />;
  return (
    <EmptyState size="panel" icon="eye" title={path === null ? 'Preview isn\'t ready' : 'Preview this worktree'} description={path === null ? 'It opens once the worktree has a folder to show.' : 'It shows this worktree only, not main.'}
      action={path === null ? undefined : <Button size="sm" variant="primary" onClick={() => navigate(projectHref(projectId, 'preview', { target: path }))}>Open Preview</Button>} />
  );
}
