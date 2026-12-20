import type { MilestoneId, SliceId } from '@relay-v3/contract';
import { ArchivedMilestones, MilestoneAttachments, MilestoneMenu, MilestoneProgress, shownMilestoneCode, type ArchivedPlan } from './MilestoneParts';
import { Button } from './relay/Button';
import { Icon } from './relay/Icon';
import { Column, Row, Text } from './relay/Layout';
import { DrillPage, MobileBody, MobileFooter } from './relay/Mobile';
import { EmptyState, PanelRow } from './relay/Panel';
import { MILESTONE_STATUS_TONE } from './relay/Status';
import { MilestoneBranch } from './MilestoneBranch';
import { SliceRow, WorkRows, WorkStatus } from './SliceRow';
import { BuildReady, plannedIn } from './BuildReady';
import { cleared, matchingEntries, SliceFilters, type WorkFilter } from './WorkFilters';
import type { Milestone, PlanIndex } from './work-index';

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
  readonly types: readonly string[];
}

export function PhoneRoadmap({ projectId, milestones, milestone, onDrill, backTo, index, filter, onFilter, archived, archiveBusy, onArchive, onUnarchive, opened, onOpen, highlighted, types }: PhoneRoadmapProps) {
  if (milestone !== undefined) return <MilestonePage projectId={projectId} milestone={milestone} backTo={backTo} index={index} filter={filter} onFilter={onFilter} onArchive={onArchive} opened={opened} onOpen={onOpen} highlighted={highlighted} types={types} />;
  const ready = filter.scope === 'active' && milestones.length > 0 ? readyIn(index) : 0;
  return (
    <>
      <MobileBody>
        {filter.scope === 'archived' ? (
          <>
            <Text variant="small" muted as="p" className="px-4 py-2">Showing archived milestones</Text>
            <ArchivedMilestones archived={archived} busy={archiveBusy} onUnarchive={onUnarchive} layout="stacked" />
          </>
        ) : milestones.length === 0 ? <EmptyState size="page" icon="square-kanban" title="No milestones yet" description="Milestones appear here once the Lead has planned the roadmap." />
          : <MilestoneRows milestones={milestones} onDrill={onDrill} />}
      </MobileBody>
      {ready > 0 ? <MobileFooter><BuildReady projectId={projectId} count={ready} /></MobileFooter> : null}
    </>
  );
}

function MilestoneRows({ milestones, onDrill }: { readonly milestones: readonly Milestone[]; readonly onDrill: (milestoneId: MilestoneId) => void }) {
  return (
    <div className="flex min-w-0 shrink-0 flex-col divide-y divide-border tabular-nums">
      {milestones.map((each) => {
        const tone = MILESTONE_STATUS_TONE[each.status];
        const code = shownMilestoneCode(each);
        return (
          <PanelRow key={each.milestoneId} touch top onClick={() => onDrill(each.milestoneId)}>
            <Column gap={1} className="flex-1 gap-1.5!">
              <Row gap={2}>
                {code !== null && <Text variant="caption" muted>{code}</Text>}
                <WorkStatus {...tone} />
              </Row>
              <Text variant="label" className="line-clamp-2 text-[15px] wrap-anywhere">{each.title}</Text>
              <MilestoneProgress milestone={each} thin />
            </Column>
            <Icon name="chevron-right" className="mt-0.5 text-muted-foreground" />
          </PanelRow>
        );
      })}
    </div>
  );
}

/** Slices ready to build anywhere in the plan; the list's one quiet `Build ready` line shows only while it is above zero. */
const readyIn = (index: PlanIndex): number => [...index.entries.values()].filter((entry) => entry.status.kind === 'planned').length;

type PageProps = Pick<PhoneRoadmapProps, 'projectId' | 'backTo' | 'index' | 'filter' | 'onFilter' | 'onArchive' | 'opened' | 'onOpen' | 'highlighted' | 'types'> & { readonly milestone: Milestone };

/** A milestone opened from the list: its progress, its slices that match the filters, its records; Back returns to the list. */
function MilestonePage({ projectId, milestone, backTo, index, filter, onFilter, onArchive, opened, onOpen, highlighted, types }: PageProps) {
  const status = MILESTONE_STATUS_TONE[milestone.status];
  const code = shownMilestoneCode(milestone);
  const entries = matchingEntries(milestone, index, filter);
  const ready = plannedIn(milestone, index);
  return (
    <DrillPage
      title={milestone.title}
      backLabel="Roadmap"
      backTo={backTo}
      meta={<WorkStatus {...status} />}
      actions={<MilestoneMenu milestone={milestone} onArchive={onArchive} touch />}
      footer={ready === 0 ? null : <BuildReady key={milestone.milestoneId} projectId={projectId} count={ready} milestoneId={milestone.milestoneId} />}
    >
      <div className="flex min-w-0 flex-wrap items-center gap-x-2">
        <SliceFilters index={index} milestone={milestone} phone filter={filter} onChange={onFilter} types={types} shownCount={entries.length} />
      </div>
      {milestone.purpose !== '' && <Text variant="small" muted as="p" title={milestone.purpose} className="line-clamp-2">{milestone.purpose}</Text>}
      <Row gap={2} wrap>
        {code !== null && <Text variant="caption" muted className="tabular-nums">{code}</Text>}
        <MilestoneProgress milestone={milestone} />
      </Row>
      <MilestoneBranch key={`branch-${milestone.milestoneId}`} projectId={projectId} milestone={milestone} touch />
      <MilestoneAttachments key={milestone.milestoneId} projectId={projectId} milestone={milestone} />
      {milestone.slices.length === 0 ? <EmptyState size="panel" icon="square-kanban" title="No slices yet" description="Slices appear here once the Lead has planned this milestone." />
        : entries.length === 0 ? <EmptyState size="panel" description="No slices here match your filters." action={<Button size="sm" onClick={() => onFilter(cleared(filter))}>Clear filters</Button>} />
        : <WorkRows>{entries.map((entry) => <SliceRow key={entry.slice.sliceId} projectId={projectId} entry={entry} index={index} layout="stacked" opened={opened} highlighted={highlighted.has(entry.slice.sliceId)} onOpen={onOpen} />)}</WorkRows>}
    </DrillPage>
  );
}
