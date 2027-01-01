import { describeSurface } from '../transport/error';
import type { MilestoneId, SliceId } from '@relay-v3/contract';
import { useMemo, useState } from 'react';
import { useLastReady, useView } from '../transport/react';
import { cn } from '../ui/cn';
import type { RoadmapItem } from './chat-exchanges';
import { cardHead, CardError, InlineCard } from './InlineCard';
import { Skeleton } from './relay/Extras';
import { plainTitle } from './display-subject';
import { Button } from './relay/Button';
import { Icon } from './relay/Icon';
import { LiveSliceCard } from './SliceCard';
import { MILESTONE_STATUS_TONE, SLICE_STATUS_TONE, StatusBadge, StatusDot } from './relay/Status';
import {
  cardGroups, cardMode, mergedLine, netChanges, scopeIds, stateBreakdown, summaryLine,
  type CardMode, type Changes, type Group, type Mark, type Row,
} from './roadmap-card-model';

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
  readonly readOnly?: boolean;
  readonly projectId: string;
  /** The exchange's `roadmap_changes` items, netted here into one set of changes. */
  readonly items: readonly RoadmapItem[];
  readonly onOpenSlice: (sliceId: SliceId) => void;
  readonly onOpenRoadmap: (target: RoadmapTarget) => void;
}

/** Rows a milestone group shows before "Show all N". */
const SHOWN_ROWS = 8;

const MARK_WORD: Readonly<Record<Mark, string>> = { '+': 'Added', '~': 'Edited', '−': 'Removed' };

export function LiveRoadmapCard({ items, ...props }: LiveRoadmapCardProps) {
  const changes = useMemo(() => netChanges(items), [items]);
  const mode = cardMode(changes);
  // changes that net to nothing (created, then removed) draw no card and hold no view
  return mode === null ? null : <ScopedCard mode={mode} changes={changes} {...props} />;
}

function ScopedCard({ mode, changes, projectId, readOnly, onOpenSlice, onOpenRoadmap }: Omit<LiveRoadmapCardProps, 'items'> & { readonly mode: CardMode; readonly changes: Changes }) {
  const ids = useMemo(() => scopeIds(changes), [changes]);
  const view = useView({ name: 'roadmapScope', projectId, ...ids });
  const scope = useLastReady(view);
  // while a changed id set loads, the last view lacks the new ids: nothing reads as removed until it is read again
  const loaded = view.status === 'ready';
  const groups = useMemo(() => cardGroups(changes, scope, loaded), [changes, scope, loaded]);
  const open = { onOpenSlice, onOpenRoadmap: () => onOpenRoadmap(ids) };
  if (view.status === 'error') {
    return (
      <InlineCard icon={<Icon name="square-kanban" />} {...cardHead('highlight', 'Roadmap changes')}>
        <CardError error={describeSurface(view.failure)} />
        <OpenInRoadmap onOpenRoadmap={open.onOpenRoadmap} />
      </InlineCard>
    );
  }
  switch (mode) {
    case 'slice': {
      const row = groups.flatMap((group) => group.rows)[0];
      if (!row) return null;
      const milestone = groups.find(group => group.mark !== null);
      const context = milestone && <MilestoneLine group={milestone} marked={false} />;
      return row.live ? (
        <LiveSliceCard slice={row.live} projectId={loaded ? projectId : null} readOnly={readOnly} code={row.code} open={() => onOpenSlice(row.sliceId)}>
          {context}
        </LiveSliceCard>
      ) : (
        <InlineCard icon={<Icon name="square-kanban" />} {...cardHead('highlight', plainTitle(row.title))}>
          {context}
          <SliceFallback removed={row.mark === '−'} />
          <OpenInRoadmap onOpenRoadmap={open.onOpenRoadmap} />
        </InlineCard>
      );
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
    <div className="max-md:[&>button]:w-full">
      <Button variant="ghost" className="rounded-full" size="sm" iconRight="arrow-right" onClick={onOpenRoadmap}>
        Open roadmap
      </Button>
    </div>
  );
}

function MarkBadge({ mark }: { readonly mark: Mark }) {
  return (
    <span role="img" aria-label={MARK_WORD[mark]} className="code inline-flex shrink-0 text-muted-foreground">
      {mark}
    </span>
  );
}

function SliceFallback({ removed }: { readonly removed: boolean }) {
  return removed ? <span className="caption">Removed</span> : <div aria-busy="true" aria-label="Loading slice"><Skeleton className="shimmer h-4 w-16 motion-safe:animate-none" /></div>;
}

function Title({ text, removed, className }: { readonly text: string; readonly removed: boolean; readonly className?: string }) {
  const title = plainTitle(text);
  return (
    <span title={title} className={cn('min-w-0 truncate', removed && 'text-muted-foreground line-through', className)}>
      {title}
    </span>
  );
}

/** A milestone changed beside its slices: what happened to it, said quietly in one line. */
function MilestoneLine({ group, marked = true }: { readonly group: Group; readonly marked?: boolean }) {
  return (
    <div className="small flex min-w-0 items-center gap-2 text-muted-foreground">
      {marked && group.mark !== null && <MarkBadge mark={group.mark} />}
      {group.code !== null && <span className="caption shrink-0">{group.code}</span>}
      <Title text={group.title} removed={group.mark === '−'} />
    </div>
  );
}

function SliceRow({ row, onOpenSlice }: { readonly row: Row; readonly onOpenSlice: (sliceId: SliceId) => void }) {
  const { status } = row;
  const body = <>
    <MarkBadge mark={row.mark} />
    {row.code && <span className="caption hidden shrink-0 text-muted-foreground md:inline">{row.code}</span>}
    <Title text={row.title} removed={row.mark === '−'} className="flex-1" />
    {status && <span className="caption flex shrink-0 items-center gap-1.5 text-muted-foreground">
      <StatusDot tone={SLICE_STATUS_TONE[status.kind]} />{status.label}
    </span>}
  </>;
  const frame = 'flex w-full min-w-0 items-center justify-start gap-2 px-1 text-left font-normal touch-row';
  return (
    <li data-slice={row.sliceId} className="min-w-0">
      {status ? <Button variant="ghost" className={frame} onClick={() => onOpenSlice(row.sliceId)}>{body}</Button>
        : <div className={cn(frame, 'h-8')}>{body}</div>}
    </li>
  );
}

function SliceRows({ rows, onOpenSlice }: { readonly rows: readonly Row[]; readonly onOpenSlice: (sliceId: SliceId) => void }) {
  return (
    <ul className="flex min-w-0 flex-col divide-y divide-hairline overflow-hidden">
      {rows.map((row) => <SliceRow key={row.sliceId} row={row} onOpenSlice={onOpenSlice} />)}
    </ul>
  );
}

function milestoneTitle(group: Group) {
  return [group.code, plainTitle(group.title)].filter(Boolean).join(' · ');
}

/** 2–5 slices as compact rows under their milestone when it changed too; more as collapsed milestone groups under a summary line. */
function ChangesCard({ mode, changes, groups, onOpenSlice, onOpenRoadmap }: Opens & { readonly mode: 'rows' | 'grouped'; readonly changes: Changes; readonly groups: readonly Group[] }) {
  const single = mode === 'rows' && groups.length === 1 ? groups[0] : undefined;
  const heading = single?.title ? milestoneTitle(single) : 'Roadmap changes';
  const merged = mergedLine(groups.flatMap((group) => group.rows));
  return (
    <InlineCard icon={<Icon name="square-kanban" />} badge={<>
      {single?.mark && <MarkBadge mark={single.mark} />}
      <strong className="min-w-0 flex-1">{heading}</strong>
      <span className="caption text-muted-foreground">{merged}</span>
    </>}>
      {mode === 'rows' ? (
        <>
          {!single && groups.map((group) => group.mark !== null && <MilestoneLine key={group.milestoneId} group={group} />)}
          <SliceRows rows={groups.flatMap((group) => group.rows)} onOpenSlice={onOpenSlice} />
        </>
      ) : (
        <>
          <p className="small text-muted-foreground">{summaryLine(changes)}</p>
          <ul className="flex min-w-0 flex-col gap-2">
            {groups.map((group) => <MilestoneGroup key={group.milestoneId ?? 'quick'} group={group} onOpenSlice={onOpenSlice} />)}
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
      {group.code !== null && <span className="caption shrink-0 text-muted-foreground">{group.code}</span>}
      <Title text={group.title} removed={group.mark === '−'} className="flex-1 font-medium" />
    </>
  );
  const frame = 'small flex min-h-11 w-full min-w-0 items-center gap-2 rounded-md px-1 py-1 text-left md:min-h-0';
  // a milestone changed without slices has nothing to open: its row says where it stands instead
  if (group.rows.length === 0) {
    return (
      <li data-milestone={group.milestoneId ?? 'quick'} className="min-w-0">
        <div className={frame}>
          {head}
          <MilestoneStatus live={group.live} />
        </div>
      </li>
    );
  }
  const rows = all ? group.rows : group.rows.slice(0, SHOWN_ROWS);
  return (
    <li data-milestone={group.milestoneId ?? 'quick'} className="min-w-0">
      <button type="button" aria-expanded={open} className={cn(frame, 'cursor-pointer hover:bg-secondary focus-visible:outline-2 focus-visible:outline-primary')} onClick={() => setOpen(!open)}>
        <Icon name="chevron-right" className={cn('text-muted-foreground transition-transform', open && 'rotate-90')} />
        {head}
        <span className="caption shrink-0 text-muted-foreground">{group.rows.length}</span>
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

function MilestoneStatus({ live }: { readonly live: Group['live'] }) {
  if (live === null) return null;
  const { word, tone } = MILESTONE_STATUS_TONE[live.status];
  return <StatusBadge tone={tone} icon={false}>{word}</StatusBadge>;
}

/** A milestone alone: its status and how its slices stand now. */
function MilestoneModeCard({ group, onOpenRoadmap }: { readonly group: Group; readonly onOpenRoadmap: () => void }) {
  const { live } = group;
  return (
    <InlineCard icon={<Icon name="square-kanban" />} badge={<>
      {group.mark !== null && <MarkBadge mark={group.mark} />}
      <Title text={milestoneTitle(group)} removed={group.mark === '−'} className="flex-1 font-semibold" />
      <MilestoneStatus live={live} />
    </>}>
      {live !== null && (
        <p className="caption flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1 text-muted-foreground">
          {live.stateCounts.total === 0
            ? 'No slices yet'
            : stateBreakdown(live.stateCounts).map((part) => (
                <span key={part.label} className="flex items-center gap-1.5">
                  <StatusDot tone={SLICE_STATUS_TONE[part.kind]} />
                  {part.label}
                </span>
              ))}
        </p>
      )}
      <OpenInRoadmap onOpenRoadmap={onOpenRoadmap} />
    </InlineCard>
  );
}
