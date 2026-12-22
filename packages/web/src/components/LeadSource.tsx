import type { SliceId } from '@relay-v3/contract';
import { useMemo, useState } from 'react';
import { ChangedFilesList } from './diff/ChangedFilesList';
import { ago } from './work-index';
import { Menu } from './relay/Menu';
import { EmptyState } from './relay/Panel';
import { DiffStat } from './diff/DiffFile';
import type { Diff } from './diff/diff-state';
import { SourceDiffSheet, type useLoadFullFile } from './diff/SourceDiffSheet';
import { plainTitle } from './display-subject';
import { Button } from './relay/Button';
import { Skeleton } from './relay/Extras';
import { Icon } from './relay/Icon';
import { SegmentedControl } from './relay/SegmentedControl';
import { SourceTree } from './SourceTree';
import { ExitPresence } from '../ui/presence';

interface SourceActions {
  loadFullFile: ReturnType<typeof useLoadFullFile>;
  projectId: string;
  refresh: () => void;
  cachedWorktree?: Diff['worktree'] | undefined;
  active: readonly { sliceId: SliceId; title: string; sliceCode?: string | undefined }[];
  sliceId: SliceId | null;
  onTarget: (id: SliceId | null) => void;
}

export function LeadSource({ source, cachedWorktree, loadFullFile, active, sliceId, onTarget, projectId, refresh }: SourceActions & { source: Diff | 'loading' | 'error' }) {
  const [view, setView] = useState('files');
  const diff = typeof source === 'string' ? null : source;
  const primary = sliceId === null && diff ? diff.worktree : cachedWorktree;
  const branch = primary ? primary.branch ?? 'Detached HEAD' : 'Primary checkout';
  return (
    <div className="flex min-w-0 flex-auto flex-col gap-2 p-1 text-[13px] tabular-nums">
      <SourceTarget branch={branch} active={active} sliceId={sliceId} onTarget={onTarget} diff={diff} />
      <SegmentedControl block aria-label="Source view" size="slim" value={view} onValueChange={setView}
        items={[{ value: 'files', label: 'Files' }, { value: 'changes', label: 'Changes' }, { value: 'commits', label: 'Commits' }]} />
      {source === 'loading' && <div role="status" aria-label="Reading working tree"><Skeleton className="h-1 w-full" /></div>}
      {source === 'error' && <div role="alert" className="small p-2">Couldn’t read the working tree. <Button onClick={refresh}>Retry</Button></div>}
      {diff && (view === 'commits' ? <RecentCommits commits={diff.commits} />
        : <WorkingTree loadFullFile={loadFullFile} key={sliceId} projectId={projectId} sliceId={sliceId} diff={diff} files={view === 'files'} />)}
    </div>
  );
}

type Targets = Pick<SourceActions, 'active' | 'sliceId' | 'onTarget'> & { branch: string };

function SourceTarget({ diff, ...targets }: Targets & { diff: Diff | null }) {
  return (
    <div className="flex min-w-0 items-center gap-1">
      <TargetMenu {...targets} />
      {diff && diff.totalFiles > 0 && <span className="max-w-[30%] truncate">
        <DiffStat additions={diff.totalAdditions} deletions={diff.totalDeletions} />
      </span>}
    </div>
  );
}

function worktreeTitle({ title, sliceCode }: Targets['active'][number]) {
  const clean = plainTitle(title);
  if (!sliceCode) return clean;
  const suffix = `(${sliceCode})`;
  const body = clean.endsWith(suffix) ? clean.slice(0, -suffix.length).trimEnd() : clean;
  return body ? `${sliceCode} · ${body}` : sliceCode;
}

function TargetMenu({ active, sliceId, onTarget, branch }: Targets) {
  const label = sliceId === null ? branch
    : active.find(slice => slice.sliceId === sliceId)?.sliceCode ?? `Slice ${sliceId.slice(0, 8)}`;
  const worktrees = active.map(slice => {
    const title = worktreeTitle(slice);
    return {
      id: slice.sliceId,
      label: <span className="pointer-events-auto block max-w-64 truncate" title={title}>{title}</span>,
      disabled: sliceId === slice.sliceId,
      onSelect: () => onTarget(slice.sliceId),
    };
  });
  return (
    <Menu align="start" trigger={
      <Button size="sm" aria-label={`Branch / Worktree: ${label}`} title={label}
        icon="git-branch" iconRight="chevron-down" className="min-w-0 flex-1 justify-between border-edge bg-track">
        <span className="flex-1 truncate text-left">{label}</span>
      </Button>
    } items={[
      { heading: 'Branches' },
      { id: 'working', label: branch, disabled: sliceId === null, onSelect: () => onTarget(null) },
      ...(worktrees.length ? ['separator' as const, { heading: 'Worktrees' }, ...worktrees] : []),
    ]} />
  );
}

function WorkingTree({ projectId, sliceId, diff, files, loadFullFile }: Pick<SourceActions, 'projectId' | 'sliceId' | 'loadFullFile'> & { diff: Diff; files: boolean }) {
  const { files: changes } = diff;
  const [selected, select] = useState<string>();
  const byPath = useMemo(() => new Map(changes.map(file => [file.path, file])), [changes]);
  const paths = useMemo(() => diff.paths ?? [...byPath.keys()], [diff.paths, byPath]);
  return (
    <>
      <ListLimit diff={diff} files={files && !!diff.paths} />
      {files && sliceId && <p className="text-muted-foreground">Only changed files are available for this slice.</p>}
      {!(files ? paths : changes).length ? (
        <EmptyState size="page" icon={files ? 'file' : 'file-pen'} title={files ? 'No files' : 'No local changes'}
          description={files ? 'Add a file to see it here.' : 'Changes you make in this worktree will appear here.'} />
      ) : files ? <SourceTree paths={paths} changes={byPath} onOpen={select} />
        : <ChangedFilesList files={changes} onOpen={select} />}
      <ExitPresence value={selected || null}>{(path) => <SourceDiffSheet key={path} path={path} loadFullFile={loadFullFile}
        projectId={sliceId === null ? projectId : null} onClose={() => select(undefined)} />}</ExitPresence>
    </>
  );
}

function RecentCommits({ commits }: { commits: Diff['commits'] }) {
  if (!commits?.length) return (
    <EmptyState size="page" icon="git-commit-horizontal"
      title={commits ? 'No commits yet' : 'Commit history unavailable for this worktree'}
      description={commits ? 'Your first commit will appear here.' : 'Select another checkout to view its history.'} />
  );
  return (
    <ul>
      {commits.map(commit => <li key={commit.sha} className="flex items-center gap-2 py-1.5">
        <Icon name="git-commit-horizontal" /><span className="flex-1 truncate">{plainTitle(commit.subject)}</span>
        <code>{commit.sha.slice(0, 7)}</code><span className="text-muted-foreground">{ago(commit.committedAt)}</span>
      </li>)}
    </ul>
  );
}

function ListLimit({ diff, files }: { diff: Diff; files: boolean }) {
  if (!(files ? diff.truncatedPaths : diff.truncatedFiles)) return null;
  return <p className="text-muted-foreground">List truncated. Showing the first {files ? diff.paths?.length : diff.files.length} files.</p>;
}
