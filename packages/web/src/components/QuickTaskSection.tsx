import { OwnerSurface } from './relay/OwnerSurface';
import { isDone, sliceStatusOf, type SliceId, type RenderedSurface } from '@relay-v3/contract';
import { useState } from 'react';
import { describeSurface } from '../transport/error';
import { useLastReady, useRetryView, useTransport, useView } from '../transport/react';
import { ConfirmModal } from '../ui/modal';
import { BELOW_MD, useMediaQuery } from '../ui/use-media-query';
import { ArchiveSliceButton } from './ArchiveSlice';
import { plainTitle } from './display-subject';
import { promotionOf, type QuickTask } from './quick-task-state';
import { Button } from './relay/Button';
import { Skeleton } from './relay/Extras';
import { EmptyState, FlatGroup, FlatList, FlatListRow, StatusRow } from './relay/Panel';
import { RailItem } from './relay/Templates';
import { SLICE_STATUS_TONE, StatusDot } from './relay/Status';
import { Icon } from './relay/Icon';
import { rowCue, WorkStatus } from './SliceRow';
import { useRailSlice } from './SliceStepTrack';
import { TicketLink } from './TicketLink';
import { ago, statusText } from './work-index';

/**
 * Standalone quick tasks over the live `quickTasks` view: the list beside Milestones, the entry that opens it, and the
 * one way a task that outgrew itself becomes a milestone.
 */

export function useQuickTasks(projectId: string) {
  const ref = { name: 'quickTasks', projectId } as const;
  const entry = useView(ref);
  const retry = useRetryView(ref);
  const value = useLastReady(entry);
  const tasks = value?.tasks ?? null;
  return { tasks, finishedTotal: value?.finishedTotal, error: entry.status === 'error' ? describeSurface(entry.failure) : null, retry };
}

interface PromoteProps {
  readonly projectId: string;
  readonly task: QuickTask;
  readonly size?: 'sm' | 'md';
  readonly onError: (error: RenderedSurface | null) => void;
}

/** `Promote to milestone`, asking first when it would stop a build; nothing for a finished task. */
export function PromoteQuickTask({ projectId, task, size = 'sm', onError }: PromoteProps) {
  const socket = useTransport();
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const promotion = promotionOf(task);
  if (promotion === null) return null;
  const promote = async () => {
    setConfirming(false);
    setBusy(true);
    onError(null);
    await socket.call('roadmap.promote', promotion.input, projectId).catch((failure: unknown) => onError(describeSurface(failure)));
    setBusy(false);
  };
  return (
    // a click here, or in its dialog, must not also open the row around it
    <span className="contents" onClick={(event) => event.stopPropagation()}>
      <Button variant="ghost" size={size} icon="flag" disabled={busy} onClick={() => (promotion.warning === null ? void promote() : setConfirming(true))}>Promote to milestone</Button>
      <ConfirmModal open={confirming && promotion.warning !== null} title="Promote to milestone" message={promotion.warning ?? ''} action="Stop and promote"
        onCancel={() => setConfirming(false)} onConfirm={() => void promote()} />
    </span>
  );
}

interface RowProps {
  readonly projectId: string;
  readonly task: QuickTask;
  readonly selected: boolean;
  readonly onOpen: (sliceId: SliceId) => void;
}

function QuickTaskRow({ projectId, task, selected, onOpen }: RowProps) {
  const phone = useMediaQuery(BELOW_MD);
  const [error, setError] = useState<RenderedSurface | null>(null);
  const status = sliceStatusOf(task);
  const live = useRailSlice(projectId, task.sliceId);
  const step = status.kind === 'building' || status.kind === 'retrying' ? task.currentStep : null;
  const promote = promotionOf(task) === null ? null : (
    <>
      <PromoteQuickTask projectId={projectId} task={task} onError={setError} />
      <ArchiveSliceButton projectId={projectId} sliceId={task.sliceId} title={task.title} status={status} onError={setError} />
    </>
  );
  return (
    <FlatListRow selected={selected} data-slice={task.sliceId}>
      <StatusRow
        icon="wrench"
        title={plainTitle(task.title)}
        link={<TicketLink projectId={projectId} ticket={task.ticket} />}
        cue={rowCue(ago(task.updatedAt), live?.checksOff === true)}
        badge={<WorkStatus tone={SLICE_STATUS_TONE[status.kind]} word={statusText(status, step === null ? null : { text: step, tone: 'step' }, live)} />}
        phoneBadgeLine
        actions={phone ? null : promote}
        onClick={() => onOpen(task.sliceId)}
      />
      {phone && promote !== null && <div className="flex pr-4 pb-2 pl-10">{promote}</div>}
      {error !== null && <OwnerSurface variant="inline" className="mx-4 mb-2" surface={error} />}
    </FlatListRow>
  );
}

interface SectionProps {
  readonly projectId: string;
  readonly opened: SliceId | null;
  readonly onOpen: (sliceId: SliceId) => void;
}

/** Unfinished tasks, then the finished ones, each most recently updated first. */
export function QuickTaskSection({ projectId, opened, onOpen }: SectionProps) {
  const { tasks, finishedTotal, error, retry } = useQuickTasks(projectId);
  if (error !== null) return <OwnerSurface variant="inline" surface={error} onRetry={retry} />;
  if (tasks === null) {
    return <div role="status" aria-label="Loading quick tasks" aria-busy="true" className="flex flex-col gap-3 px-4 py-2 md:px-0"><Skeleton className="shimmer h-5 w-2/3" /><Skeleton className="shimmer h-5 w-1/2" /></div>;
  }
  if (tasks.length === 0) return <EmptyState size="panel" icon="wrench" title="No quick tasks" description="Describe one small change above and it starts building right away." />;
  const done = (task: QuickTask) => isDone(sliceStatusOf(task));
  const finished = tasks.filter(done);
  const groups = [{ label: 'In progress', rows: tasks.filter((task) => !done(task)) }, { label: 'Finished', rows: finished, total: finishedTotal }];
  return (
    <>
      {groups.filter((group) => group.rows.length > 0).map((group) => (
        <FlatGroup key={group.label} label={group.label} count={group.total ?? group.rows.length}>
          <FlatList aria-label={`${group.label} quick tasks`}>
            {group.rows.map((task) => <QuickTaskRow key={task.sliceId} projectId={projectId} task={task} selected={opened === task.sliceId} onOpen={onOpen} />)}
          </FlatList>
          {group.total !== undefined && <p className="caption px-4 py-2 text-muted-foreground tabular-nums md:px-0">Showing the newest {group.rows.length} of {group.total} finished tasks</p>}
        </FlatGroup>
      ))}
    </>
  );
}

/** What the entry says of the list: how many are building, else how many are unfinished. */
function summaryOf(tasks: readonly QuickTask[] | null) {
  const open = (tasks ?? []).map((task) => sliceStatusOf(task)).filter((status) => !isDone(status));
  const building = open.filter((status) => status.kind === 'building' || status.kind === 'retrying').length;
  if (building > 0) return { tone: 'building' as const, word: `${building} building` };
  return { tone: 'planned' as const, word: open.length > 0 ? `${open.length} unfinished` : 'None in progress' };
}

interface EntryProps {
  readonly projectId: string;
  readonly selected?: boolean | undefined;
  readonly onClick: () => void;
}

/** Desktop: `Quick tasks` above the milestones in their rail. */
export function QuickTaskRailItem({ projectId, selected, onClick }: EntryProps) {
  const { tone, word } = summaryOf(useQuickTasks(projectId).tasks);
  return (
    <RailItem selected={selected ?? false} onClick={onClick}>
      <span className="flex min-w-0 flex-1 flex-col gap-1.5 rounded-md p-1 tabular-nums">
        <span className="flex items-center gap-2"><Icon name="wrench" size={14} className="text-muted-foreground" /><span className="label min-w-0 flex-1 truncate">Quick tasks</span></span>
        <span className="flex items-center gap-1.5 text-xs text-muted-foreground"><StatusDot tone={tone} />{word}</span>
      </span>
    </RailItem>
  );
}

/** Phone: `Quick tasks` above the milestone list, opening its own page. */
export function QuickTaskEntry({ projectId, onClick }: EntryProps) {
  const { tone, word } = summaryOf(useQuickTasks(projectId).tasks);
  return (
    <FlatList aria-label="Quick tasks" className="border-b border-hairline">
      <FlatListRow>
        <StatusRow icon="wrench" title="Quick tasks" badge={<WorkStatus tone={tone} word={word} />} onClick={onClick} />
      </FlatListRow>
    </FlatList>
  );
}
