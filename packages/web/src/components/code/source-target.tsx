// The checkout picker and lists a Source surface is built from: which checkout is read, its name, its commits.
import type { SliceId } from '@relay-v3/contract';
import type { Diff } from '../diff/diff-state';
import type { DiffRef, useLoadFullFile } from '../diff/SourceDiffSheet';
import { plainTitle } from '../display-subject';
import { Button } from '../relay/Button';
import { Icon } from '../relay/Icon';
import { Menu } from '../relay/Menu';
import { EmptyState } from '../relay/Panel';
import { ago } from '../work-index';

/** The checkout Source reads: the primary one, a building slice's or a milestone's. */
export type SourcePick = Exclude<DiffRef, { target: 'release' }>;

export interface SourceActions {
  loadFullFile: ReturnType<typeof useLoadFullFile>;
  projectId: string;
  refresh: () => void;
  cachedWorktree?: Diff['worktree'] | undefined;
  active: readonly { sliceId: SliceId; title: string; sliceCode?: string | undefined }[];
  milestones: NonNullable<Diff['milestoneWorktrees']>;
  target: SourcePick;
  onTarget: (target: SourcePick) => void;
}

/** What a Source surface draws from. */
export type SourceValue = SourceActions & { source: Diff | 'loading' | 'error' };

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
