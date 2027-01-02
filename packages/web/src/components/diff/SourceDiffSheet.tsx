import type { MilestoneId, SliceId } from '@relay-v3/contract';
import { useTransport } from '../../transport/react';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { OwnerSurface } from '../relay/OwnerSurface';
import { Skeleton } from '../relay/Extras';
import { ChangedFilesList } from './ChangedFilesList';
import { FileIcon } from './file-icons';
import { Sheet } from '../relay/Templates';
import { DiffStat, hasChanges } from './DiffFile';
import { appendPage, type Diff, type DiffFileData } from './diff-state';

/** What a diff reads: one slice's changes, one release's, a milestone worktree's, or the project files. Callers keep it stable (memoised). */
export type DiffRef =
  | { readonly target: 'slice'; readonly sliceId: SliceId }
  | { readonly target: 'release'; readonly releaseId: string }
  | { readonly target: 'milestone'; readonly milestoneId: MilestoneId }
  | { readonly target: 'working' };

export function useLoadFullFile(projectId: string, ref: DiffRef) {
  const socket = useTransport();
  return useCallback(async (path: string, startLine?: number) => {
    const diff = await socket.call('git.diff', { ...ref, path, fullFile: true, ...(startLine === undefined ? {} : { startLine }) }, projectId);
    return diff.files.find(item => item.path === path);
  }, [socket, projectId, ref]);
}

interface SheetProps {
  path: string;
  line?: number | undefined;
  projectId: string | null;
  loadFullFile: (path: string, startLine?: number) => Promise<DiffFileData | undefined>;
  onClose: () => void;
}

export function useDiffFile(path: string, loadFullFile: SheetProps['loadFullFile'], revision?: Diff) {
  const [attempt, setAttempt] = useState(0);
  const [file, setFile] = useState<DiffFileData | 'loading' | { failure: unknown }>('loading');
  useEffect(() => {
    let active = true;
    loadFullFile(path).then(
      result => { if (active) setFile(result ?? { failure: path }); },
      (failure: unknown) => { if (active) setFile({ failure }); },
    );
    return () => { active = false; };
  }, [loadFullFile, path, revision, attempt]);
  const retry = () => {
    setFile('loading');
    setAttempt(value => value + 1);
  };
  const loaded = file === 'loading' || 'failure' in file ? null : file;
  const nextLine = loaded?.nextLine;
  const loadMore = useMemo(() => nextLine === undefined ? undefined : async () => {
    const page = await loadFullFile(path, nextLine);
    if (page === undefined) throw new Error('The file is no longer in the diff.');
    // A page that arrives after the file was read again is dropped.
    setFile(now => now === 'loading' || 'failure' in now || now.nextLine !== nextLine ? now : appendPage(now, page));
  }, [loadFullFile, path, nextLine]);
  const fallback = file === 'loading' ? <div role="status" aria-label="Reading file"><Skeleton className="h-24" /></div>
    : 'failure' in file ? <OwnerSurface variant="inline" prefix="Couldn’t load this file" failure={file.failure} onRetry={retry} /> : null;
  return { loaded, fallback, loadMore };
}

export function SourceDiffSheet({ path, line, projectId, loadFullFile, onClose }: SheetProps) {
  const { loaded, fallback, loadMore } = useDiffFile(path, loadFullFile);
  const split = path.lastIndexOf('/') + 1;
  const name = path.slice(split);
  return (
    <Sheet open kind="inspector" className="max-md:h-[90dvh] md:w-[50vw] md:min-w-[520px] md:max-w-[960px]"
      onOpenChange={open => !open && onClose()} title={<><span className="mr-2 inline-block align-middle"><FileIcon name={name} /></span>{name}</>} wrapTitle
      breadcrumb={<span className="wrap-anywhere">{path.slice(0, split)}</span>}
      badges={loaded && hasChanges(loaded) && <DiffStat {...loaded} />}>
      {loaded ? <ChangedFilesList files={[loaded]} line={line} projectId={projectId} loadMore={loadMore} /> : fallback}
    </Sheet>
  );
}
