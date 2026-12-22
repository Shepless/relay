import type { MilestoneId, SliceId } from '@relay-v3/contract';
import { useTransport } from '../../transport/react';
import { useCallback, useEffect, useState } from 'react';
import { Button } from '../relay/Button';
import { Skeleton } from '../relay/Extras';
import { ChangedFilesList } from './ChangedFilesList';
import { FileIcon } from './file-icons';
import { Sheet } from '../relay/Templates';
import { DiffStat, hasChanges } from './DiffFile';
import type { DiffFileData } from './diff-state';

/** What a diff reads: one slice's changes, one release's, a milestone worktree's, or the project working tree. Callers keep it stable (memoised). */
export type DiffRef =
  | { readonly target: 'slice'; readonly sliceId: SliceId }
  | { readonly target: 'release'; readonly releaseId: string }
  | { readonly target: 'milestone'; readonly milestoneId: MilestoneId }
  | { readonly target: 'working' };

export function useLoadFullFile(projectId: string, ref: DiffRef) {
  const socket = useTransport();
  return useCallback(async (path: string) => {
    const diff = await socket.call('git.diff', { ...ref, path, fullFile: true }, projectId);
    return diff.files.find(item => item.path === path);
  }, [socket, projectId, ref]);
}

interface SheetProps {
  path: string;
  projectId: string | null;
  loadFullFile: (path: string) => Promise<DiffFileData | undefined>;
  onClose: () => void;
}

export function SourceDiffSheet({ path, projectId, loadFullFile, onClose }: SheetProps) {
  const [attempt, setAttempt] = useState(0);
  const [file, setFile] = useState<DiffFileData | 'loading' | 'error'>('loading');
  useEffect(() => {
    let active = true;
    loadFullFile(path).then(
      result => { if (active) setFile(result ?? 'error'); },
      () => { if (active) setFile('error'); },
    );
    return () => { active = false; };
  }, [loadFullFile, path, attempt]);
  const split = path.lastIndexOf('/') + 1;
  const name = path.slice(split);
  return (
    <Sheet open kind="inspector" className="max-md:h-[90dvh] md:w-[50vw] md:min-w-[520px] md:max-w-[960px]"
      onOpenChange={open => !open && onClose()} title={<><span className="mr-2 inline-block align-middle"><FileIcon name={name} /></span>{name}</>} wrapTitle
      breadcrumb={<span className="wrap-anywhere">{path.slice(0, split)}</span>}
      badges={typeof file !== 'string' && hasChanges(file) && <DiffStat {...file} />}>
      {file === 'loading' ? <div role="status" aria-label="Reading file"><Skeleton className="h-24" /></div>
        : file === 'error' ? <div className="p-3" role="alert">Couldn’t load this file. <Button onClick={() => {
          setFile('loading');
          setAttempt(value => value + 1);
        }}>Retry</Button></div>
        : <ChangedFilesList files={[file]} projectId={projectId} />}
    </Sheet>
  );
}
