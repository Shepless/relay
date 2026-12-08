import type { MilestoneId, SliceId, SliceStatus } from '@relay-v3/contract';
import { ChevronRight, Flag, ListTree, SquareKanban } from 'lucide-react';
import { useMemo, useState } from 'react';
import { useLastReady, useView } from '../transport/react';
import { Badge, type BadgeVariant } from '../ui/badge';
import { Button } from '../ui/button';
import { cn } from '../ui/cn';
import type { RoadmapItem } from './chat-exchanges';
import { cardHead, InlineCard } from './InlineCard';
import {
  cardGroups, cardMode, checksLine, mergedLine, netChanges, scopeIds, stateBreakdown, stepLabel, summaryLine, timingLine,
  type CardMode, type Changes, type Group, type Mark, type Row, type ScopeSlice,
} from './roadmap-card-model';
import { SLICE_STATUS_DOT, SliceStatusBadge, WorkTypeBadge } from './WorkTypeBadge';

/**
 * What one Lead exchange did to the roadmap, live: one card, in one of four modes by how much changed (a slice's full
 * card, compact rows, milestone groups, or a milestone's card). The card reads exactly the ids its changes name through
 * one `roadmapScope` subscription, held while it is mounted, so it updates in place as the slices move.
 */

/** The ids a card names, for the Roadmap to open on. */
interface RoadmapTarget {
  readonly sliceIds: readonly SliceId[];
  readonly milestoneIds: readonly MilestoneId[];
}

interface LiveRoadmapCardProps {
  readonly projectId: string;
  /** The exchange's `roadmap_changes` items, netted here into one set of changes. */
  readonly items: readonly RoadmapItem[];
  readonly onOpenSlice: (sliceId: SliceId) => void;
  readonly onOpenRoadmap: (target: RoadmapTarget) => void;
}

/** Rows a milestone group shows before "Show all N". */
const SHOWN_ROWS = 8;

const MARK_VARIANT: Readonly<Record<Mark, BadgeVariant>> = { '+': 'success', '~': 'info', '−': 'destructive' };

export function LiveRoadmapCard({ items, ...props }: LiveRoadmapCardProps) {
  const changes = useMemo(() => netChanges(items), [items]);
  const mode = cardMode(changes);
  // changes that net to nothing (created, then removed) draw no card and hold no view
  return mode === null ? null : <ScopedCard mode={mode} changes={changes} {...props} />;
}

function ScopedCard({ mode, changes, projectId, onOpenSlice, onOpenRoadmap }: Omit<LiveRoadmapCardProps, 'items'> & { readonly mode: CardMode; readonly changes: Changes }) {
  const ids = useMemo(() => scopeIds(changes), [changes]);
  const view = useView({ name: 'roadmapScope', projectId, ...ids });
  const scope = useLastReady(view);
  // while a changed id set loads, the last view lacks the new ids: nothing reads as removed until it is read again
  const loaded = view.status === 'ready';
  const groups = useMemo(() => cardGroups(changes, scope, loaded), [changes, scope, loaded]);
  const open = { onOpenSlice, onOpenRoadmap: () => onOpenRoadmap(ids) };
  switch (mode) {
    case 'slice': {
      const row = groups.flatMap((group) => group.rows)[0];
      return row === undefined ? null : <SliceModeCard row={row} milestone={groups.find((group) => group.mark !== null) ?? null} {...open} />;
    }
    case 'milestone':
      return groups[0] === undefined ? null : <MilestoneModeCard group={groups[0]} onOpenRoadmap={open.onOpenRoadmap} />;
    default:
      return <ChangesCard mode={mode} changes={changes} groups={groups} {...open} />;
  }
}

interface Opens {
  readonly onOpenSlice: (sliceId: SliceId) => void;
  readonly onOpenRoadmap: () => void;
}

function OpenInRoadmap({ onOpenRoadmap }: { readonly onOpenRoadmap: () => void }) {
  return (
    <div>
      <Button variant="outline" size="sm" onClick={onOpenRoadmap}>
        Open in Roadmap
      </Button>
    </div>
  );
}

function MarkBadge({ mark }: { readonly mark: Mark }) {
  return (
    <Badge variant={MARK_VARIANT[mark]} aria-label={mark === '+' ? 'Added' : mark === '~' ? 'Edited' : 'Removed'} className="w-5 shrink-0 justify-center rounded-sm px-0 font-mono">
      {mark}
    </Badge>
  );
}

/** A title kept to one line at any width; the whole of it on hover. */
function Title({ text, removed, className }: { readonly text: string; readonly removed: boolean; readonly className?: string }) {
  return (
    <span title={text} className={cn('min-w-0 truncate', removed && 'text-muted-foreground line-through', className)}>
      {text}
    </span>
  );
}

/** A milestone changed beside its slices: what happened to it, said quietly in one line. */
function MilestoneLine({ group }: { readonly group: Group }) {
  return (
    <div className="flex min-w-0 items-center gap-2 text-sm text-muted-foreground">
      {group.mark !== null && <MarkBadge mark={group.mark} />}
      {group.code !== null && <span className="shrink-0 font-mono text-xs">{group.code}</span>}
      <Title text={group.title} removed={group.mark === '−'} />
    </div>
  );
}

/** One slice: the full live card, with its steps, how long it took and its checks; its milestone too when that changed. */
function SliceModeCard({ row, milestone, onOpenSlice, onOpenRoadmap }: Opens & { readonly row: Row; readonly milestone: Group | null }) {
  const { live, status } = row;
  const aside = row.code === null ? undefined : <span className="font-mono">{row.code}</span>;
  return (
    <InlineCard icon={<SquareKanban />} {...cardHead('highlight', 'Slice', aside)}>
      <div className="flex min-w-0 flex-wrap items-center gap-2">
        {row.workflowSlug !== null && <WorkTypeBadge slug={row.workflowSlug} />}
        {status === null ? <Badge variant="secondary">{row.mark === '−' ? 'Removed' : 'Loading…'}</Badge> : <SliceStatusBadge status={status} />}
      </div>
      {milestone !== null && <MilestoneLine group={milestone} />}
      <div className="flex min-w-0 items-center gap-2">
        <MarkBadge mark={row.mark} />
        {live === null ? (
          <Title text={row.title} removed={row.mark === '−'} className="font-semibold" />
        ) : (
          <button type="button" className="flex min-w-0 cursor-pointer text-left font-semibold hover:underline" onClick={() => onOpenSlice(row.sliceId)}>
            <Title text={row.title} removed={false} />
          </button>
        )}
      </div>
      {live !== null && status !== null && <SliceLive slice={live} status={status} onOpen={() => onOpenSlice(row.sliceId)} />}
      <OpenInRoadmap onOpenRoadmap={onOpenRoadmap} />
    </InlineCard>
  );
}

function SliceLive({ slice, status, onOpen }: { readonly slice: ScopeSlice; readonly status: SliceStatus; readonly onOpen: () => void }) {
  const timing = timingLine(slice, status, Date.now());
  const checks = checksLine(slice.checks);
  return (
    <>
      {slice.outcome !== '' && <p className="text-sm break-words text-muted-foreground">{slice.outcome}</p>}
      <Stepper steps={slice.steps} />
      {timing !== null && <p className="text-xs text-muted-foreground tabular-nums">{timing}</p>}
      {checks !== null && (
        <button type="button" className="cursor-pointer self-start text-left text-xs text-muted-foreground hover:text-foreground" onClick={onOpen}>
          {checks} ›
        </button>
      )}
    </>
  );
}

const STEP_DOT: Readonly<Record<ScopeSlice['steps'][number]['status'], string>> = {
  pending: 'border border-muted-foreground bg-transparent',
  running: 'bg-primary motion-safe:animate-pulse',
  succeeded: 'bg-success',
  failed: 'bg-destructive',
  waiting: 'bg-warning',
  skipped: 'bg-muted-foreground/40',
};

/** The slice's workflow steps as they stand; a repair step only once it has run. It wraps rather than scroll sideways. */
function Stepper({ steps }: { readonly steps: ScopeSlice['steps'] }) {
  const shown = steps.filter((step) => !(step.type === 'repair' && step.status === 'pending'));
  if (shown.length === 0) return null;
  return (
    <ol aria-label="Steps" className="flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-1 text-xs">
      {shown.map((step, at) => (
        <li key={step.name} data-step={step.name} data-status={step.status} className="flex items-center gap-1.5">
          {at > 0 && <ChevronRight aria-hidden className="size-3 text-muted-foreground" />}
          <span aria-hidden className={cn('size-2 shrink-0 rounded-full', STEP_DOT[step.status])} />
          <span className={cn(step.status === 'running' ? 'font-medium text-foreground' : 'text-muted-foreground')}>{stepLabel(step.name)}</span>
        </li>
      ))}
    </ol>
  );
}

/** A slice as one compact row: what happened to it, where it stands, its place and title. */
function SliceRow({ row, onOpenSlice }: { readonly row: Row; readonly onOpenSlice: (sliceId: SliceId) => void }) {
  const { status } = row;
  const body = (
    <>
      <MarkBadge mark={row.mark} />
      {status !== null && <span aria-hidden className={cn('size-2 shrink-0 rounded-full', SLICE_STATUS_DOT[status.kind])} />}
      {row.code !== null && <span className="shrink-0 font-mono text-xs text-muted-foreground">{row.code}</span>}
      <Title text={row.title} removed={row.mark === '−'} className="flex-1" />
      {status !== null && <SliceStatusBadge status={status} className="shrink-0" />}
    </>
  );
  return (
    <li data-slice={row.sliceId} className="min-w-0">
      {status === null ? (
        <div className="flex min-w-0 items-center gap-2 px-3 py-2 text-sm">{body}</div>
      ) : (
        <button type="button" className="flex w-full min-w-0 cursor-pointer items-center gap-2 px-3 py-2 text-left text-sm hover:bg-accent" onClick={() => onOpenSlice(row.sliceId)}>
          {body}
        </button>
      )}
    </li>
  );
}

function SliceRows({ rows, onOpenSlice }: { readonly rows: readonly Row[]; readonly onOpenSlice: (sliceId: SliceId) => void }) {
  return (
    <ul className="flex min-w-0 flex-col divide-y divide-border rounded-md border border-border">
      {rows.map((row) => <SliceRow key={row.sliceId} row={row} onOpenSlice={onOpenSlice} />)}
    </ul>
  );
}

/** 2–5 slices as compact rows under their milestone when it changed too; more as collapsed milestone groups under a summary line. */
function ChangesCard({ mode, changes, groups, onOpenSlice, onOpenRoadmap }: Opens & { readonly mode: 'rows' | 'grouped'; readonly changes: Changes; readonly groups: readonly Group[] }) {
  const merged = mergedLine(groups.flatMap((group) => group.rows));
  return (
    <InlineCard icon={<ListTree />} {...cardHead('highlight', 'Roadmap changes', merged ?? undefined)}>
      {mode === 'rows' ? (
        <>
          {groups.map((group) => group.mark !== null && <MilestoneLine key={group.milestoneId} group={group} />)}
          <SliceRows rows={groups.flatMap((group) => group.rows)} onOpenSlice={onOpenSlice} />
        </>
      ) : (
        <>
          <p className="text-sm text-muted-foreground">{summaryLine(changes)}</p>
          <ul className="flex min-w-0 flex-col gap-2">
            {groups.map((group) => <MilestoneGroup key={group.milestoneId} group={group} onOpenSlice={onOpenSlice} />)}
          </ul>
        </>
      )}
      <OpenInRoadmap onOpenRoadmap={onOpenRoadmap} />
    </InlineCard>
  );
}

function MilestoneGroup({ group, onOpenSlice }: { readonly group: Group; readonly onOpenSlice: (sliceId: SliceId) => void }) {
  const [open, setOpen] = useState(false);
  const [all, setAll] = useState(false);
  const head = (
    <>
      {group.mark !== null && <MarkBadge mark={group.mark} />}
      {group.code !== null && <span className="shrink-0 font-mono text-xs text-muted-foreground">{group.code}</span>}
      <Title text={group.title} removed={group.mark === '−'} className="flex-1 font-medium" />
    </>
  );
  const frame = 'flex w-full min-w-0 items-center gap-2 rounded-md border border-border px-3 py-2 text-left text-sm';
  // a milestone changed without slices has nothing to open: its row says where it stands instead
  if (group.rows.length === 0) {
    return (
      <li data-milestone={group.milestoneId} className="min-w-0">
        <div className={frame}>
          {head}
          <MilestoneStatus live={group.live} />
        </div>
      </li>
    );
  }
  const rows = all ? group.rows : group.rows.slice(0, SHOWN_ROWS);
  return (
    <li data-milestone={group.milestoneId} className="min-w-0">
      <button type="button" aria-expanded={open} className={cn(frame, 'cursor-pointer hover:bg-accent')} onClick={() => setOpen(!open)}>
        <ChevronRight aria-hidden className={cn('size-4 shrink-0 text-muted-foreground transition-transform', open && 'rotate-90')} />
        {head}
        <span className="shrink-0 text-xs text-muted-foreground tabular-nums">{group.rows.length}</span>
      </button>
      {open && (
        <div className="mt-2 flex min-w-0 flex-col gap-2 pl-3">
          <SliceRows rows={rows} onOpenSlice={onOpenSlice} />
          {!all && group.rows.length > SHOWN_ROWS && (
            <div>
              <Button variant="ghost" size="sm" onClick={() => setAll(true)}>
                Show all {group.rows.length}
              </Button>
            </div>
          )}
        </div>
      )}
    </li>
  );
}

const MILESTONE_STATUS: Readonly<Record<NonNullable<Group['live']>['status'], { readonly word: string; readonly variant: BadgeVariant }>> = {
  scoped: { word: 'Scoped', variant: 'outline' },
  active: { word: 'Active', variant: 'highlight' },
  shipped: { word: 'Shipped', variant: 'success' },
};

function MilestoneStatus({ live }: { readonly live: Group['live'] }) {
  if (live === null) return null;
  const { word, variant } = MILESTONE_STATUS[live.status];
  return <Badge variant={variant} className="shrink-0">{word}</Badge>;
}

/** A milestone alone: its status and how its slices stand now. */
function MilestoneModeCard({ group, onOpenRoadmap }: { readonly group: Group; readonly onOpenRoadmap: () => void }) {
  const { live } = group;
  const aside = group.code === null ? undefined : <span className="font-mono">{group.code}</span>;
  return (
    <InlineCard icon={<Flag />} {...cardHead('highlight', 'Milestone', aside)}>
      <div className="flex min-w-0 items-center gap-2">
        {group.mark !== null && <MarkBadge mark={group.mark} />}
        <Title text={group.title} removed={group.mark === '−'} className="font-semibold" />
        <MilestoneStatus live={live} />
      </div>
      {live !== null && (
        <p className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
          {live.stateCounts.total === 0
            ? 'No slices yet'
            : stateBreakdown(live.stateCounts).map((part) => (
                <span key={part.label} className="flex items-center gap-1.5">
                  <span aria-hidden className={cn('size-2 rounded-full', SLICE_STATUS_DOT[part.kind])} />
                  {part.label}
                </span>
              ))}
        </p>
      )}
      <OpenInRoadmap onOpenRoadmap={onOpenRoadmap} />
    </InlineCard>
  );
}
