import { isDone, type MilestoneId, type SliceId } from '@relay-v3/contract';
import { ChevronDown, ChevronsUpDown } from 'lucide-react';
import { useState } from 'react';
import { Button } from '../ui/button';
import { ButtonGroup } from '../ui/button-group';
import { cn } from '../ui/cn';
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle, SheetTrigger } from '../ui/sheet';
import { SliceStatusDot } from '../ui/status-dot';
import { WorkTypeIcon } from '../ui/work-type-badge';
import { ArchivedMilestones, HIGHLIGHT, MilestoneAttachments, MilestoneMenu, MilestoneProgress, type ArchivedPlan } from './MilestoneParts';
import { cueOf, type Entry, type Milestone, type PlanIndex } from './WorkBoard';
import { SCOPES, cleared, matches, narrows, type WorkFilter } from './WorkFilters';

/**
 * The phone Roadmap: a sticky Milestone Switcher naming the milestone shown (a bottom sheet picks another, live or
 * archived), then its slices one per spacious row, the done ones folded behind `Done · N`.
 */

interface PhoneRoadmapProps {
  readonly projectId: string;
  readonly milestones: readonly Milestone[];
  /** The milestone shown; none while the live roadmap has none. */
  readonly milestone: Milestone | undefined;
  readonly onChoose: (milestoneId: MilestoneId) => void;
  readonly index: PlanIndex;
  readonly filter: WorkFilter;
  readonly onFilter: (filter: WorkFilter) => void;
  readonly archived: ArchivedPlan;
  readonly archiveBusy: boolean;
  readonly onArchive: (milestone: Milestone) => void;
  readonly onUnarchive: (milestone: Milestone) => void;
  readonly onOpen: (sliceId: SliceId) => void;
  readonly highlighted: ReadonlySet<SliceId>;
}

export function PhoneRoadmap({ projectId, milestones, milestone, onChoose, index, filter, onFilter, archived, archiveBusy, onArchive, onUnarchive, onOpen, highlighted }: PhoneRoadmapProps) {
  const [picking, setPicking] = useState(false);
  const showingArchived = filter.scope === 'archived';
  // The live milestone the header acts on; none while the archive is shown.
  const shown = showingArchived ? undefined : milestone;
  const label = showingArchived ? 'Archived milestones' : milestone === undefined ? 'No milestones yet' : milestone.code === null ? milestone.title : `${milestone.code} · ${milestone.title}`;
  return (
    <div className="flex min-w-0 flex-col gap-3">
      <div className="sticky top-0 z-10 -mx-3 flex items-center gap-2 border-b border-border bg-background/95 px-3 py-2 backdrop-blur">
        <Sheet open={picking} onOpenChange={setPicking}>
          <SheetTrigger asChild>
            <Button variant="outline" aria-label={`Switch milestone: ${label}`} className="h-auto min-h-11 min-w-0 flex-1 cursor-pointer justify-between gap-2 py-1.5 text-left">
              <span className="flex min-w-0 flex-col gap-1">
                <span className="truncate text-sm font-semibold">{label}</span>
                {shown !== undefined && <MilestoneProgress milestone={shown} />}
              </span>
              <ChevronsUpDown className="text-muted-foreground" />
            </Button>
          </SheetTrigger>
          <SheetContent side="bottom" className="gap-3">
            <SheetHeader className="pb-0">
              <SheetTitle>Milestones</SheetTitle>
              <SheetDescription className="sr-only">Pick the milestone the Roadmap shows.</SheetDescription>
            </SheetHeader>
            <div className="flex flex-col gap-3 px-4">
              <ButtonGroup label="Milestones shown" options={SCOPES} value={filter.scope} onChange={(scope) => onFilter({ ...filter, scope })} fill />
              {showingArchived ? <p className="text-[13px] text-muted-foreground">Archived milestones are listed on the Roadmap.</p>
                : milestones.length === 0 ? <p className="text-[13px] text-muted-foreground">The roadmap has no milestones yet.</p>
                : (
                <ul aria-label="Active milestones" className="flex flex-col gap-2">
                  {milestones.map((each) => (
                    <li key={each.milestoneId}>
                      <button
                        type="button"
                        aria-current={each.milestoneId === milestone?.milestoneId ? 'true' : undefined}
                        onClick={() => (onChoose(each.milestoneId), setPicking(false))}
                        className={cn(
                          'flex w-full cursor-pointer flex-col gap-1.5 rounded-xl border border-border bg-card px-3.5 py-3 text-left outline-none focus-visible:outline-2 focus-visible:outline-ring/60',
                          each.milestoneId === milestone?.milestoneId && 'border-primary/35 bg-primary/6',
                        )}
                      >
                        <span className="flex min-w-0 items-center gap-2">
                          {each.code !== null && <span className="shrink-0 font-mono text-[11px] text-muted-foreground">{each.code}</span>}
                          <span className="min-w-0 truncate text-sm font-medium">{each.title}</span>
                        </span>
                        <MilestoneProgress milestone={each} />
                      </button>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          </SheetContent>
        </Sheet>
        {shown !== undefined && <MilestoneMenu milestone={shown} onArchive={onArchive} />}
      </div>
      {shown !== undefined && <MilestoneAttachments key={`attachments-${shown.milestoneId}`} projectId={projectId} milestone={shown} />}
      {showingArchived ? <ArchivedMilestones archived={archived} busy={archiveBusy} onUnarchive={onUnarchive} />
        : milestone === undefined ? <p className="text-[13px] text-muted-foreground">The roadmap has no milestones yet.</p>
          : <PhoneRows key={milestone.milestoneId} milestone={milestone} index={index} filter={filter} onFilter={onFilter} onOpen={onOpen} highlighted={highlighted} />}
    </div>
  );
}

type RowsProps = Pick<PhoneRoadmapProps, 'index' | 'filter' | 'onFilter' | 'onOpen' | 'highlighted'> & { readonly milestone: Milestone };

/** The matching slices not yet done, then `Done · N` folding the merged and released ones. */
function PhoneRows({ milestone, index, filter, onFilter, onOpen, highlighted }: RowsProps) {
  const entries = milestone.slices.flatMap((slice) => {
    const entry = index.entries.get(slice.sliceId);
    return entry !== undefined && matches(entry, filter) ? [entry] : [];
  });
  const done = entries.filter((entry) => isDone(entry.status));
  const open = entries.filter((entry) => !isDone(entry.status));
  const autoExpand = done.length > 0 && (
    filter.status === 'done'
    || (open.length === 0 && narrows(filter))
    || done.some((entry) => highlighted.has(entry.slice.sliceId))
  );
  const [showDone, setShowDone] = useState(autoExpand);
  const [wasAuto, setWasAuto] = useState(autoExpand);
  if (autoExpand !== wasAuto) {
    setWasAuto(autoExpand);
    setShowDone(autoExpand);
  }
  if (entries.length === 0) {
    if (milestone.slices.length === 0) return <p className="text-[13px] text-muted-foreground">This milestone has no slices yet.</p>;
    return (
      <div className="flex flex-col items-start gap-2 text-[13px] text-muted-foreground">
        <p>No slices here match your filters.</p>
        <Button size="sm" variant="outline" className="cursor-pointer" onClick={() => onFilter(cleared(filter))}>Clear filters</Button>
      </div>
    );
  }
  const row = (entry: Entry) => <li key={entry.slice.sliceId}><PhoneRow entry={entry} index={index} onOpen={onOpen} highlighted={highlighted.has(entry.slice.sliceId)} /></li>;
  return (
    <div className="flex flex-col gap-2.5">
      {open.length > 0 && <ul className="flex flex-col gap-2.5">{open.map(row)}</ul>}
      {done.length > 0 && (
        <>
          <Button variant="ghost" aria-expanded={showDone} onClick={() => setShowDone(!showDone)} className="h-9 cursor-pointer self-start px-2 text-muted-foreground">
            Done · {done.length}
            <ChevronDown className={cn('transition-transform motion-reduce:transition-none', showDone && 'rotate-180')} />
          </Button>
          {showDone && <ul aria-label="Done slices" className="flex flex-col gap-2.5">{done.map(row)}</ul>}
        </>
      )}
    </div>
  );
}

/** A spacious row: status dot and type icon, a two-line title, then one cue (else its status). */
function PhoneRow({ entry, index, onOpen, highlighted }: { readonly entry: Entry; readonly index: PlanIndex; readonly onOpen: (sliceId: SliceId) => void; readonly highlighted: boolean }) {
  const { slice, code, status } = entry;
  const cue = cueOf(entry, index);
  return (
    <button
      type="button"
      data-slice={slice.sliceId}
      data-highlighted={highlighted || undefined}
      onClick={() => onOpen(slice.sliceId)}
      className={cn(
        'flex w-full cursor-pointer items-start gap-3 rounded-xl border border-border bg-card p-3.5 text-left outline-none focus-visible:outline-2 focus-visible:outline-ring/60',
        highlighted && HIGHLIGHT,
      )}
    >
      <span className="flex shrink-0 items-center gap-2 pt-0.5">
        <SliceStatusDot kind={status.kind} label={status.label} />
        <WorkTypeIcon slug={slice.workflowSlug} />
      </span>
      <span className="flex min-w-0 flex-1 flex-col gap-1">
        <span className="line-clamp-2 text-sm font-medium break-words">{slice.title}</span>
        <span className="truncate font-mono text-[11px] text-muted-foreground">{code} · {cue === null ? status.label : cue.text}</span>
      </span>
    </button>
  );
}
