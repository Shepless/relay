import type { ReactNode } from 'react';
import { useCallback, useEffect, useMemo, useState } from 'react';
import type { RpcFailure } from '../../transport/rpc';
import { useLastReady, useView } from '../../transport/react';
import type { Diff } from '../diff/diff-state';
import { useLoadFullFile } from '../diff/SourceDiffSheet';
import type { SourcePick, SourceValue } from './source-target';

interface SourceCache {
  cached: Diff | undefined;
  remember: (snapshot: { projectId: string; diff: Diff }) => void;
}

const WORKING: SourcePick = { target: 'working' };
interface Lists { worktrees?: Diff['worktrees'] | undefined; milestoneWorktrees?: Diff['milestoneWorktrees'] | undefined }

/** Whether the latest lists still hold the picked checkout: only a list that omits it confirms it is gone, never an unknown one. */
function isGone(pick: SourcePick, { worktrees, milestoneWorktrees }: Lists): boolean {
  if (pick.target === 'slice') return !!worktrees && !worktrees.some(build => build.sliceId === pick.sliceId);
  return pick.target === 'milestone' && !!milestoneWorktrees && !milestoneWorktrees.some(copy => copy.milestoneId === pick.milestoneId);
}

/** The live `source` view for the picked checkout, as the Source workspace shows it. */
export function LiveSource({ projectId, children, ...cache }: SourceCache & Render & { projectId: string }) {
  const work = useLastReady(useView({ name: 'workRail', projectId }));
  const [selected, select] = useState<SourcePick>(WORKING);
  // The engine's on-disk checkouts, from the last Source snapshot. The rail only labels and orders the builds:
  // a held planned or queued slice is on the rail but has no checkout to read.
  const [lists, setLists] = useState<Lists>(() => ({ worktrees: cache.cached?.worktrees, milestoneWorktrees: cache.cached?.milestoneWorktrees }));
  const onLists = useCallback((next: Lists) => setLists(last => ({
    worktrees: next.worktrees ?? last.worktrees, milestoneWorktrees: next.milestoneWorktrees ?? last.milestoneWorktrees,
  })), []);
  const active = useMemo(() => {
    const live = new Set(lists.worktrees?.map(build => build.sliceId));
    return (work?.active ?? []).filter(slice => live.has(slice.sliceId));
  }, [work, lists.worktrees]);
  const gone = isGone(selected, lists);
  useEffect(() => {
    if (gone) select(WORKING);
  }, [gone]);
  // A build the rail does not list cannot be shown, though its selection is kept until the engine says it is gone.
  const hidden = selected.target === 'slice' && !active.some(slice => slice.sliceId === selected.sliceId);
  const [attempt, retry] = useState(0);
  return <SourceSubscription {...cache} key={attempt} projectId={projectId} active={active} milestones={lists.milestoneWorktrees ?? []}
    target={gone || hidden ? WORKING : selected} onTarget={select} onLists={onLists} refresh={() => retry(value => value + 1)}>
    {children}
  </SourceSubscription>;
}

export type LiveSourceValue = SourceValue & { failure?: unknown };
type Render = { children: (source: LiveSourceValue) => ReactNode };
type SourceSubscriptionProps = SourceCache & Render & Omit<SourceValue, 'source' | 'loadFullFile' | 'cachedWorktree'>
  & { onLists: (lists: Lists) => void };

/** The `source` view's parameters for a pick: the primary checkout names none. */
function viewTarget(pick: SourcePick) {
  if (pick.target === 'slice') return { sliceId: pick.sliceId };
  return pick.target === 'milestone' ? { milestoneId: pick.milestoneId } : {};
}

/** Why there are no files to show: the subscription failed, or the snapshot says its read did. */
function failureOf(entry: { readonly status: string; readonly failure?: RpcFailure }, snapshot: Diff | undefined): unknown {
  return entry.failure ?? (snapshot?.readError === undefined ? undefined : new Error(snapshot.readError));
}

function SourceSubscription({ cached, remember, onLists, children, ...props }: SourceSubscriptionProps) {
  const { projectId } = props;
  // Keep the first checkout subscription alive even if workRail offers a slice before its patch arrives.
  const [readingPrimary, setReadingPrimary] = useState(!cached && props.target.target === 'working');
  const target = readingPrimary ? WORKING : props.target;
  const primary = target.target === 'working';
  const entry = useView({ name: 'source', projectId, ...viewTarget(target) });
  // Reopening always starts on the project tree. Never substitute a slice's diff for it.
  const ready = entry.status === 'ready' && entry.value.source !== 'none' ? entry.value : null;
  useEffect(() => {
    if (!primary || entry.status === 'loading') return;
    if (ready) remember({ projectId, diff: ready });
    setReadingPrimary(false);
  }, [projectId, primary, entry.status, ready, remember]);
  // A failed read of an existing target still lists the checkouts, so Retry stays on it; a snapshot without a list changes nothing.
  const value = entry.status === 'ready' ? entry.value : undefined;
  useEffect(() => {
    if (value) onLists(value);
  }, [value, onLists]);
  const loadFullFile = useLoadFullFile(projectId, target);
  const fallback = primary ? cached : undefined;
  const source = entry.status === 'loading' ? fallback ?? 'loading' : ready ?? 'error';
  const failure = failureOf(entry, value);
  return children({ ...props, target, cachedWorktree: cached?.worktree, loadFullFile, source, failure });
}
