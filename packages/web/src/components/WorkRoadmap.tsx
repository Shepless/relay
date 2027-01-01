import type { MilestoneId, SliceId } from '@relay-v3/contract';
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useView } from '../transport/react';
import { BuildReady, plannedIn } from './BuildReady';
import { ArchivedMilestones, HIGHLIGHT, MilestoneAttachments, MilestoneMenu, MilestoneProgress, shownMilestoneCode, type ArchivedPlan, type MilestoneArchive } from './MilestoneParts';
import { MilestoneBranch } from './MilestoneBranch';
import { PhoneRoadmap } from './PhoneRoadmap';
import { Button, ButtonGroup } from './relay/Button';
import { Input } from './relay/Form';
import { Icon } from './relay/Icon';
import { Row, Spacer, Text } from './relay/Layout';
import { EmptyState } from './relay/Panel';
import { SegmentedControl } from './relay/SegmentedControl';
import { MILESTONE_STATUS_TONE } from './relay/Status';
import { MasterDetail, Rail, RailItem, RailLabel } from './relay/Templates';
import { QuickTaskRailItem, QuickTaskSection } from './QuickTaskSection';
import { RoadmapGraph } from './RoadmapGraph';
import { SliceRow, WorkRows, WorkStatus } from './SliceRow';
import { PullSection, SliceDetailPane } from './SliceSlideOver';
import { TicketLink } from './TicketLink';
import { cn } from '../ui/cn';
import { BELOW_MD, useMediaQuery } from '../ui/use-media-query';
import { cleared, matchingEntries, SliceFilters, type WorkFilter } from './WorkFilters';
import { WorktreesRailItem } from './worktrees/WorktreeEntry';
import { Parallelism, shownWaves, WaveCue, WaveGroups } from './WorkWaves';
import { PullContext, pullIndex, sliceDetailOf, type Entry, type Milestone, type Plan, type PlanIndex } from './work-index';

/**
 * The Roadmap: on a desktop a `MasterDetail` with the live milestones in its rail and the chosen one's slices as
 * flat `StatusRow`s, grouped by wave, or as a dependency graph, or the archived milestones with Unarchive; on a phone, the
 * milestone list that drills into a `DrillPage` (`PhoneRoadmap`). A row opens its slice; its hover action builds,
 * stops or retries it in place. The owner's filters narrow the rows.
 */

type Mode = 'list' | 'waves' | 'graph';
const MODES: readonly { readonly value: Mode; readonly label: string }[] = [{ value: 'list', label: 'List' }, { value: 'waves', label: 'Waves' }, { value: 'graph', label: 'Graph' }];

/** The layouts the milestone offers (Waves only while it has waves to show) and the one drawn: the pick, else List. */
function layoutsOf(milestone: Milestone, picked: Mode) {
  const modes = MODES.filter((each) => each.value !== 'waves' || shownWaves(milestone) !== null);
  return { modes, shownMode: modes.some((each) => each.value === picked) ? picked : 'list' };
}

/** The milestone shown before the owner picks one: the first active, else the first not shipped, else the first. */
const firstShown = (plan: Pick<Plan, 'milestones'>): Milestone | undefined =>
  plan.milestones.find((each) => each.status === 'active') ?? plan.milestones.find((each) => each.status !== 'shipped') ?? plan.milestones[0];

interface WorkRoadmapProps {
  readonly projectId: string;
  readonly plan: Plan;
  readonly opened?: SliceId | null;
  readonly index: PlanIndex;
  readonly onOpen: (sliceId: SliceId) => void;
  /** Desktop: clears the inline drilled slice (on Back or when switching milestones in the rail). */
  readonly onCloseSlice: () => void;
  /** The milestone a link opens on; a later link chooses again, the owner's own pick stands until then. */
  readonly initialMilestoneId: MilestoneId | null;
  /** The slice rows and rail milestones a link highlights, exactly these. */
  readonly highlightSliceIds: ReadonlySet<SliceId>;
  readonly highlightMilestoneIds: ReadonlySet<MilestoneId>;
  readonly onClearHighlight: () => void;
  readonly filter: WorkFilter;
  readonly onFilter: (filter: WorkFilter) => void;
  readonly archived: ArchivedPlan;
  /** Archiving and unarchiving; owned by the screen so its Undo outlives a tab change. */
  readonly changes: MilestoneArchive;
  readonly scope: ReactNode;
  /** The milestone search; the screen owns it so a phone's header icon can drive it. */
  readonly query: string;
  readonly onQuery: (query: string) => void;
  readonly types: readonly string[];
  /** Phone: the milestone the link or the owner drilled into, or none for the list. */
  readonly drilled: Milestone | undefined;
  readonly onDrill: (milestoneId: MilestoneId) => void;
  /** Phone: where the milestone page's Back goes. */
  readonly backTo: string;
  readonly backLabel?: string;
  /** Quick tasks beside the milestones: whether their list, or one opened from it, is what shows, and the moves to it and back off it. */
  readonly quick?: { readonly picked: boolean; readonly onPick: () => void; readonly onLeave: () => void };
  readonly onWorktrees?: () => void;
  /** Desktop: opens the Pull requests page from the rail. No count, so opening Work costs no GitHub call. */
  readonly onPulls?: () => void;
  /** Phone: what sits above the milestone list. */
  readonly lead?: ReactNode;
}

/** The milestone the owner picked, or the one the latest link named; a link without one leaves the pick alone. */
function useChosen(linkedId: MilestoneId | null) {
  const [chosen, setChosen] = useState(linkedId);
  const [linked, setLinked] = useState(linkedId);
  if (linked !== linkedId) {
    setLinked(linkedId);
    if (linkedId !== null) setChosen(linkedId);
  }
  return [chosen, setChosen] as const;
}

/** Scrolls the first highlighted slice row, else rail milestone, into view whenever a link highlights something. */
function useScrollToHighlight(slices: ReadonlySet<SliceId>, milestones: ReadonlySet<MilestoneId>) {
  const shell = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (slices.size === 0 && milestones.size === 0) return;
    const first = shell.current?.querySelector('[data-slice][data-highlighted]') ?? shell.current?.querySelector('[data-highlighted]');
    first?.scrollIntoView?.({ block: 'nearest' });
  }, [slices, milestones]);
  return shell;
}

function selectedMilestone(plan: Plan, chosen: MilestoneId | null) {
  return plan.milestones.find((each) => each.milestoneId === chosen) ?? firstShown(plan);
}

function searchMilestones(source: Plan | null, query: string) {
  const needle = query.trim().toLowerCase();
  return (source?.milestones ?? []).filter((item) => `${item.code ?? ''} ${item.title}`.toLowerCase().includes(needle));
}

function RoadmapPulls({ projectId, children }: { readonly projectId: string; readonly children: ReactNode }) {
  const pulls = useView({ name: 'pullSummary', projectId });
  const lookup = useMemo(() => pullIndex(pulls), [pulls]);
  return <PullContext value={lookup}>{children}</PullContext>;
}

export function WorkRoadmap(props: WorkRoadmapProps) {
  const { plan, index, onOpen, initialMilestoneId, highlightSliceIds, highlightMilestoneIds, filter, onFilter, archived, changes, query, onQuery } = props;
  const [chosen, setChosen] = useChosen(initialMilestoneId);
  const shell = useScrollToHighlight(highlightSliceIds, highlightMilestoneIds);
  const phone = useMediaQuery(BELOW_MD);
  const source = filter.scope === 'active' ? plan : archived.plan;
  const milestones = searchMilestones(source, query);
  const visible = { milestones };
  const milestone = selectedMilestone(visible, chosen);
  const railHeader = <>
    {props.scope}
    <Input type="search" icon="search" variant="quiet" size="sm" aria-label="Search milestones" placeholder="Search milestones" value={query} onChange={(event) => onQuery(event.target.value)} />
  </>;
  const empty = milestones.length === 0 && source?.milestones.length ? <EmptyState size="panel" description="No milestones match" action={<Button onClick={() => onQuery('')}>Clear search</Button>} /> : null;
  const archiveList = { ...archived, plan: archived.plan && { ...archived.plan, ...visible } };
  const body = phone ? (
    <>
      {empty && !props.drilled ? empty : <PhoneRoadmap
        projectId={props.projectId} milestones={milestones} milestone={props.drilled} onDrill={props.onDrill} backTo={props.backTo} backLabel={props.backLabel ?? 'Roadmap'} index={index} filter={filter} onFilter={onFilter}
        lead={props.lead} archived={archiveList} archiveBusy={changes.busy} onArchive={changes.archive} onUnarchive={changes.unarchive} opened={props.opened ?? null} onOpen={onOpen} highlighted={highlightSliceIds} types={props.types}
      />}
    </>
  ) : (
    <DesktopRoadmap {...props} plan={visible} railHeader={railHeader} empty={empty} milestone={milestone} onChoose={setChosen} onArchive={changes.archive} />
  );
  // `contents`: the wrapper only carries the scroll lookup, so the page's own flex column still lays out its children
  return <div ref={shell} className="contents"><RoadmapPulls projectId={props.projectId}>{body}</RoadmapPulls></div>;
}

type ArchivedProps = Pick<WorkRoadmapProps, 'projectId' | 'archived' | 'changes'> & {
  readonly layout: { readonly railHeader: ReactNode; readonly rail: ReactNode };
  readonly milestone: Milestone | undefined;
  readonly empty: ReactNode;
};

/** The chosen archived milestone: its attachments read-only in the header (no Attach or Detach) above Unarchive. */
function ArchivedDetail({ layout, projectId, milestone, empty, archived, changes }: ArchivedProps) {
  return (
    <MasterDetail {...layout} {...(milestone && { detailHeader: <MilestoneAttachments key={milestone.milestoneId} projectId={projectId} milestone={milestone} readOnly /> })}>
      {empty ?? <ArchivedMilestones projectId={projectId} archived={milestone ? { ...archived, plan: { ...archived.plan, milestones: [milestone] } } : archived} busy={changes.busy} onUnarchive={changes.unarchive} />}
    </MasterDetail>
  );
}

type Quick = WorkRoadmapProps['quick'];

/** One move off the quick list drops it and an opened slice together. */
function leaveForMilestone(quick: Quick, opened: SliceId | null, closeSlice: () => void): void {
  if (quick?.picked) quick.onLeave();
  else if (opened !== null) closeSlice();
}

interface MilestoneRailProps {
  readonly projectId: string;
  readonly milestones: readonly Milestone[];
  readonly selected: MilestoneId | undefined;
  readonly highlighted: ReadonlySet<MilestoneId>;
  readonly onChoose: (milestoneId: MilestoneId) => void;
  readonly quick: { readonly selected: boolean; readonly onPick: () => void } | undefined;
  readonly onWorktrees: WorkRoadmapProps['onWorktrees'];
  readonly onPulls: (() => void) | undefined;
}

/** Quick tasks, Prototypes and Pull requests, then the milestones with their progress. */
function MilestoneRail({ projectId, milestones, selected, highlighted, onChoose, quick, onWorktrees, onPulls }: MilestoneRailProps) {
  return (
    <Rail label="Milestones" count={milestones.length}>
      {quick !== undefined && (
        <>
          <QuickTaskRailItem projectId={projectId} selected={quick.selected} onClick={quick.onPick} />
          {onWorktrees !== undefined && <WorktreesRailItem projectId={projectId} onClick={onWorktrees} />}
          {onPulls !== undefined && (
            <RailItem selected={false} onClick={onPulls}>
              <span className="flex min-w-0 flex-1 items-center gap-2 rounded-md p-1"><Icon name="git-pull-request" size={14} className="text-muted-foreground" /><span className="label min-w-0 flex-1 truncate">Pull requests</span></span>
            </RailItem>
          )}
          <RailLabel>Milestones</RailLabel>
        </>
      )}
      {milestones.map((each) => {
        const tone = MILESTONE_STATUS_TONE[each.status];
        const code = shownMilestoneCode(each);
        const marked = highlighted.has(each.milestoneId);
        return (
          <RailItem key={each.milestoneId} selected={each.milestoneId === selected} onClick={() => onChoose(each.milestoneId)}>
            <span data-highlighted={marked || undefined} className={cn('flex min-w-0 flex-1 flex-col gap-1.5 rounded-md p-1 tabular-nums', marked && HIGHLIGHT)}>
              <Row gap={2}>
                {code !== null && <Text variant="caption" muted>{code}</Text>}
                <Text variant="label" truncate className="flex-1">{each.title}</Text>
                <WorkStatus {...tone} />
              </Row>
              <Row gap={2}>
                <MilestoneProgress milestone={each} />
                <WaveCue milestone={each} />
              </Row>
            </span>
          </RailItem>
        );
      })}
    </Rail>
  );
}

type QuickPaneProps = Pick<DesktopProps, 'projectId' | 'index' | 'onOpen' | 'onCloseSlice'> & { readonly layout: ArchivedProps['layout']; readonly opened: SliceId | null };

/** The quick task list, or the opened one's detail, in the rail's right pane. */
function QuickPane({ layout, projectId, index, opened, onOpen, onCloseSlice }: QuickPaneProps) {
  const drill = opened === null ? undefined : (
    <SliceDetailPane projectId={projectId} sliceId={opened} {...sliceDetailOf(index, opened)} backLabel="Quick tasks" onClose={onCloseSlice} onOpenSlice={onOpen} />
  );
  return (
    <MasterDetail {...layout} detailHeader={<Text as="h2" variant="title">Quick tasks</Text>} drill={drill}>
      <QuickTaskSection projectId={projectId} opened={opened} onOpen={onOpen} />
    </MasterDetail>
  );
}

type DesktopProps = WorkRoadmapProps & { readonly railHeader: ReactNode; readonly empty: ReactNode; readonly milestone: Milestone | undefined; readonly onChoose: (milestoneId: MilestoneId) => void; readonly onArchive: (milestone: Milestone) => void };

const milestoneLabel = (milestone: Milestone) => {
  const code = shownMilestoneCode(milestone);
  return code === null ? milestone.title : `${code} · ${milestone.title}`;
};

/** The rail beside the quick task list when that is what shows, else beside the chosen milestone. */
function DesktopRoadmap(props: DesktopProps) {
  const { projectId, plan, index, opened = null, onOpen, onCloseSlice, highlightMilestoneIds, filter, milestone, onChoose, quick, railHeader } = props;
  const [mode, setMode] = useState<Mode>('list');
  // quick tasks sit beside the live milestones only
  const offered = filter.scope === 'active' ? quick : undefined;
  const showQuick = offered?.picked ?? false;
  const choose = (milestoneId: MilestoneId) => {
    onChoose(milestoneId);
    leaveForMilestone(offered, opened, onCloseSlice);
  };
  const rail = (
    <MilestoneRail projectId={projectId} milestones={plan.milestones} selected={showQuick ? undefined : milestone?.milestoneId} highlighted={highlightMilestoneIds} onChoose={choose}
      quick={offered && { selected: showQuick, onPick: offered.onPick }} onWorktrees={props.onWorktrees} onPulls={props.onPulls} />
  );
  const layout = { railHeader, rail };
  if (showQuick) return <QuickPane layout={layout} projectId={projectId} index={index} opened={opened} onOpen={onOpen} onCloseSlice={onCloseSlice} />;
  return <MilestoneDetail {...props} layout={layout} mode={mode} onMode={setMode} />;
}

type MilestoneDetailProps = DesktopProps & { readonly layout: ArchivedProps['layout']; readonly mode: Mode; readonly onMode: (mode: Mode) => void };

/** The chosen milestone's header (its progress, layout, Build ready and `⋯`) and rows or graph, or the inline drilled slice. */
function MilestoneDetail({ projectId, index, opened = null, onOpen, onCloseSlice, highlightSliceIds, highlightMilestoneIds, onClearHighlight, filter, onFilter, types, archived, changes, empty, milestone, onArchive, layout, mode, onMode }: MilestoneDetailProps) {
  const highlighting = highlightSliceIds.size > 0 || highlightMilestoneIds.size > 0;
  if (filter.scope === 'archived') return <ArchivedDetail layout={layout} projectId={projectId} milestone={milestone} empty={empty} archived={archived} changes={changes} />;
  if (!milestone) return <MasterDetail {...layout}>{empty ?? <EmptyState size="page" icon="square-kanban" title="No milestones yet" description="Milestones appear here once the Lead has planned the roadmap." />}</MasterDetail>;
  const entries = matchingEntries(milestone, index, filter);
  const status = MILESTONE_STATUS_TONE[milestone.status];
  const code = shownMilestoneCode(milestone);
  const { modes, shownMode } = layoutsOf(milestone, mode);
  const header = (
    <>
      <Row gap={2} wrap>
        {code !== null && <Text variant="caption" muted className="tabular-nums">{code}</Text>}
        <Text as="h2" variant="title" truncate>{milestone.title}</Text>
        <TicketLink projectId={projectId} ticket={milestone.ticket} />
        <WorkStatus {...status} />
        <Spacer />
        <ButtonGroup>
          <SegmentedControl aria-label="Roadmap layout" items={modes} value={shownMode} onValueChange={(next) => onMode(next as Mode)} />
          <BuildReady key={milestone.milestoneId} projectId={projectId} count={plannedIn(milestone, index)} milestoneId={milestone.milestoneId} />
          <MilestoneMenu milestone={milestone} onArchive={onArchive} />
        </ButtonGroup>
      </Row>
      {milestone.purpose !== '' && <Text variant="small" muted as="p" title={milestone.purpose} className="line-clamp-2">{milestone.purpose}</Text>}
      <Row gap={3} wrap>
        <span className="flex">
          <MilestoneProgress milestone={milestone} />
        </span>
        <Parallelism projectId={projectId} milestone={milestone} />
        <Spacer />
        <MilestoneBranch key={milestone.milestoneId} projectId={projectId} milestone={milestone} />
        {highlighting && <Button size="sm" variant="ghost" onClick={onClearHighlight}>Clear highlight</Button>}
      </Row>
      <MilestoneAttachments key={`attached-${milestone.milestoneId}`} projectId={projectId} milestone={milestone} />
    </>
  );
  const listBar = <SliceFilters index={index} milestone={milestone} phone={false} types={types} shownCount={entries.length} filter={filter} onChange={onFilter} />;
  const content = shownMode === 'graph' ? <RoadmapGraph milestone={milestone} onOpen={onOpen} /> : <SliceRows byWave={shownMode === 'waves'} entries={entries} projectId={projectId} milestone={milestone} index={index} opened={opened} onOpen={onOpen} highlighted={highlightSliceIds} filter={filter} onFilter={onFilter} />;
  // one stable MasterDetail: drilling only swaps its right pane (keyed by slice), so the rail and its scroll stay mounted
  const drill = opened === null ? undefined : (
    <SliceDetailPane projectId={projectId} sliceId={opened} {...sliceDetailOf(index, opened)} backLabel={milestoneLabel(milestone)} onClose={onCloseSlice} onOpenSlice={onOpen} />
  );
  return <MasterDetail {...layout} detailHeader={header} listBar={listBar} drill={drill}>
    <PullSection projectId={projectId} link={milestone} />
    {content}
  </MasterDetail>;
}

interface RowsProps {
  readonly entries: readonly Entry[];
  readonly projectId: string;
  readonly milestone: Milestone;
  readonly index: PlanIndex;
  readonly onOpen: (sliceId: SliceId) => void;
  readonly opened: SliceId | null;
  readonly highlighted: ReadonlySet<SliceId>;
  readonly filter: WorkFilter;
  readonly onFilter: (filter: WorkFilter) => void;
  readonly byWave: boolean;
}

/** The milestone's slices that match the filters; when none does, why, with a way to clear them. */
function SliceRows({ entries, projectId, milestone, index, opened, onOpen, highlighted, filter, onFilter, byWave }: RowsProps) {
  if (milestone.slices.length === 0) return <EmptyState size="panel" icon="square-kanban" description="This milestone has no slices yet. Slices appear once the Lead has planned it." />;
  if (entries.length === 0) return <EmptyState size="panel" description="No slices here match your filters." action={<Button size="sm" onClick={() => onFilter(cleared(filter))}>Clear filters</Button>} />;
  const row = (entry: Entry) => <SliceRow key={entry.slice.sliceId} projectId={projectId} entry={entry} index={index} layout="inline" opened={opened} highlighted={highlighted.has(entry.slice.sliceId)} onOpen={onOpen} />;
  if (byWave) return <WaveGroups key={milestone.milestoneId} milestone={milestone} entries={entries} index={index}>{row}</WaveGroups>;
  return <WorkRows label={`${milestoneLabel(milestone)} slices`}>{entries.map(row)}</WorkRows>;
}
