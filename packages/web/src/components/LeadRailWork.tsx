import { isInFlight, needsOwner, sliceStatusOf, type SliceId, type SliceStatus } from '@relay-v3/contract';
import { ChevronRight } from 'lucide-react';
import { useMemo, useState, type ReactNode } from 'react';
import { useLastReady, useView } from '../transport/react';
import type { ViewValue } from '../transport/ws';
import { Badge } from '../ui/badge';
import { Button } from '../ui/button';
import { cn } from '../ui/cn';
import { SliceStatusBadge } from '../ui/status-badge';
import { SliceStatusDot } from '../ui/status-dot';
import { WorkTypeIcon } from '../ui/work-type-badge';
import { Row, Section } from './lead-rail-parts';

type WorkRailSlice = ViewValue<'workRail'>['active'][number];
interface RailSlice { readonly slice: WorkRailSlice; readonly status: SliceStatus }

/** The work rail's slices by where the rail shows them, each with its one status. */
interface RailWork {
  /** Waiting on the owner: shown under Needs you. */
  readonly owner: readonly RailSlice[];
  readonly queued: readonly RailSlice[];
  readonly running: readonly RailSlice[];
  readonly recent: readonly RailSlice[];
}

/**
 * Sorts the bounded `workRail` view by `sliceStatusOf` alone. A slice held for the system or stopped by the owner is
 * left off: the rail shows what needs the owner, and what is queued, running or just finished.
 */
function railWorkOf(value: ViewValue<'workRail'>): RailWork {
  const owner: RailSlice[] = [];
  const running: RailSlice[] = [];
  for (const slice of value.active) {
    const status = sliceStatusOf(slice);
    if (needsOwner(status)) owner.push({ slice, status });
    else if (isInFlight(status)) running.push({ slice, status });
  }
  const queued = value.queued.map((slice, index) => ({ slice, status: sliceStatusOf(slice, { queuePosition: index + 1 }) }));
  const recent = value.recent.map((slice) => ({ slice, status: sliceStatusOf(slice) }));
  return { owner, queued, running, recent };
}

/** The project's live work for the Lead rail, from the bounded `workRail` view; null until it first arrives. */
export function useRailWork(projectId: string): RailWork | null {
  const value = useLastReady(useView({ name: 'workRail', projectId }));
  return useMemo(() => (value === null ? null : railWorkOf(value)), [value]);
}

interface LeadRailWorkProps {
  readonly work: RailWork | null;
  /** Opens a slice in the screen's live slice slide-over. */
  readonly onOpenSlice: (sliceId: SliceId) => void;
}

/** Live work: Queued (in queue order), Running, then Recents (the last 4 finished), each a group the owner can fold. */
export function LeadRailWork({ work, onOpenSlice }: LeadRailWorkProps) {
  const queued = work?.queued ?? [];
  const running = work?.running ?? [];
  const recent = work?.recent ?? [];
  const open = (sliceId: SliceId) => () => onOpenSlice(sliceId);
  return (
    <Section
      title="Live work"
      count={queued.length + running.length}
      empty={work === null ? 'Loading…' : 'Nothing queued or running'}
      isEmpty={queued.length + running.length + recent.length === 0}
    >
      <Group title="Queued" count={queued.length}>
        {queued.map(({ slice, status }) => (
          <Row
            key={slice.sliceId}
            icon={<WorkTypeIcon slug={slice.workflowSlug} size="xs" />}
            label={slice.title}
            status={status.kind === 'queued' && status.queuePosition !== null && <Badge variant="outline" size="xs" className="tabular-nums">#{status.queuePosition}</Badge>}
            onClick={open(slice.sliceId)}
          />
        ))}
      </Group>
      <Group title="Running" count={running.length}>
        {running.map(({ slice, status }) => (
          <Row
            key={slice.sliceId}
            icon={<WorkTypeIcon slug={slice.workflowSlug} size="xs" />}
            label={slice.title}
            detail={slice.currentStep === null ? undefined : <Badge variant="secondary" size="xs" className="font-mono">{slice.currentStep}</Badge>}
            status={<RunningCue status={status} />}
            onClick={open(slice.sliceId)}
          />
        ))}
      </Group>
      <Group title="Recents" count={recent.length}>
        {recent.map(({ slice, status }) => (
          <Row
            key={slice.sliceId}
            icon={<WorkTypeIcon slug={slice.workflowSlug} size="xs" />}
            label={slice.title}
            status={<SliceStatusBadge status={status} size="xs" />}
            onClick={open(slice.sliceId)}
          />
        ))}
      </Group>
    </Section>
  );
}

/** A running slice's cue: a pulsing dot while it is built, a calm badge while it waits to retry. */
function RunningCue({ status }: { readonly status: SliceStatus }) {
  if (status.kind === 'building') return <SliceStatusDot kind="building" size="xs" label={status.label} />;
  return <SliceStatusBadge status={status} size="xs" />;
}

/** A foldable group inside Live work, left out while it has nothing in it. */
function Group({ title, count, children }: { readonly title: string; readonly count: number; readonly children: ReactNode }) {
  const [open, setOpen] = useState(true);
  if (count === 0) return null;
  return (
    <li>
      <section aria-label={title} className="flex flex-col gap-0.5">
        <Button
          variant="ghost"
          size="sm"
          aria-expanded={open}
          onClick={() => setOpen((shown) => !shown)}
          className="h-10 w-full justify-start gap-1 px-2 text-[11px] text-muted-foreground xl:h-7"
        >
          <ChevronRight aria-hidden className={cn('size-3 transition-transform', open && 'rotate-90')} />
          {title}
          <span className="tabular-nums">{count}</span>
        </Button>
        {open && <ul className="flex flex-col gap-0.5">{children}</ul>}
      </section>
    </li>
  );
}
