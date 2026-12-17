import { useEffect, useMemo, useState } from 'react';
import { useTransport } from '../transport/react';
import { Sheet } from './relay/Templates';
import { ago } from './WorkBoard';
import { BELOW_MD, useMediaQuery } from '../ui/use-media-query';
import { ChangeBadge, DiffStat } from './diff/DiffFile';
import type { Diff, DiffFileData } from './diff/diff-state';
import { SourceDiff, SourceDiffSheet } from './diff/SourceDiffSheet';
import { plainTitle } from './display-subject';
import { Button, IconButton } from './relay/Button';
import { Skeleton } from './relay/Extras';
import { Input } from './relay/Form';
import { Icon } from './relay/Icon';
import { SegmentedControl } from './relay/SegmentedControl';
import { SourceTree } from './SourceTree';

interface SourceActions {
  projectId: string;
  refresh: () => void;
}

export function LeadSource({ source, ...actions }: SourceActions & { source: Diff | 'loading' | 'error' }) {
  if (source === 'loading') return <div role="status" aria-label="Reading working tree"><Skeleton className="h-10" /><Skeleton className="mt-2 h-24" /></div>;
  if (source === 'error') return <div role="alert" className="small p-2">Couldn’t read the working tree. <Button onClick={actions.refresh}>Retry</Button></div>;
  return <WorkingTree {...actions} diff={source} />;
}

function WorkingTree({ projectId, refresh, diff }: SourceActions & { diff: Diff }) {
  const { files: changes, paths = [], commits = [] } = diff;
  const phone = useMediaQuery(BELOW_MD);
  const [view, setView] = useState('changes');
  const [filter, setFilter] = useState('');
  const [selected, select] = useState<DiffFileData>();
  const byPath = useMemo(() => new Map(changes.map(file => [file.path, file])), [changes]);
  const query = filter.trim().toLowerCase();
  const shown = useMemo(() => (view === 'changes' ? [...byPath.keys()] : paths).filter(path => path.toLowerCase().includes(query)), [byPath, paths, query, view]);
  return (
    <div className="flex min-w-0 shrink-0 flex-col gap-2 p-1 text-[13px] tabular-nums">
      <BranchHeader diff={diff} refresh={refresh} />
      <SegmentedControl aria-label="Source view" size={phone ? 'touch' : 'md'} value={view} onValueChange={setView}
        items={[{ value: 'changes', label: <><Icon name="FileDiff" />Changes</> }, { value: 'files', label: <><Icon name="Folder" />Files</> }]} />
      <Input size={phone ? 'touch' : 'md'} aria-label="Filter files" placeholder="Filter files" value={filter} onChange={event => setFilter(event.target.value)} />
      <ListLimit diff={diff} files={view === 'files'} />
      {!shown.length ? <p className="py-3 text-muted-foreground">{query ? 'No matches' : view === 'changes' ? 'No local changes' : 'No files'}</p>
        : view === 'files' ? <SourceTree paths={shown} changes={byPath} filtering={!!query} onOpen={select} />
        : shown.map(path => <Change key={path} file={byPath.get(path)!} onOpen={() => select(byPath.get(path))} />)}
      <details className="border-t border-hairline">
        <summary className="cursor-pointer py-3 font-medium">Recent commits</summary>
        {!commits.length && <p>No commits yet</p>}
        {commits.map(commit => <div key={commit.sha} className="flex items-center gap-2 py-1.5">
          <Icon name="GitCommit" /><span className="flex-1 truncate">{plainTitle(commit.subject)}</span>
          <code>{commit.sha.slice(0, 7)}</code><span className="text-muted-foreground">{ago(commit.committedAt)}</span>
        </div>)}
      </details>
      {selected && (selected.truncated ? <FullDiff key={selected.path} projectId={projectId} path={selected.path} onClose={() => select(undefined)} />
        : <SourceDiffSheet file={selected} onClose={() => select(undefined)} />)}
    </div>
  );
}

function BranchHeader({ diff, refresh }: { diff: Diff; refresh: () => void }) {
  return (
    <>
      <div className="flex items-center gap-2 py-1">
        <span className="text-muted-foreground">Branch</span>
        <span className="min-w-0 flex-1 truncate">{diff.worktree?.branch ?? 'Detached HEAD'}</span>
        <IconButton variant="toolbar" icon="refresh-cw" label="Refresh" onClick={refresh} className="max-md:size-11" />
      </div>
      <div className="flex flex-wrap items-center gap-2">
        {diff.totalFiles ? <>{diff.totalFiles} changed <DiffStat additions={diff.totalAdditions} deletions={diff.totalDeletions} /></> : 'Clean'}
      </div>
    </>
  );
}

function ListLimit({ diff, files }: { diff: Diff; files: boolean }) {
  if (!(files ? diff.truncatedPaths : diff.truncatedFiles)) return null;
  return <p className="text-muted-foreground">List truncated. Showing the first {files ? diff.paths?.length : diff.files.length} files.</p>;
}

function FullDiff({ projectId, path, onClose }: { projectId: string; path: string; onClose: () => void }) {
  const socket = useTransport();
  const [attempt, setAttempt] = useState(0);
  const [file, setFile] = useState<DiffFileData | 'loading' | 'error'>('loading');
  useEffect(() => {
    let active = true;
    socket.call('git.diff', { target: 'working', path }, projectId).then(
      diff => { if (active) setFile(diff.files.find(item => item.path === path) ?? 'error'); },
      () => { if (active) setFile('error'); },
    );
    return () => { active = false; };
  }, [socket, projectId, path, attempt]);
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
