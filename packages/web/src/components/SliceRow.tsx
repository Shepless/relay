import type { SliceId } from '@relay-v3/contract';
import { useState, type MouseEvent } from 'react';
import { messageOf } from '../transport/error';
import { useTransport } from '../transport/react';
import { HIGHLIGHT } from './MilestoneParts';
import { PrBadge } from './PrBadge';
import { Button } from './relay/Button';
import { StatusRow } from './relay/Panel';
import { SLICE_STATUS_TONE, StatusBadge, workTypeFromSlug } from './relay/Status';
import { CueText, cueOf, isReady, statusText, type Entry, type PlanIndex } from './WorkBoard';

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
  readonly highlighted: boolean;
  readonly onOpen: (sliceId: SliceId) => void;
}

/** A slice as a `StatusRow`: its place, title, type, counts, one cue and status; a desktop row also builds, stops or retries it in place. */
export function SliceRow({ projectId, entry, index, layout, highlighted, onOpen }: SliceRowProps) {
  const socket = useTransport();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const { slice, code, status } = entry;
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
    <div data-slice={slice.sliceId} data-highlighted={highlighted || undefined} className={highlighted ? `group ${HIGHLIGHT}` : 'group'}>
      <StatusRow
        layout={layout}
        tone={SLICE_STATUS_TONE[status.kind]}
        code={code}
        title={slice.title}
        workType={workTypeFromSlug(slice.workflowSlug)}
        meta={<Meta counts={countsOf(entry)} slice={slice} />}
        cue={cue === null || cue.tone === 'step' ? null : <CueText cue={cue} />}
        badge={<StatusBadge tone={SLICE_STATUS_TONE[status.kind]} icon={false}>{statusText(status, cue)}</StatusBadge>}
        actions={quick === null ? null : (
          <Button size="sm" variant={quick === 'Stop' ? 'outline' : 'primary'} disabled={busy} onClick={(event) => void run(event, quick)} className="opacity-0 group-focus-within:opacity-100 group-hover:opacity-100 focus-visible:opacity-100">{quick}</Button>
        )}
        onClick={() => onOpen(slice.sliceId)}
      />
      {error !== null && <p role="alert" className="small px-4 pb-2 text-destructive">{error}</p>}
    </div>
  );
}

/** The counts, then the slice's pull request when it has one. */
function Meta({ counts, slice }: { readonly counts: string | null; readonly slice: Entry['slice'] }) {
  if (counts === null && !slice.prUrl) return null;
  return (
    <>
      {counts}
      {slice.prUrl ? <> {counts !== null && '· '}<PrBadge url={slice.prUrl} number={slice.prNumber} state={slice.prState} /></> : null}
    </>
  );
}
