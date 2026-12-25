import type { SliceId } from '@relay-v3/contract';
import { useMemo, useState } from 'react';
import { ChangedFilesList } from './diff/ChangedFilesList';
import { ago } from './work-index';
import { Menu } from './relay/Menu';
import { EmptyState } from './relay/Panel';
import { DiffStat } from './diff/DiffFile';
import type { Diff } from './diff/diff-state';
import { SourceDiffSheet, type DiffRef, type useLoadFullFile } from './diff/SourceDiffSheet';
import { plainTitle } from './display-subject';
import { Button } from './relay/Button';
import { Skeleton } from './relay/Extras';
import { Icon } from './relay/Icon';
import { SegmentedControl } from './relay/SegmentedControl';
import { SourceTree } from './SourceTree';
import { ExitPresence } from '../ui/presence';

/** The checkout Source reads: the primary one, a building slice's or a milestone's. */
export type SourcePick = Exclude<DiffRef, { target: 'release' }>;

interface SourceActions {
  loadFullFile: ReturnType<typeof useLoadFullFile>;
  projectId: string;
  refresh: () => void;
  cachedWorktree?: Diff['worktree'] | undefined;
  active: readonly { sliceId: SliceId; title: string; sliceCode?: string | undefined }[];
  milestones: NonNullable<Diff['milestoneWorktrees']>;
  target: SourcePick;
  onTarget: (target: SourcePick) => void;
}

export function LeadSource({ source, cachedWorktree, loadFullFile, active, milestones, target, onTarget, projectId, refresh }: SourceActions & { source: Diff | 'loading' | 'error' }) {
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

/** The primary checkout's branch name, from the live snapshot when it is the one read, else the last one seen. */
export function primaryBranch(diff: Diff | null, target: SourcePick, cachedWorktree: Diff['worktree'] | undefined): string {
  const primary = target.target === 'working' && diff ? diff.worktree : cachedWorktree;
  return primary ? primary.branch ?? 'Detached HEAD' : 'Primary checkout';
}

type Targets = Pick<SourceActions, 'active' | 'milestones' | 'target' | 'onTarget'> & { branch: string };

export function targetId(target: SourcePick): string {
  if (target.target === 'slice') return target.sliceId;
  return target.target === 'milestone' ? target.milestoneId : 'working';
}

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

const milestoneTitle = ({ code, branch }: Targets['milestones'][number]) => `${code} · ${branch}`;

export function targetLabel({ active, milestones, target, branch }: Omit<Targets, 'onTarget'>): string {
  if (target.target === 'working') return branch;
  if (target.target === 'slice') return active.find(slice => slice.sliceId === target.sliceId)?.sliceCode ?? `Slice ${target.sliceId.slice(0, 8)}`;
  const milestone = milestones.find(copy => copy.milestoneId === target.milestoneId);
  return milestone ? milestoneTitle(milestone) : `Milestone ${target.milestoneId.slice(0, 8)}`;
}

export function TargetMenu({ onTarget, ...targets }: Targets) {
  const { active, milestones, target, branch } = targets;
  const label = targetLabel(targets);
  const item = (pick: SourcePick, title: string, tooltip = title) => ({
    id: targetId(pick),
    label: <span className="pointer-events-auto block max-w-64 truncate" title={tooltip}>{title}</span>,
    disabled: targetId(target) === targetId(pick),
    onSelect: () => onTarget(pick),
  });
  const worktrees = [
    ...milestones.map(copy => item({ target: 'milestone', milestoneId: copy.milestoneId }, milestoneTitle(copy), plainTitle(copy.title))),
    ...active.map(slice => item({ target: 'slice', sliceId: slice.sliceId }, worktreeTitle(slice))),
  ];
  return (
    <Menu align="start" trigger={
      <Button size="sm" aria-label={`Branch / Worktree: ${label}`} title={label}
        icon="git-branch" iconRight="chevron-down" className="min-w-0 flex-1 justify-between border-edge bg-track">
        <span className="flex-1 truncate text-left">{label}</span>
      </Button>
    } items={[
      { heading: 'Branches' },
      { id: 'working', label: branch, disabled: target.target === 'working', onSelect: () => onTarget({ target: 'working' }) },
      ...(worktrees.length ? ['separator' as const, { heading: 'Worktrees' }, ...worktrees] : []),
    ]} />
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

export function RecentCommits({ commits }: { commits: Diff['commits'] }) {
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

export function ListLimit({ diff, files }: { diff: Diff; files: boolean }) {
  if (!(files ? diff.truncatedPaths : diff.truncatedFiles)) return null;
  return <p className="text-muted-foreground">List truncated. Showing the first {files ? diff.paths?.length : diff.files.length} files.</p>;
}
