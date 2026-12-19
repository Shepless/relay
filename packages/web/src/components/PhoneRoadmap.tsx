import type { MilestoneId, SliceId } from '@relay-v3/contract';
import type { ReactNode } from 'react';
import { ArchivedMilestones, MilestoneAttachments, MilestoneMenu, MilestoneProgress, type ArchivedPlan } from './MilestoneParts';
import { Button } from './relay/Button';
import { Icon } from './relay/Icon';
import { Column, Row, Text } from './relay/Layout';
import { DrillPage, MobileBody } from './relay/Mobile';
import { EmptyState, PanelRow } from './relay/Panel';
import { MILESTONE_STATUS_TONE } from './relay/Status';
import { MilestoneBranch } from './MilestoneBranch';
import { SliceRow, WorkRows, WorkStatus } from './SliceRow';
import { BuildReady, plannedIn } from './BuildReady';
import { cleared, matches, type WorkFilter } from './WorkFilters';
import type { Milestone, PlanIndex } from './WorkBoard';

/**
 * The phone Roadmap: one panel listing the milestones (or the archived ones), each opening as a `DrillPage` of its
 * slices as stacked `StatusRow`s under a back bar, with `Build ready` as the sticky footer.
 */

interface PhoneRoadmapProps {
  readonly projectId: string;
  readonly milestones: readonly Milestone[];
  /** The milestone drilled into; none shows the list. */
  readonly milestone: Milestone | undefined;
  readonly onDrill: (milestoneId: MilestoneId) => void;
  /** The list's route: Back from a milestone goes there. */
  readonly backTo: string;
  readonly index: PlanIndex;
  readonly filter: WorkFilter;
  readonly onFilter: (filter: WorkFilter) => void;
  readonly archived: ArchivedPlan;
  readonly archiveBusy: boolean;
  readonly onArchive: (milestone: Milestone) => void;
  readonly onUnarchive: (milestone: Milestone) => void;
  readonly opened: SliceId | null;
  readonly onOpen: (sliceId: SliceId) => void;
  /** The slice rows a link highlights, exactly these. */
  readonly highlighted: ReadonlySet<SliceId>;
  /** The Filter button for the milestone page's own top bar. */
  readonly filterButton: ReactNode;
}

export function PhoneRoadmap({ projectId, milestones, milestone, onDrill, backTo, index, filter, onFilter, archived, archiveBusy, onArchive, onUnarchive, opened, onOpen, highlighted, filterButton }: PhoneRoadmapProps) {
  if (milestone !== undefined) return <MilestonePage projectId={projectId} milestone={milestone} backTo={backTo} index={index} filter={filter} onFilter={onFilter} onArchive={onArchive} opened={opened} onOpen={onOpen} highlighted={highlighted} filterButton={filterButton} />;
  return (
    <MobileBody>
      {filter.scope === 'archived' ? <ArchivedMilestones archived={archived} busy={archiveBusy} onUnarchive={onUnarchive} layout="stacked" />
        : milestones.length === 0 ? <EmptyState size="page" icon="square-kanban" title="No milestones yet" description="Milestones appear here once the Lead has planned the roadmap." />
        : (
          <WorkRows>
            {milestones.map((each) => {
              const tone = MILESTONE_STATUS_TONE[each.status];
              return (
                <PanelRow key={each.milestoneId} touch top onClick={() => onDrill(each.milestoneId)}>
                  <Column gap={1} className="flex-1 gap-1.5!">
                    <Row gap={2}>
                      {each.code !== null && <Text variant="caption" muted>{each.code}</Text>}
                      <WorkStatus {...tone} />
                    </Row>
                    <Text variant="label" className="text-[15px] wrap-anywhere">{each.title}</Text>
                    <MilestoneProgress milestone={each} dots />
                  </Column>
                  <Icon name="chevron-right" className="self-center text-muted-foreground" />
                </PanelRow>
              );
            })}
          </WorkRows>
        )}
    </MobileBody>
  );
}

type PageProps = Pick<PhoneRoadmapProps, 'projectId' | 'backTo' | 'index' | 'filter' | 'onFilter' | 'onArchive' | 'opened' | 'onOpen' | 'highlighted' | 'filterButton'> & { readonly milestone: Milestone };

/** A milestone opened from the list: its progress, its slices that match the filters, its records; Back returns to the list. */
function MilestonePage({ projectId, milestone, backTo, index, filter, onFilter, onArchive, opened, onOpen, highlighted, filterButton }: PageProps) {
  const status = MILESTONE_STATUS_TONE[milestone.status];
  const entries = milestone.slices.flatMap((slice) => {
    const entry = index.entries.get(slice.sliceId);
    return entry !== undefined && matches(entry, filter) ? [entry] : [];
  });
  const ready = plannedIn(milestone, index);
  return (
    <DrillPage
      title={milestone.title}
      backLabel="Roadmap"
      backTo={backTo}
      meta={<WorkStatus {...status} />}
      actions={<>{filterButton}<MilestoneMenu milestone={milestone} onArchive={onArchive} touch /></>}
      footer={ready === 0 ? null : <BuildReady key={milestone.milestoneId} projectId={projectId} count={ready} milestoneId={milestone.milestoneId} touch />}
    >
      <Row gap={2} wrap>
        {milestone.code !== null && <Text variant="caption" muted className="tabular-nums">{milestone.code}</Text>}
        <MilestoneProgress milestone={milestone} />
      </Row>
      <MilestoneBranch key={`branch-${milestone.milestoneId}`} projectId={projectId} milestone={milestone} touch />
      {milestone.slices.length === 0 ? <EmptyState size="panel" icon="square-kanban" title="No slices yet" description="Slices appear here once the Lead has planned this milestone." />
        : entries.length === 0 ? <EmptyState size="panel" description="No slices here match your filters." action={<Button size="sm" onClick={() => onFilter(cleared(filter))}>Clear filters</Button>} />
        : <WorkRows>{entries.map((entry) => <SliceRow key={entry.slice.sliceId} projectId={projectId} entry={entry} index={index} layout="stacked" opened={opened} highlighted={highlighted.has(entry.slice.sliceId)} onOpen={onOpen} />)}</WorkRows>}
      <MilestoneAttachments key={milestone.milestoneId} projectId={projectId} milestone={milestone} />
    </DrillPage>
  );
}
