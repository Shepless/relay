import { OwnerSurface } from './relay/OwnerSurface';
import { isDone, type SliceId, type RenderedSurface } from '@relay-v3/contract';
import { useContext, useState, type MouseEvent, type ReactNode } from 'react';
import { describeSurface } from '../transport/error';
import { useTransport } from '../transport/react';
import { useRailSlice, ChecksOffChip } from './SliceStepTrack';
import { PrBadge } from './PrBadge';
import { Button } from './relay/Button';
import { FlatList, FlatListRow, StatusRow } from './relay/Panel';
import { SLICE_STATUS_TONE, StatusDot, type StatusTone, workTypeFromSlug } from './relay/Status';
import { CueText, cueOf, isReady, PullContext, statusText, type Entry, type PlanIndex } from './work-index';

export function WorkRows({ label, children }: { readonly label?: string | undefined; readonly children: ReactNode }) {
  return <FlatList aria-label={label}>{children}</FlatList>;
}

export function WorkStatus({ tone, word }: { readonly tone: StatusTone; readonly word: string }) {
  return <span className="inline-flex min-w-0 items-center gap-1.5 text-xs wrap-anywhere tabular-nums text-muted-foreground"><StatusDot tone={tone} />{word}</span>;
}

type Quick = 'Build' | 'Stop' | 'Retry';

/** The one change a row offers in place: build it when ready, retry it when stopped, held or between retries, stop it while it runs. */
function quickOf({ slice, status }: Entry, index: PlanIndex): Quick | null {
  if (isReady(slice, index.entries)) return 'Build';
  if (status.kind === 'stopped' || status.kind === 'retrying' || status.kind === 'held') return 'Retry';
  if (status.kind === 'building') return 'Stop';
  return status.kind === 'waiting_owner' && !status.queued ? 'Stop' : null;
}

const QUICK_RPC = { Build: 'pipeline.build', Stop: 'pipeline.stop', Retry: 'pipeline.retry' } as const;

/** Checks met and tasks done; omitted once done, and before a build only the tasks, as nothing has been checked yet. */
function countsOf({ slice, status }: Entry): string | null {
  if (isDone(status)) return null;
  const parts = [
    status.kind !== 'planned' && slice.checks !== undefined && slice.checks.total > 0 ? `${slice.checks.met}/${slice.checks.total} checks` : null,
    slice.tasks !== undefined && slice.tasks.total > 0 ? `${slice.tasks.done}/${slice.tasks.total} tasks` : null,
  ].filter((part) => part !== null);
  return parts.length === 0 ? null : parts.join(' · ');
}

/** A work row's cue beside the neutral "Checks off" chip; null when it has neither, so the row keeps no empty slot. */
export function rowCue(text: ReactNode, checksOff: boolean): ReactNode {
  if (text == null) return checksOff ? <ChecksOffChip /> : null;
  return checksOff ? <span className="inline-flex items-center gap-2">{text}<ChecksOffChip /></span> : text;
}

interface SliceRowProps {
  readonly projectId: string;
  readonly entry: Entry;
  readonly index: PlanIndex;
  /** inline: a desktop row with its hover action. stacked: a phone row that only opens the slice. */
  readonly layout: 'inline' | 'stacked';
  readonly opened: SliceId | null;
  readonly highlighted: boolean;
  readonly onOpen: (sliceId: SliceId) => void;
}

/** A slice as a `StatusRow`: its place, title, type, counts, one cue and status; a desktop row also builds, stops or retries it in place. */
export function SliceRow({ projectId, entry, index, layout, opened, highlighted, onOpen }: SliceRowProps) {
  const socket = useTransport();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<RenderedSurface | null>(null);
  const { slice, code, status } = entry;
  const selected = opened === slice.sliceId;
  const cue = cueOf(entry, index, useContext(PullContext));
  const live = useRailSlice(projectId, slice.sliceId);
  const quick = layout === 'inline' ? quickOf(entry, index) : null;
  const run = async (event: MouseEvent, act: Quick) => {
    // a click on the action must not also open the row
    event.stopPropagation();
    setBusy(true);
    setError(null);
    await socket.call(QUICK_RPC[act], { target: 'slice', sliceId: slice.sliceId }, projectId).catch((failure: unknown) => setError(describeSurface(failure)));
    setBusy(false);
  };
  return (
    <FlatListRow
      data-slice={slice.sliceId}
      selected={selected}
      highlighted={highlighted}
      className="group/slice"
    >
      <StatusRow
        tone={SLICE_STATUS_TONE[status.kind]}
        code={code}
        title={slice.title}
        workType={workTypeFromSlug(slice.workflowSlug)}
        meta={countsOf(entry)}
        link={slice.prUrl ? <PrBadge url={slice.prUrl} number={slice.prNumber} state={cue?.tone === 'pull' ? cue.state : null} /> : null}
        cue={rowCue(cue === null || cue.tone === 'step' ? null : <CueText cue={cue} />, live?.checksOff === true)}
        badge={statusText(status, cue, live)}
        phoneBadgeLine
        actions={quick === null ? null : (
          <Button size="sm" variant={quick === 'Stop' ? 'outline' : 'primary'} disabled={busy} onClick={(event) => void run(event, quick)} className="transition-opacity group-focus-within/slice:opacity-100 group-hover/slice:opacity-100 [@media(hover:hover)]:opacity-0 motion-reduce:transition-none">{quick}</Button>
        )}
        onClick={() => onOpen(slice.sliceId)}
      />
      {error !== null && <OwnerSurface variant="inline" className="mx-4 mb-2" surface={error} />}
    </FlatListRow>
  );
}
