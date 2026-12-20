import type { MilestoneId, SliceId } from '@relay-v3/contract';
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { BuildReady, plannedIn } from './BuildReady';
import { ArchivedMilestones, HIGHLIGHT, MilestoneAttachments, MilestoneMenu, MilestoneProgress, shownMilestoneCode, type ArchivedPlan, type MilestoneArchive } from './MilestoneParts';
import { MilestoneBranch } from './MilestoneBranch';
import { PhoneRoadmap } from './PhoneRoadmap';
import { Button, ButtonGroup } from './relay/Button';
import { Input } from './relay/Form';
import { Row, Spacer, Text } from './relay/Layout';
import { EmptyState } from './relay/Panel';
import { SegmentedControl } from './relay/SegmentedControl';
import { MILESTONE_STATUS_TONE } from './relay/Status';
import { DetailHeader, MasterDetail, Rail, RailItem } from './relay/Templates';
import { RoadmapGraph } from './RoadmapGraph';
import { SliceRow, WorkRows, WorkStatus } from './SliceRow';
import { useSliceDetail } from './SliceSlideOver';
import type { SliceDep } from './SliceTabs';
import { cn } from '../ui/cn';
import { BELOW_MD, useMediaQuery } from '../ui/use-media-query';
import { cleared, matchingEntries, SliceFilters, type WorkFilter } from './WorkFilters';
import { type Entry, type Milestone, type Plan, type PlanIndex } from './work-index';

/**
 * The Roadmap: on a desktop a `MasterDetail` with the live milestones in its rail and the chosen one's slices as
 * flat `StatusRow`s, or as a dependency graph, or the archived milestones with Unarchive; on a phone, the
 * milestone list that drills into a `DrillPage` (`PhoneRoadmap`). A row opens its slice; its hover action builds,
 * stops or retries it in place. The owner's filters narrow the rows.
 */

const MODES = [{ value: 'list', label: 'List' }, { value: 'graph', label: 'Graph' }];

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
  readonly onCloseSlice?: () => void;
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
  const archiveList = { ...archived, plan: archived.plan && visible };
  const body = phone ? (
    <>
      {empty && !props.drilled ? empty : <PhoneRoadmap
        projectId={props.projectId} milestones={milestones} milestone={props.drilled} onDrill={props.onDrill} backTo={props.backTo} index={index} filter={filter} onFilter={onFilter}
        archived={archiveList} archiveBusy={changes.busy} onArchive={changes.archive} onUnarchive={changes.unarchive} opened={props.opened ?? null} onOpen={onOpen} highlighted={highlightSliceIds} types={props.types}
      />}
    </>
  ) : (
    <DesktopRoadmap {...props} plan={visible} railHeader={railHeader} empty={empty} milestone={milestone} onChoose={setChosen} onArchive={changes.archive} />
  );
  // `contents`: the wrapper only carries the scroll lookup, so the page's own flex column still lays out its children
  return <div ref={shell} className="contents">{body}</div>;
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
      {empty ?? <ArchivedMilestones archived={milestone ? { ...archived, plan: { milestones: [milestone] } } : archived} busy={changes.busy} onUnarchive={changes.unarchive} layout="inline" />}
    </MasterDetail>
  );
}

type DesktopProps = WorkRoadmapProps & { readonly railHeader: ReactNode; readonly empty: ReactNode; readonly milestone: Milestone | undefined; readonly onChoose: (milestoneId: MilestoneId) => void; readonly onArchive: (milestone: Milestone) => void };

const milestoneLabel = (milestone: Milestone) => {
  const code = shownMilestoneCode(milestone);
  return code === null ? milestone.title : `${code} · ${milestone.title}`;
};

/** The rail of live milestones beside the chosen one's header (its progress, layout, Build ready and `⋯`) and rows or graph, or the inline drilled slice. */
function DesktopRoadmap({ projectId, plan, index, opened = null, onOpen, onCloseSlice, highlightSliceIds, highlightMilestoneIds, onClearHighlight, filter, onFilter, types, archived, changes, railHeader, empty, milestone, onChoose, onArchive }: DesktopProps) {
  const [mode, setMode] = useState<'list' | 'graph'>('list');
  const highlighting = highlightSliceIds.size > 0 || highlightMilestoneIds.size > 0;
  const closeSlice = onCloseSlice ?? (() => undefined);
  const choose = (milestoneId: MilestoneId) => {
    onChoose(milestoneId);
    if (opened !== null) closeSlice();
  };

  const rail = (
    <Rail label="Milestones" count={plan.milestones.length}>
      {plan.milestones.map((each) => {
        const tone = MILESTONE_STATUS_TONE[each.status];
        const code = shownMilestoneCode(each);
        const highlighted = highlightMilestoneIds.has(each.milestoneId);
        return (
          <RailItem key={each.milestoneId} selected={each.milestoneId === milestone?.milestoneId} onClick={() => choose(each.milestoneId)}>
            <span data-highlighted={highlighted || undefined} className={cn('flex min-w-0 flex-1 flex-col gap-1.5 rounded-md p-1 tabular-nums', highlighted && HIGHLIGHT)}>
              <Row gap={2}>
                {code !== null && <Text variant="caption" muted>{code}</Text>}
                <Text variant="label" truncate className="flex-1">{each.title}</Text>
                <WorkStatus {...tone} />
              </Row>
              <Row gap={2}>
                <MilestoneProgress milestone={each} />
              </Row>
            </span>
          </RailItem>
        );
      })}
    </Rail>
  );
  const layout = { railHeader, rail };
  if (filter.scope === 'archived') return <ArchivedDetail layout={layout} projectId={projectId} milestone={milestone} empty={empty} archived={archived} changes={changes} />;
  if (!milestone) return <MasterDetail {...layout}>{empty ?? <EmptyState size="page" icon="square-kanban" title="No milestones yet" description="Milestones appear here once the Lead has planned the roadmap." />}</MasterDetail>;
  const entries = matchingEntries(milestone, index, filter);
  const status = MILESTONE_STATUS_TONE[milestone.status];
  const code = shownMilestoneCode(milestone);
  const header = (
    <>
      <Row gap={2} wrap>
        {code !== null && <Text variant="caption" muted className="tabular-nums">{code}</Text>}
        <Text as="h2" variant="title" truncate>{milestone.title}</Text>
        <WorkStatus {...status} />
        <Spacer />
        <ButtonGroup>
          <SegmentedControl aria-label="Roadmap layout" items={MODES} value={mode} onValueChange={(next) => setMode(next as 'list' | 'graph')} />
          <BuildReady key={milestone.milestoneId} projectId={projectId} count={plannedIn(milestone, index)} milestoneId={milestone.milestoneId} />
          <MilestoneMenu milestone={milestone} onArchive={onArchive} />
        </ButtonGroup>
      </Row>
      {milestone.purpose !== '' && <Text variant="small" muted as="p" title={milestone.purpose} className="line-clamp-2">{milestone.purpose}</Text>}
      <Row gap={3} wrap>
        <MilestoneProgress milestone={milestone} />
        <MilestoneBranch key={milestone.milestoneId} projectId={projectId} milestone={milestone} />
        {highlighting && <Button size="sm" variant="ghost" onClick={onClearHighlight}>Clear highlight</Button>}
      </Row>
      <MilestoneAttachments key={`attached-${milestone.milestoneId}`} projectId={projectId} milestone={milestone} />
    </>
  );
  const listBar = <SliceFilters index={index} milestone={milestone} phone={false} types={types} shownCount={entries.length} filter={filter} onChange={onFilter} />;
  const content = mode === 'graph' ? <RoadmapGraph milestone={milestone} onOpen={onOpen} /> : <SliceRows entries={entries} projectId={projectId} milestone={milestone} index={index} opened={opened} onOpen={onOpen} highlighted={highlightSliceIds} filter={filter} onFilter={onFilter} />;
  if (opened !== null) {
    return (
      <DrilledMasterDetail
        key={opened}
        layout={layout}
        detailHeader={header}
        listBar={listBar}
        projectId={projectId}
        sliceId={opened}
        index={index}
        backLabel={milestoneLabel(milestone)}
        onCloseSlice={closeSlice}
        onOpenSlice={onOpen}
      >
        {content}
      </DrilledMasterDetail>
    );
  }
  return <MasterDetail {...layout} detailHeader={header} listBar={listBar}>{content}</MasterDetail>;
}

interface DrilledMasterDetailProps {
  readonly layout: { readonly railHeader: ReactNode; readonly rail: ReactNode };
  readonly detailHeader: ReactNode;
  readonly listBar: ReactNode;
  readonly projectId: string;
  readonly sliceId: SliceId;
  readonly index: PlanIndex;
  readonly backLabel: string;
  readonly onCloseSlice: () => void;
  readonly onOpenSlice: (sliceId: SliceId) => void;
  readonly children: ReactNode;
}

/** Keeps `MasterDetail`'s rail mounted while drilling the right pane inline into the selected slice. */
function DrilledMasterDetail({ layout, detailHeader, listBar, projectId, sliceId, index, backLabel, onCloseSlice, onOpenSlice, children }: DrilledMasterDetailProps) {
  const entry = index.entries.get(sliceId);
  const deps = useMemo<readonly SliceDep[]>(() => (entry?.slice.deps ?? []).flatMap((dep) => {
    const found = index.entries.get(dep);
    return found === undefined ? [] : [{ sliceId: dep, place: found.place, status: found.status }];
  }), [entry, index]);
  const detail = useSliceDetail({
    projectId,
    sliceId,
    place: entry?.place,
    deps,
    queuePosition: index.queue.get(sliceId),
    onClose: onCloseSlice,
    onOpenSlice,
  });
  return (
    <>
      <MasterDetail
        {...layout}
        detailHeader={detailHeader}
        listBar={listBar}
        drill={{
          backLabel,
          onBack: onCloseSlice,
          header: <DetailHeader breadcrumb={detail.breadcrumb} title={detail.title} badges={detail.badges} actions={detail.headerControls} />,
          below: detail.navigation,
          children: detail.body,
        }}
      >
        {children}
      </MasterDetail>
      {detail.transcriptOverlay}
    </>
  );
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
}

/** The milestone's slices that match the filters; when none does, why, with a way to clear them. */
function SliceRows({ entries, projectId, milestone, index, opened, onOpen, highlighted, filter, onFilter }: RowsProps) {
  if (milestone.slices.length === 0) return <EmptyState size="panel" icon="square-kanban" description="This milestone has no slices yet. Slices appear once the Lead has planned it." />;
  if (entries.length === 0) return <EmptyState size="panel" description="No slices here match your filters." action={<Button size="sm" onClick={() => onFilter(cleared(filter))}>Clear filters</Button>} />;
  return (
    <WorkRows label={`${milestoneLabel(milestone)} slices`}>
      {entries.map((entry) => <SliceRow key={entry.slice.sliceId} projectId={projectId} entry={entry} index={index} layout="inline" opened={opened} highlighted={highlighted.has(entry.slice.sliceId)} onOpen={onOpen} />)}
    </WorkRows>
  );
}
