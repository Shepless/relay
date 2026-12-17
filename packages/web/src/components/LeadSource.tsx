import type { SliceId } from '@relay-v3/contract';
import { useEffect, useMemo, useState } from 'react';
import { useTransport } from '../transport/react';
import { Sheet } from './relay/Templates';
import { ago } from './WorkBoard';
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

interface SourceActions {
  projectId: string;
  refresh: () => void;
  active: readonly { sliceId: SliceId; title: string }[];
  sliceId: SliceId | null;
  onTarget: (id: SliceId | null) => void;
}

export function LeadSource({ source, active, sliceId, onTarget, projectId, refresh }: SourceActions & { source: Diff | 'loading' | 'error' }) {
  const [view, setView] = useState('changes');
  const diff = typeof source === 'string' ? null : source;
  return (
    <div className="flex min-w-0 shrink-0 flex-col gap-2 p-1 text-[13px] tabular-nums">
      <div className="flex min-w-0 items-center gap-1">
        <TargetMenu active={active} sliceId={sliceId} onTarget={onTarget} diff={diff} />
        {diff && diff.totalFiles > 0 && <span className="max-w-[30%] truncate">
          <DiffStat additions={diff.totalAdditions} deletions={diff.totalDeletions} />
        </span>}
        <SegmentedControl aria-label="Source view" size="sm" value={view} onValueChange={setView}
          items={[{ value: 'changes', label: 'Changes' }, { value: 'files', label: 'Files' }]} />
      </div>
      {source === 'loading' && <div role="status" aria-label="Reading working tree"><Skeleton className="h-24" /></div>}
      {source === 'error' && <div role="alert" className="small p-2">Couldn’t read the working tree. <Button onClick={refresh}>Retry</Button></div>}
      {diff && <WorkingTree key={sliceId} projectId={projectId} sliceId={sliceId} diff={diff} files={view === 'files'} />}
    </div>
  );
}

function TargetMenu({ active, sliceId, onTarget, diff }: Pick<SourceActions, 'active' | 'sliceId' | 'onTarget'> & { diff: Diff | null }) {
  const title = active.find(slice => slice.sliceId === sliceId)?.title;
  const label = diff?.worktree?.branch ?? (title ? plainTitle(title) : diff ? 'Detached HEAD' : 'Working tree');
  return (
    <Menu align="start" trigger={
      <Button variant="ghost" size="sm" aria-label={`Branch / Worktree: ${label}`} title={label}
        icon="GitBranch" iconRight="CaretDown" className="min-w-0 flex-1 justify-start gap-1 px-0.5 text-foreground">
        <span className="truncate">{label}</span>
      </Button>
    } items={[
      { id: 'working', label: 'Working tree', disabled: sliceId === null, onSelect: () => onTarget(null) },
      ...active.map(slice => ({ id: slice.sliceId, label: plainTitle(slice.title), disabled: sliceId === slice.sliceId, onSelect: () => onTarget(slice.sliceId) })),
    ]} />
  );
}

function WorkingTree({ projectId, sliceId, diff, files }: Pick<SourceActions, 'projectId' | 'sliceId'> & { diff: Diff; files: boolean }) {
  const { files: changes, commits } = diff;
  const [selected, select] = useState<DiffFileData>();
  const byPath = useMemo(() => new Map(changes.map(file => [file.path, file])), [changes]);
  const paths = useMemo(() => diff.paths ?? [...byPath.keys()], [diff.paths, byPath]);
  if (diff.source === 'none') return <p className="text-muted-foreground">No worktree available for this slice.</p>;
  return (
    <>
      <ListLimit diff={diff} files={files && !!diff.paths} />
      {files && sliceId && <p className="text-muted-foreground">Only changed files are available for this slice.</p>}
      {files ? <SourceTree projectId={sliceId === null ? projectId : null} paths={paths} changes={byPath} onOpen={select} />
        : changes.map(file => <Change key={file.path} file={file} onOpen={() => select(file)} />)}
      {!(files ? paths : changes).length && <p className="py-3 text-muted-foreground">{files ? 'No files' : 'No local changes'}</p>}
      <RecentCommits commits={commits} />
      {selected && (selected.truncated ? <FullDiff sliceId={sliceId} key={selected.path} projectId={projectId} path={selected.path} onClose={() => select(undefined)} />
        : <SourceDiffSheet file={selected} onClose={() => select(undefined)} />)}
    </>
  );
}

function RecentCommits({ commits }: { commits: Diff['commits'] }) {
  if (!commits) return null;
  return (
    <details className="border-t border-hairline">
      <summary className="cursor-pointer py-3 font-medium">Recent commits</summary>
      {!commits.length && <p>No commits yet</p>}
      {commits.map(commit => <div key={commit.sha} className="flex items-center gap-2 py-1.5">
        <Icon name="GitCommit" /><span className="flex-1 truncate">{plainTitle(commit.subject)}</span>
        <code>{commit.sha.slice(0, 7)}</code><span className="text-muted-foreground">{ago(commit.committedAt)}</span>
      </div>)}
    </details>
  );
}

function ListLimit({ diff, files }: { diff: Diff; files: boolean }) {
  if (!(files ? diff.truncatedPaths : diff.truncatedFiles)) return null;
  return <p className="text-muted-foreground">List truncated. Showing the first {files ? diff.paths?.length : diff.files.length} files.</p>;
}

function FullDiff({ projectId, sliceId, path, onClose }: { sliceId: SliceId | null; projectId: string; path: string; onClose: () => void }) {
  const socket = useTransport();
  const [attempt, setAttempt] = useState(0);
  const [file, setFile] = useState<DiffFileData | 'loading' | 'error'>('loading');
  useEffect(() => {
    let active = true;
    socket.call('git.diff', sliceId ? { target: 'slice', sliceId, path } : { target: 'working', path }, projectId).then(
      diff => { if (active) setFile(diff.files.find(item => item.path === path) ?? 'error'); },
      () => { if (active) setFile('error'); },
    );
    return () => { active = false; };
  }, [socket, projectId, sliceId, path, attempt]);
  if (typeof file !== 'string') return <SourceDiffSheet file={file} onClose={onClose} />;
  return (
    <Sheet open kind="inspector" className="md:w-full md:max-w-full" title={path} wrapTitle onOpenChange={open => !open && onClose()}>
      {file === 'loading' ? <Skeleton className="h-24" /> : (
        <div role="alert">Couldn’t load this diff. <Button onClick={() => {
          setFile('loading');
          setAttempt(value => value + 1);
        }}>Retry</Button></div>
      )}
    </Sheet>
  );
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
      {expanded && <SourceDiff file={file} compact />}
    </div>
  );
}
