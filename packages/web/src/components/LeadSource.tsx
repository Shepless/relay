import { useMemo, useState } from 'react';
import { ChangedFilesList } from './diff/ChangedFilesList';
import { EmptyState } from './relay/Panel';
import { DiffStat } from './diff/DiffFile';
import type { Diff } from './diff/diff-state';
import { SourceDiffSheet } from './diff/SourceDiffSheet';
import { ListLimit, primaryBranch, RecentCommits, targetId, TargetMenu, type SourceActions, type SourceValue } from './code/source-target';
import { Button } from './relay/Button';
import { Skeleton } from './relay/Extras';
import { SegmentedControl } from './relay/SegmentedControl';
import { SourceTree } from './SourceTree';
import { ExitPresence } from '../ui/presence';

export function LeadSource({ source, cachedWorktree, loadFullFile, active, milestones, target, onTarget, projectId, refresh }: SourceValue) {
  const [view, setView] = useState('files');
  const diff = typeof source === 'string' ? null : source;
  const branch = primaryBranch(diff, target, cachedWorktree);
  return (
    <div className="flex min-w-0 flex-auto flex-col gap-2 p-1 text-[13px] tabular-nums">
      <SourceTarget branch={branch} active={active} milestones={milestones} target={target} onTarget={onTarget} diff={diff} />
      <SegmentedControl block aria-label="Source view" size="slim" value={view} onValueChange={setView}
        items={[{ value: 'files', label: 'Files' }, { value: 'changes', label: 'Changes' }, { value: 'commits', label: 'Commits' }]} />
      {source === 'loading' && <div role="status" aria-label="Reading working tree"><Skeleton className="h-1 w-full" /></div>}
      {source === 'error' && <div role="alert" className="small p-2">Couldn’t read the working tree. <Button onClick={refresh}>Retry</Button></div>}
      {diff && (view === 'commits' ? <RecentCommits commits={diff.commits} />
        : <WorkingTree loadFullFile={loadFullFile} key={targetId(target)} projectId={projectId} target={target} diff={diff} files={view === 'files'} />)}
    </div>
  );
}

function SourceTarget({ diff, ...targets }: Parameters<typeof TargetMenu>[0] & { diff: Diff | null }) {
  return (
    <div className="flex min-w-0 items-center gap-1">
      <TargetMenu {...targets} />
      {diff && diff.totalFiles > 0 && <span className="max-w-[30%] truncate">
        <DiffStat additions={diff.totalAdditions} deletions={diff.totalDeletions} />
      </span>}
    </div>
  );
}

function WorkingTree({ projectId, target, diff, files, loadFullFile }: Pick<SourceActions, 'projectId' | 'target' | 'loadFullFile'> & { diff: Diff; files: boolean }) {
  const { files: changes } = diff;
  const [selected, select] = useState<string>();
  const byPath = useMemo(() => new Map(changes.map(file => [file.path, file])), [changes]);
  const paths = useMemo(() => diff.paths ?? [...byPath.keys()], [diff.paths, byPath]);
  return (
    <>
      <ListLimit diff={diff} files={files && !!diff.paths} />
      {files && target.target === 'slice' && <p className="text-muted-foreground">Only changed files are available for this slice.</p>}
      {!(files ? paths : changes).length ? (
        <EmptyState size="page" icon={files ? 'file' : 'file-pen'} title={files ? 'No files' : 'No local changes'}
          description={files ? 'Add a file to see it here.' : 'Changes you make in this worktree will appear here.'} />
      ) : files ? <SourceTree paths={paths} changes={byPath} onOpen={select} />
        : <ChangedFilesList files={changes} onOpen={select} />}
      <ExitPresence value={selected || null}>{(path) => <SourceDiffSheet key={path} path={path} loadFullFile={loadFullFile}
        projectId={target.target === 'working' ? projectId : null} onClose={() => select(undefined)} />}</ExitPresence>
    </>
  );
}
