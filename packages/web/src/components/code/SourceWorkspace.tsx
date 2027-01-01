import { useCallback, useEffect, useMemo, useState, type ReactNode } from 'react';
import { useHeaderSlot, useMobileBack } from '../../layouts/header-slot';
import { cn } from '../../ui/cn';
import { BELOW_MD, useMediaQuery } from '../../ui/use-media-query';
import { ChangeBadge, DiffStat } from '../diff/DiffFile';
import type { Diff, DiffFileData } from '../diff/diff-state';
import { FileIcon } from '../diff/file-icons';
import { OwnerSurface } from '../relay/OwnerSurface';
import { Button } from '../relay/Button';
import { Skeleton } from '../relay/Extras';
import { Input } from '../relay/Form';
import { DrillBar } from '../relay/Mobile';
import { EmptyState } from '../relay/Panel';
import { SegmentedControl } from '../relay/SegmentedControl';
import { PageHeader } from '../relay/Shell';
import { SourceTree } from '../SourceTree';
import { CodeFileViewer } from './CodeFileViewer';
import { LiveSource, type LiveSourceValue as SourceValue } from './LiveSource';
import { ListLimit, primaryBranch, RecentCommits, targetId, targetLabel, TargetMenu } from './source-target';

interface SourceWorkspaceProps {
  projectId: string;
  /** A file to open, and a line in it; a new pair opens again. */
  path?: string | undefined;
  line?: number | undefined;
  /** The page header's title and view switch, shown beside the checkout controls. */
  title?: ReactNode;
  tabs?: ReactNode;
}

interface Selection {
  path: string;
  line?: number | undefined;
}

const selectionOf = ({ path, line }: SourceWorkspaceProps): Selection | null => (path === undefined ? null : { path, line });

/** The full-screen Source explorer: the file list beside the open file, or one at a time on a phone. */
export function SourceWorkspace(props: SourceWorkspaceProps) {
  return <ProjectSource key={props.projectId} {...props} />;
}

/** Holds the open file above the live source, whose Retry remounts everything inside it. */
function ProjectSource(props: SourceWorkspaceProps) {
  const [last, remember] = useState<{ diff: Diff }>();
  const [selected, select] = useSelection(props);
  return (
    <LiveSource projectId={props.projectId} remember={remember} cached={last?.diff}>
      {source => <Workspace source={source} selected={selected} select={select} title={props.title} tabs={props.tabs} />}
    </LiveSource>
  );
}

function useSelection(props: SourceWorkspaceProps) {
  const asked = JSON.stringify([props.path, props.line]);
  const [state, setState] = useState(() => ({ asked, selected: selectionOf(props) }));
  if (state.asked !== asked) setState({ asked, selected: props.path === undefined ? state.selected : selectionOf(props) });
  const select = useCallback((selected: Selection | null) => setState({ asked, selected }), [asked]);
  return [state.selected, select] as const;
}

interface WorkspaceProps extends Pick<SourceWorkspaceProps, 'title' | 'tabs'> {
  source: SourceValue;
  selected: Selection | null;
  select: (selected: Selection | null) => void;
}

/** The open file belongs to the checkout it was opened in: any change of checkout closes it, before the new one is read for it. */
function useCheckoutSelection({ source, selected, select }: Pick<WorkspaceProps, 'source' | 'selected' | 'select'>) {
  const checkout = targetId(source.target);
  const [openedIn, setOpenedIn] = useState(checkout);
  const moved = openedIn !== checkout;
  useEffect(() => {
    if (!moved) return;
    select(null);
    setOpenedIn(checkout);
  }, [moved, checkout, select]);
  return moved ? null : selected;
}

type Controls = Pick<SourceValue, 'active' | 'milestones' | 'target' | 'onTarget'> & { branch: string; diff: Diff | null; phone: boolean };

/** The checkout's change total and the branch or worktree picker. */
function SourceControls({ diff, phone, ...targets }: Controls) {
  return (
    <>
      {diff && diff.totalFiles > 0 && <DiffStat additions={diff.totalAdditions} deletions={diff.totalDeletions} />}
      <div className={cn('flex min-w-0', phone ? 'flex-1' : 'max-w-72')}><TargetMenu {...targets} /></div>
    </>
  );
}

interface ListStateProps extends Pick<SourceValue, 'source' | 'refresh' | 'failure'> {
  /** The file pane reports a failed read while a file is open, so the list leaves the error and its Retry to it. */
  fileOpen?: boolean;
}

function ListState({ source, refresh, failure, fileOpen = false }: ListStateProps) {
  if (source === 'loading') return <div role="status" aria-label="Reading project files" className="p-2.5"><Skeleton className="h-24" /></div>;
  if (source === 'error' && !fileOpen) return failure !== undefined
    ? <OwnerSurface variant="inline" prefix="Couldn’t read project files" failure={failure} onRetry={refresh} />
    : <OwnerSurface variant="inline" surface={{ code: 'problem.files_unreadable' }} onRetry={refresh} />;
  return null;
}

interface FilePaneProps {
  live: SourceValue;
  diff: Diff | null;
  branch: string;
  selected: Selection | null;
  phone: boolean;
}

function FilePane({ live, diff, branch, selected, phone }: FilePaneProps) {
  return (
    <section aria-label="File" className="flex min-h-0 min-w-0 flex-1 flex-col">
      {!selected ? <EmptyState size="page" icon="file-code" title="Pick a file" description="Choose a file to read it here." />
        : diff ? <OpenFile live={live} diff={diff} branch={branch} selected={selected} phone={phone} />
          : <ListState {...live} />}
    </section>
  );
}

function OpenFile({ live: { active, milestones, target, loadFullFile, projectId }, diff, branch, selected, phone }: FilePaneProps & { diff: Diff; selected: Selection }) {
  const primary = target.target === 'working';
  return (
    <CodeFileViewer key={`${targetId(target)}:${selected.path}:${selected.line}`} path={selected.path} line={selected.line}
      projectId={projectId} preview={primary} revision={diff} loadFullFile={loadFullFile} phone={phone}
      checkout={primary ? null : targetLabel({ active, milestones, target, branch })} />
  );
}

/** The asked path when it names a folder: the list narrows to it instead of opening a file. */
function folderOf(diff: Diff | null, selected: Selection | null): string | null {
  if (!selected || !diff?.paths || diff.paths.includes(selected.path)) return null;
  const folder = `${selected.path}/`;
  return diff.paths.some(path => path.startsWith(folder)) ? folder : null;
}

/** A phone shows the open file over the list; the shell's Back closes it, or a bar of its own where there is no shell. */
function useDrillBar(drilled: boolean, onBack: () => void) {
  const slot = useHeaderSlot();
  useMobileBack(drilled ? { label: 'Files', onBack } : null);
  return drilled && slot === null ? <DrillBar backLabel="Files" onBack={onBack} /> : null;
}

function Workspace(props: WorkspaceProps) {
  const { source: live, select } = props;
  const { source, target, cachedWorktree, active, milestones, onTarget } = live;
  const phone = useMediaQuery(BELOW_MD);
  const picked = useCheckoutSelection(props);
  const diff = typeof source === 'string' ? null : source;
  const folder = folderOf(diff, picked);
  const selected = folder === null ? picked : null;
  const branch = primaryBranch(diff, target, cachedWorktree);
  const back = () => select(null);
  const drilled = phone && selected !== null;
  const drillBar = useDrillBar(drilled, back);
  const controls = <SourceControls diff={diff} phone={phone} active={active} milestones={milestones} target={target} branch={branch} onTarget={onTarget} />;
  return (
    <>
      <PageHeader title={props.title} tabs={props.tabs} actions={phone ? undefined : controls} />
      {drillBar}
      <div className="flex min-h-0 min-w-0 flex-1 overflow-hidden">
        <aside aria-label="Source files" hidden={drilled}
          className={cn('min-h-0 w-full min-w-0 flex-col md:w-70 md:shrink-0 md:border-r md:border-hairline lg:w-84', !drilled && 'flex')}>
          {phone && <div className="flex min-w-0 items-center gap-2 px-2.5 pt-2.5">{controls}</div>}
          <ListState {...live} fileOpen={selected !== null} />
          {diff && <FileLists key={targetId(target)} folder={folder} diff={diff} sliceOnly={target.target === 'slice'} selected={selected?.path ?? null}
            onOpen={path => select({ path })} />}
        </aside>
        {(!phone || drilled) && <FilePane live={live} diff={diff} branch={branch} selected={selected} phone={phone} />}
      </div>
    </>
  );
}

interface FileListsProps {
  diff: Diff;
  folder: string | null;
  sliceOnly: boolean;
  selected: string | null;
  onOpen: (path: string) => void;
}

/** A newly asked folder replaces the filter; opening a file in it (folder back to null) leaves the filter alone. */
function useFolderFilter(folder: string | null) {
  const [filter, setFilter] = useState(folder ?? '');
  const [applied, setApplied] = useState(folder);
  if (applied !== folder) {
    setApplied(folder);
    if (folder !== null) setFilter(folder);
  }
  return [filter, setFilter] as const;
}

function FileLists({ diff, folder, sliceOnly, selected, onOpen }: FileListsProps) {
  const [picked, setView] = useState('files');
  const [filter, setFilter] = useFolderFilter(folder);
  const changed = diff.files.length > 0;
  if (picked === 'changes' && !changed) setView('files');
  const byPath = useMemo(() => new Map(diff.files.map(file => [file.path, file])), [diff.files]);
  const paths = useMemo(() => diff.paths ?? [...byPath.keys()], [diff.paths, byPath]);
  const query = filter.trim();
  const view = query ? 'files' : picked;
  return (
    <>
      <div className="flex shrink-0 flex-col gap-2 p-2.5">
        <Input type="search" icon="search" aria-label="Filter files" placeholder="Filter files" value={filter}
          onChange={event => setFilter(event.target.value)} />
        {!query && <SegmentedControl block aria-label="Source list" size="slim" value={view} onValueChange={setView} items={[
          { value: 'files', label: 'Files' },
          ...(changed ? [{ value: 'changes', label: 'Changes', count: diff.totalFiles }] : []),
          { value: 'commits', label: 'Commits' },
        ]} />}
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto px-2.5 pb-3 text-[13px] tabular-nums">
        {view === 'commits' ? <RecentCommits commits={diff.commits} /> : <>
          <ListLimit diff={diff} files={view === 'files' && !!diff.paths} />
          {view === 'changes' ? <ChangeRows files={diff.files} selected={selected} onOpen={onOpen} /> : <>
            {sliceOnly && <p className="text-muted-foreground">Only changed files are available for this slice.</p>}
            <FileTree paths={paths} changes={byPath} filter={filter} onClear={() => setFilter('')} selected={selected} onOpen={onOpen} />
          </>}
        </>}
      </div>
    </>
  );
}

interface FileTreeProps {
  paths: readonly string[];
  changes: ReadonlyMap<string, DiffFileData>;
  filter: string;
  onClear: () => void;
  selected: string | null;
  onOpen: (path: string) => void;
}

function FileTree({ paths, changes, filter, onClear, selected, onOpen }: FileTreeProps) {
  const query = filter.trim().toLowerCase();
  if (query && !paths.some(path => path.toLowerCase().includes(query))) {
    return <EmptyState icon="search" title="No files match" description="Try part of a file or folder name." action={<Button onClick={onClear}>Clear filter</Button>} />;
  }
  if (!paths.length) return <EmptyState icon="file" title="No files" description="Add a file to see it here." />;
  return <SourceTree paths={paths} changes={changes} filter={filter} selectedPath={selected} showFolderDots onOpen={onOpen} />;
}

function ChangeRows({ files, selected, onOpen }: { files: readonly DiffFileData[]; selected: string | null; onOpen: (path: string) => void }) {
  return (
    <ul>
      {files.map(({ path, status }) => {
        const split = path.lastIndexOf('/') + 1;
        return (
          <li key={path}>
            <Button variant="ghost" size="sm" aria-label={`${status} ${path}`} title={path} aria-current={path === selected || undefined}
              className={cn('h-auto min-h-11 w-full justify-start gap-2 px-1.5 py-1 font-normal text-foreground', path === selected && 'bg-selection font-medium')}
              onClick={() => onOpen(path)}>
              <FileIcon name={path.slice(split)} />
              <span className="flex min-w-0 flex-1 flex-col text-left">
                <span className="truncate">{path.slice(split)}</span>
                {split > 0 && <span className="truncate text-xs text-muted-foreground">{path.slice(0, split)}</span>}
              </span>
              <ChangeBadge status={status} />
            </Button>
          </li>
        );
      })}
    </ul>
  );
}
