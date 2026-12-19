import type { MilestoneId, SliceId } from '@relay-v3/contract';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { BuildReady, plannedIn } from './BuildReady';
import { ArchivedMilestones, HIGHLIGHT, MilestoneAttachments, MilestoneMenu, MilestoneProgress, type ArchivedPlan, type MilestoneArchive } from './MilestoneParts';
import { MilestoneBranch } from './MilestoneBranch';
import { PhoneRoadmap } from './PhoneRoadmap';
import { Button, ButtonGroup } from './relay/Button';
import { Row, Spacer, Text } from './relay/Layout';
import { EmptyState } from './relay/Panel';
import { SegmentedControl } from './relay/SegmentedControl';
import { MILESTONE_STATUS_TONE } from './relay/Status';
import { MasterDetail, Page, Rail, RailItem } from './relay/Templates';
import { RoadmapGraph } from './RoadmapGraph';
import { SliceRow, WorkRows, WorkStatus } from './SliceRow';
import { cn } from '../ui/cn';
import { BELOW_MD, useMediaQuery } from '../ui/use-media-query';
import { cleared, matches, type WorkFilter } from './WorkFilters';
import { type Milestone, type Plan, type PlanIndex } from './WorkBoard';

/**
 * The Roadmap: on a desktop a `MasterDetail` with the live milestones in its rail and the chosen one's slices as
 * `StatusRow`s in one panel, or as a dependency graph, or the archived milestones with Unarchive; on a phone, the
 * milestone list that drills into a `DrillPage` (`PhoneRoadmap`). A row opens its slice; its hover action builds,
 * stops or retries it in place. The owner's filters narrow the rows.
 */

const MODES = [{ value: 'list', label: 'List' }, { value: 'graph', label: 'Graph' }];

/** The milestone shown before the owner picks one: the first active, else the first not shipped, else the first. */
const firstShown = (plan: Plan): Milestone | undefined =>
  plan.milestones.find((each) => each.status === 'active') ?? plan.milestones.find((each) => each.status !== 'shipped') ?? plan.milestones[0];

interface WorkRoadmapProps {
  readonly projectId: string;
  readonly plan: Plan;
  readonly opened?: SliceId | null;
  readonly index: PlanIndex;
  readonly onOpen: (sliceId: SliceId) => void;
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
  /** Desktop: the screen's one `Toolbar`. */
  readonly toolbar: ReactNode;
  /** Phone: the header's Filter button, for the milestone page that has its own header. */
  readonly filterButton: ReactNode;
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

export function WorkRoadmap(props: WorkRoadmapProps) {
  const { plan, index, onOpen, initialMilestoneId, highlightSliceIds, highlightMilestoneIds, filter, onFilter, archived, changes } = props;
  const [chosen, setChosen] = useChosen(initialMilestoneId);
  const shell = useScrollToHighlight(highlightSliceIds, highlightMilestoneIds);
  const phone = useMediaQuery(BELOW_MD);
  const milestone = plan.milestones.find((each) => each.milestoneId === chosen) ?? firstShown(plan);
  const body = phone ? (
    <PhoneRoadmap
      projectId={props.projectId} milestones={plan.milestones} milestone={props.drilled} onDrill={props.onDrill} backTo={props.backTo} index={index} filter={filter} onFilter={onFilter}
      archived={archived} archiveBusy={changes.busy} onArchive={changes.archive} onUnarchive={changes.unarchive} opened={props.opened ?? null} onOpen={onOpen} highlighted={highlightSliceIds} filterButton={props.filterButton}
    />
  ) : filter.scope === 'archived' ? (
    <Page toolbar={props.toolbar}><ArchivedMilestones archived={archived} busy={changes.busy} onUnarchive={changes.unarchive} layout="inline" /></Page>
  ) : milestone === undefined ? (
    <Page toolbar={props.toolbar}><EmptyState size="page" icon="square-kanban" title="No milestones yet" description="Milestones appear here once the Lead has planned the roadmap." /></Page>
  ) : (
    <DesktopRoadmap {...props} milestone={milestone} onChoose={setChosen} onArchive={changes.archive} />
  );
  // `contents`: the wrapper only carries the scroll lookup, so the page's own flex column still lays out its children
  return <div ref={shell} className="contents">{body}</div>;
}

type DesktopProps = WorkRoadmapProps & { readonly milestone: Milestone; readonly onChoose: (milestoneId: MilestoneId) => void; readonly onArchive: (milestone: Milestone) => void };

/** The rail of live milestones beside the chosen one's header (its progress, layout, Build ready and `⋯`) and rows or graph. */
function DesktopRoadmap({ projectId, plan, index, opened = null, onOpen, highlightSliceIds, highlightMilestoneIds, onClearHighlight, filter, onFilter, toolbar, milestone, onChoose, onArchive }: DesktopProps) {
  const [mode, setMode] = useState<'list' | 'graph'>('list');
  const highlighting = highlightSliceIds.size > 0 || highlightMilestoneIds.size > 0;
  const status = MILESTONE_STATUS_TONE[milestone.status];
  const rail = (
    <Rail label="Milestones" count={plan.milestones.length}>
      {plan.milestones.map((each) => {
        const tone = MILESTONE_STATUS_TONE[each.status];
        const highlighted = highlightMilestoneIds.has(each.milestoneId);
        return (
          <RailItem key={each.milestoneId} selected={each.milestoneId === milestone.milestoneId} onClick={() => onChoose(each.milestoneId)}>
            <span data-highlighted={highlighted || undefined} className={cn('flex min-w-0 flex-1 flex-col gap-1.5 rounded-md p-1 tabular-nums', highlighted && HIGHLIGHT)}>
              <Row gap={2}>
                {each.code !== null && <Text variant="caption" muted>{each.code}</Text>}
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
  const header = (
    <>
      <Row gap={2} wrap>
        {milestone.code !== null && <Text variant="caption" muted className="tabular-nums">{milestone.code}</Text>}
        <Text as="h2" variant="title" truncate>{milestone.title}</Text>
        <WorkStatus {...status} />
        <Spacer />
        <ButtonGroup>
          <SegmentedControl aria-label="Roadmap layout" items={MODES} value={mode} onValueChange={(next) => setMode(next as 'list' | 'graph')} />
          <BuildReady key={milestone.milestoneId} projectId={projectId} count={plannedIn(milestone, index)} milestoneId={milestone.milestoneId} />
          <MilestoneMenu milestone={milestone} onArchive={onArchive} />
        </ButtonGroup>
      </Row>
      {milestone.purpose !== '' && <Text variant="small" muted as="p">{milestone.purpose}</Text>}
      <Row gap={3} wrap>
        <MilestoneProgress milestone={milestone} />
        <MilestoneAttachments key={milestone.milestoneId} projectId={projectId} milestone={milestone} />
        {highlighting && <Button size="sm" variant="ghost" onClick={onClearHighlight}>Clear highlight</Button>}
      </Row>
      <MilestoneBranch key={milestone.milestoneId} projectId={projectId} milestone={milestone} />
    </>
  );
  return (
    <MasterDetail toolbar={toolbar} rail={rail} detailHeader={header}>
      {mode === 'graph' ? <RoadmapGraph milestone={milestone} onOpen={onOpen} /> : <SliceRows projectId={projectId} milestone={milestone} index={index} opened={opened} onOpen={onOpen} highlighted={highlightSliceIds} filter={filter} onFilter={onFilter} />}
    </MasterDetail>
  );
}

interface RowsProps {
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
function SliceRows({ projectId, milestone, index, opened, onOpen, highlighted, filter, onFilter }: RowsProps) {
  if (milestone.slices.length === 0) return <EmptyState size="panel" icon="square-kanban" description="This milestone has no slices yet. Slices appear once the Lead has planned it." />;
  const entries = milestone.slices.flatMap((slice) => {
    const entry = index.entries.get(slice.sliceId);
    return entry !== undefined && matches(entry, filter) ? [entry] : [];
  });
  if (entries.length === 0) return <EmptyState size="panel" description="No slices here match your filters." action={<Button size="sm" onClick={() => onFilter(cleared(filter))}>Clear filters</Button>} />;
  return (
    <WorkRows>
      {entries.map((entry) => <SliceRow key={entry.slice.sliceId} projectId={projectId} entry={entry} index={index} layout="inline" opened={opened} highlighted={highlighted.has(entry.slice.sliceId)} onOpen={onOpen} />)}
    </WorkRows>
  );
}
