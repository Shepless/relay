import type { SliceId } from '@relay-v3/contract';
import { useState, type MouseEvent, type ReactNode } from 'react';
import { cn } from '../ui/cn';
import { messageOf } from '../transport/error';
import { useTransport } from '../transport/react';
import { HIGHLIGHT } from './MilestoneParts';
import { PrBadge } from './PrBadge';
import { Button } from './relay/Button';
import { StatusRow } from './relay/Panel';
import { SLICE_STATUS_TONE, StatusDot, type StatusTone, workTypeFromSlug } from './relay/Status';
import { CueText, cueOf, isReady, statusText, type Entry, type PlanIndex } from './WorkBoard';

export function WorkRows({ children }: { readonly children: ReactNode }) {
  return <div className="min-w-0 shrink-0 tabular-nums not-has-[[data-slice]]:overflow-hidden not-has-[[data-slice]]:rounded-lg not-has-[[data-slice]]:bg-card">{children}</div>;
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

/** Checks met and tasks done; before a build only the tasks, as nothing has been checked yet. */
function countsOf({ slice, status }: Entry): string | null {
  const parts = [
    status.kind !== 'planned' && slice.checks !== undefined && slice.checks.total > 0 ? `${slice.checks.met}/${slice.checks.total} checks` : null,
    slice.tasks !== undefined && slice.tasks.total > 0 ? `${slice.tasks.done}/${slice.tasks.total} tasks` : null,
  ].filter((part) => part !== null);
  return parts.length === 0 ? null : parts.join(' · ');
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
  const [error, setError] = useState<string | null>(null);
  const { slice, code, status } = entry;
  const selected = opened === slice.sliceId;
  const cue = cueOf(entry, index);
  const quick = layout === 'inline' ? quickOf(entry, index) : null;
  const run = async (event: MouseEvent, act: Quick) => {
    // a click on the action must not also open the row
    event.stopPropagation();
    setBusy(true);
    setError(null);
    await socket.call(QUICK_RPC[act], { target: 'slice', sliceId: slice.sliceId }, projectId).catch((failure: unknown) => setError(messageOf(failure)));
    setBusy(false);
  };
  return (
    <div
      data-slice={slice.sliceId}
      data-highlighted={highlighted || undefined}
      aria-current={selected || undefined}
      className={cn(
        'group/slice relative rounded-sm wrap-anywhere before:pointer-events-none before:absolute before:right-3 before:top-0 before:left-10 before:h-px before:bg-hairline first:before:hidden md:before:left-16',
        highlighted && HIGHLIGHT,
        selected ? 'bg-selection' : 'hover:bg-secondary focus-within:bg-secondary',
      )}
    >
      <StatusRow
        layout="dense"
        tone={SLICE_STATUS_TONE[status.kind]}
        code={code}
        title={slice.title}
        workType={workTypeFromSlug(slice.workflowSlug)}
        meta={metaOf(countsOf(entry), slice)}
        cue={cue === null || cue.tone === 'step' ? null : <CueText cue={cue} />}
        badge={statusText(status, cue)}
        actions={quick === null ? null : (
          <Button size="sm" variant={quick === 'Stop' ? 'outline' : 'primary'} disabled={busy} onClick={(event) => void run(event, quick)} className="transition-opacity group-focus-within/slice:opacity-100 group-hover/slice:opacity-100 [@media(hover:hover)]:opacity-0 motion-reduce:transition-none">{quick}</Button>
        )}
        onClick={() => onOpen(slice.sliceId)}
      />
      {error !== null && <p role="alert" className="small px-4 pb-2 text-destructive">{error}</p>}
    </div>
  );
}

/** The counts, then the slice's pull request when it has one; nothing at all without either, so the row draws no separator. */
function metaOf(counts: string | null, slice: Entry['slice']): ReactNode {
  if (!slice.prUrl) return counts;
  const badge = <PrBadge url={slice.prUrl} number={slice.prNumber} state={slice.prState} />;
  return counts === null ? badge : <>{counts} · {badge}</>;
}
