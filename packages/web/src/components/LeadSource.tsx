import type { SliceId } from '@relay-v3/contract';
import { useCallback, useMemo, useState } from 'react';
import { useTransport, useView } from '../transport/react';
import { ago, indexOf } from './WorkBoard';
import { Menu } from './relay/Menu';
import { ChangeBadge, DiffStat } from './diff/DiffFile';
import type { Diff, DiffFileData } from './diff/diff-state';
import { SourceDiff, SourceDiffSheet } from './diff/SourceDiffSheet';
import { plainTitle } from './display-subject';
import { Button, IconButton } from './relay/Button';
import { Skeleton } from './relay/Extras';
import { Icon } from './relay/Icon';
import { SegmentedControl } from './relay/SegmentedControl';
import { SourceTree } from './SourceTree';

export function useLoadFullFile(projectId: string, sliceId: SliceId | null) {
  const socket = useTransport();
  return useCallback(async (path: string) => {
    const target = sliceId === null ? { target: 'working' as const } : { target: 'slice' as const, sliceId };
    const diff = await socket.call('git.diff', { ...target, path, fullFile: true }, projectId);
    return diff.files.find(item => item.path === path);
  }, [socket, projectId, sliceId]);
}

interface SourceActions {
  loadFullFile: ReturnType<typeof useLoadFullFile>;
  projectId: string;
  refresh: () => void;
  active: readonly { sliceId: SliceId; title: string }[];
  sliceId: SliceId | null;
  onTarget: (id: SliceId | null) => void;
}

export function LeadSource({ source, loadFullFile, active, sliceId, onTarget, projectId, refresh }: SourceActions & { source: Diff | 'loading' | 'error' }) {
  const [view, setView] = useState('files');
  const diff = typeof source === 'string' ? null : source;
  return (
    <div className="flex min-w-0 flex-auto flex-col gap-2 p-1 text-[13px] tabular-nums">
      <SourceTarget projectId={projectId} active={active} sliceId={sliceId} onTarget={onTarget} diff={diff} />
      <SegmentedControl block aria-label="Source view" size="slim" value={view} onValueChange={setView}
        items={[{ value: 'files', label: 'Files' }, { value: 'changes', label: 'Changes' }, { value: 'commits', label: 'Commits' }]} />
      {source === 'loading' && <div role="status" aria-label="Reading working tree"><Skeleton className="h-1 w-full" /></div>}
      {source === 'error' && <div role="alert" className="small p-2">Couldn’t read the working tree. <Button onClick={refresh}>Retry</Button></div>}
      {diff && (view === 'commits' ? <RecentCommits commits={diff.commits} />
        : <WorkingTree loadFullFile={loadFullFile} key={sliceId} projectId={projectId} sliceId={sliceId} diff={diff} files={view === 'files'} />)}
    </div>
  );
}

type Targets = Pick<SourceActions, 'active' | 'sliceId' | 'onTarget'>;

function SourceTarget({ projectId, active, sliceId, onTarget, diff }: Targets & { projectId: string; diff: Diff | null }) {
  return (
    <div className="flex min-w-0 items-center gap-1">
      {sliceId === null
        ? <TargetMenu active={active} sliceId={null} onTarget={onTarget} label={diff?.worktree?.branch ?? (diff ? 'Detached HEAD' : 'Working tree')} />
        : <WorktreeMenu projectId={projectId} active={active} sliceId={sliceId} onTarget={onTarget} />}
      {diff && diff.totalFiles > 0 && <span className="max-w-[30%] truncate">
        <DiffStat additions={diff.totalAdditions} deletions={diff.totalDeletions} />
      </span>}
    </div>
  );
}

function WorktreeMenu({ projectId, sliceId, ...props }: Targets & { projectId: string; sliceId: SliceId }) {
  const view = useView({ name: 'plan', projectId });
  const plan = view.status === 'ready' ? view.value : null;
  const index = useMemo(() => indexOf(plan), [plan]);
  const entry = index.entries.get(sliceId);
  const label = entry?.milestone.code ? `${entry.milestone.code}-${Number(entry.code)}` : `Slice ${sliceId.slice(0, 8)}`;
  return <TargetMenu {...props} sliceId={sliceId} label={label} />;
}

function TargetMenu({ active, sliceId, onTarget, label }: Targets & { label: string }) {
  const worktrees = active.map(slice => {
    const title = plainTitle(slice.title);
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
        icon="GitBranch" iconRight="CaretDown" className="min-w-0 flex-1 justify-between border-edge bg-track">
        <span className="flex-1 truncate text-left">{label}</span>
      </Button>
    } items={[
      { heading: 'Branches' },
      { id: 'working', label: 'Working tree', disabled: sliceId === null, onSelect: () => onTarget(null) },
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
      {files ? <SourceTree paths={paths} changes={byPath} onOpen={select} />
        : changes.map(file => <Change key={file.path} file={file} onOpen={() => select(file.path)} />)}
      {!(files ? paths : changes).length && <p className="py-3 text-muted-foreground">{files ? 'No files' : 'No local changes'}</p>}
      {selected && <SourceDiffSheet key={selected} path={selected} loadFullFile={loadFullFile}
        projectId={sliceId === null ? projectId : null} onClose={() => select(undefined)} />}
    </>
  );
}

function RecentCommits({ commits }: { commits: Diff['commits'] }) {
  if (!commits?.length) return <p className="py-3 text-muted-foreground">{commits ? 'No commits yet' : 'Commit history unavailable for this worktree'}</p>;
  return (
    <ul>
      {commits.map(commit => <li key={commit.sha} className="flex items-center gap-2 py-1.5">
        <Icon name="GitCommit" /><span className="flex-1 truncate">{plainTitle(commit.subject)}</span>
        <code>{commit.sha.slice(0, 7)}</code><span className="text-muted-foreground">{ago(commit.committedAt)}</span>
      </li>)}
    </ul>
  );
}

function ListLimit({ diff, files }: { diff: Diff; files: boolean }) {
  if (!(files ? diff.truncatedPaths : diff.truncatedFiles)) return null;
  return <p className="text-muted-foreground">List truncated. Showing the first {files ? diff.paths?.length : diff.files.length} files.</p>;
}

function Change({ file, onOpen }: { file: DiffFileData; onOpen: () => void }) {
  const [expanded, setExpanded] = useState(false);
  const split = file.path.lastIndexOf('/') + 1;
  return (
    <div className="min-w-0 rounded-lg border border-hairline bg-card">
      <div className="flex items-center">
        <Button variant="ghost" icon={expanded ? 'chevron-down' : 'chevron-right'}
          className="min-w-0 flex-1 gap-1.5 px-2 max-md:min-h-11"
          aria-label={file.status + ' ' + file.path} aria-expanded={expanded} onClick={() => setExpanded(open => !open)}>
          <ChangeBadge status={file.status} />
          <span className="flex min-w-0 flex-1 items-center gap-1 text-left">
            <span className="truncate">{file.path.slice(split)}</span>
            <span className="shrink-[2] truncate text-xs text-muted-foreground">{file.path.slice(0, split)}</span>
          </span>
          <DiffStat {...file} />
        </Button>
        <IconButton icon="ArrowSquareOut" label={`Open full diff for ${file.path}`} onClick={onOpen}
          className="text-muted-foreground max-md:size-11" />
      </div>
      {expanded && <SourceDiff file={file} />}
    </div>
  );
}
