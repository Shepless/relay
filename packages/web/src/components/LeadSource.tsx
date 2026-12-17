import { useMemo, useState } from 'react';
import { BELOW_MD, useMediaQuery } from '../ui/use-media-query';
import { ChangeBadge, DiffStat } from './diff/DiffFile';
import type { DiffFileData } from './diff/diff-state';
import { SourceDiffSheet } from './diff/SourceDiffSheet';
import { plainTitle } from './display-subject';
import { Button } from './relay/Button';
import { Skeleton } from './relay/Extras';
import { Input } from './relay/Form';
import { Icon } from './relay/Icon';
import { SegmentedControl } from './relay/SegmentedControl';
import { SourceTree } from './SourceTree';

/** Supplied, bounded snapshot only. The slice/release diff RPC cannot read this tree. */
interface Snapshot {
  branch: string;
  changes: readonly DiffFileData[];
  paths: readonly string[];
  commits: readonly { sha: string; subject: string; age: string }[];
}

type Source = { state: 'loading' } | { state: 'error'; retry: () => void } | ({ state: 'ready' } & Snapshot);

export function LeadSource({ source }: { source?: Source }) {
  if (!source) return <p className="small p-3 text-muted-foreground">Source unavailable. This host cannot read the project repository.</p>;
  if (source.state === 'loading') return <div role="status" aria-label="Reading working tree"><Skeleton className="h-10" /><Skeleton className="mt-2 h-24" /></div>;
  if (source.state === 'error') return <div role="alert" className="small p-2">Couldn’t read the working tree. <Button onClick={source.retry}>Retry</Button></div>;
  return <WorkingTree {...source} />;
}

function WorkingTree({ branch, changes, paths, commits }: Snapshot) {
  const phone = useMediaQuery(BELOW_MD);
  const [view, setView] = useState('changes');
  const [filter, setFilter] = useState('');
  const [selected, select] = useState<string>();
  const byPath = useMemo(() => new Map(changes.map(file => [file.path, file])), [changes]);
  const file = selected && byPath.get(selected);
  const query = filter.trim().toLowerCase();
  const shown = useMemo(() => (view === 'changes' ? [...byPath.keys()] : paths).filter(path => path.toLowerCase().includes(query)), [byPath, paths, query, view]);
  const totals = useMemo(() => changes.reduce((sum, item) => ({
    additions: sum.additions + item.additions, deletions: sum.deletions + item.deletions,
  }), { additions: 0, deletions: 0 }), [changes]);
  return (
    <div className="flex shrink-0 flex-col gap-2 p-1 text-[13px] tabular-nums">
      <div className="flex items-center gap-2 py-1">
        <Icon name="GitBranch" /><span className="min-w-0 flex-1 truncate">{branch}</span>
        {changes.length ? <>{changes.length} changed <DiffStat {...totals} /></> : 'Clean'}
      </div>
      <SegmentedControl aria-label="Source view" size={phone ? 'touch' : 'md'} value={view} onValueChange={setView}
        items={[{ value: 'changes', label: <><Icon name="FileDiff" />Changes</> }, { value: 'files', label: <><Icon name="Folder" />Files</> }]} />
      <Input size={phone ? 'touch' : 'md'} aria-label="Filter files" placeholder="Filter files" value={filter} onChange={event => setFilter(event.target.value)} />
      {!shown.length ? <p className="py-3 text-muted-foreground">{query ? 'No matches' : view === 'changes' ? 'No local changes' : 'No files'}</p>
        : view === 'files' ? <SourceTree paths={shown} changes={byPath} filtering={!!query} onOpen={item => select(item.path)} />
        : shown.map(path => <Change key={path} file={byPath.get(path)!} onOpen={() => select(path)} />)}
      <details className="border-t border-hairline">
        <summary className="cursor-pointer py-3 font-medium">Recent commits</summary>
        {!commits.length && <p>No commits yet</p>}
        {commits.map(commit => <div key={commit.sha} className="flex items-center gap-2 py-1.5">
          <Icon name="GitCommit" /><span className="flex-1 truncate">{plainTitle(commit.subject)}</span>
          <code>{commit.sha.slice(0, 7)}</code><span className="text-muted-foreground">{commit.age}</span>
        </div>)}
      </details>
      {file && <SourceDiffSheet file={file} onClose={() => select(undefined)} />}
    </div>
  );
}

function Change({ file, onOpen }: { file: DiffFileData; onOpen: () => void }) {
  const split = file.path.lastIndexOf('/') + 1;
  return (
    <Button variant="ghost" className="h-auto min-h-11 w-full gap-2 px-1" aria-label={file.status + ' ' + file.path} onClick={onOpen}>
      <ChangeBadge status={file.status} />
      <span className="min-w-0 flex-1 text-left">
        <span className="block truncate">{file.path.slice(split)}</span>
        <span className="block truncate text-xs text-muted-foreground">{file.path.slice(0, split)}</span>
      </span>
      <DiffStat {...file} />
    </Button>
  );
}
