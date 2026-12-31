import type { MilestoneId, SliceId } from '@relay-v3/contract';
import { useState, type ReactNode } from 'react';
import { ArchivedMilestones, MilestoneAttachments, MilestoneMenu, MilestoneProgress, shownMilestoneCode, type ArchivedPlan } from './MilestoneParts';
import { Button } from './relay/Button';
import { Text } from './relay/Layout';
import { DrillPage, MobileBody, MobileFooter } from './relay/Mobile';
import { EmptyState, FlatList, FlatListRow, StatusRow } from './relay/Panel';
import { SegmentedControl } from './relay/SegmentedControl';
import { MILESTONE_STATUS_TONE } from './relay/Status';
import { PullSection } from './SliceSlideOver';
import { MilestoneBranch } from './MilestoneBranch';
import { SliceRow, WorkRows, WorkStatus } from './SliceRow';
import { BuildReady, plannedIn } from './BuildReady';
import { TicketLink } from './TicketLink';
import { cleared, matchingEntries, SliceFilters, type WorkFilter } from './WorkFilters';
import type { Entry, Milestone, PlanIndex } from './work-index';
import { Parallelism, shownWaves, WaveCue, WaveGroups } from './WorkWaves';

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
  readonly backLabel: string;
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
  /** Above the live milestone list. */
  readonly lead?: ReactNode;
}

export function PhoneRoadmap({ projectId, milestones, milestone, onDrill, backTo, backLabel, index, filter, onFilter, archived, archiveBusy, onArchive, onUnarchive, opened, onOpen, highlighted, types, lead }: PhoneRoadmapProps) {
  if (milestone !== undefined) return <MilestonePage projectId={projectId} milestone={milestone} backTo={backTo} backLabel={backLabel} index={index} filter={filter} onFilter={onFilter} onArchive={onArchive} opened={opened} onOpen={onOpen} highlighted={highlighted} types={types} />;
  const ready = filter.scope === 'active' && milestones.length > 0 ? readyIn(index) : 0;
  return (
    <>
      <MobileBody flush>
        {filter.scope === 'active' ? lead : null}
        {filter.scope === 'archived' ? (
          <div className="flex min-w-0 flex-col gap-3 p-4">
            <Text variant="small" muted as="p">Showing archived milestones</Text>
            <ArchivedMilestones projectId={projectId} archived={archived} busy={archiveBusy} onUnarchive={onUnarchive} />
          </div>
        ) : milestones.length === 0 ? <EmptyState size="page" icon="square-kanban" title="No milestones yet" description="Milestones appear here once the Lead has planned the roadmap." />
          : <MilestoneRows projectId={projectId} milestones={milestones} onDrill={onDrill} />}
      </MobileBody>
      {ready > 0 ? <MobileFooter><BuildReady projectId={projectId} count={ready} /></MobileFooter> : null}
    </>
  );
}

function MilestoneRows({ projectId, milestones, onDrill }: { readonly projectId: string; readonly milestones: readonly Milestone[]; readonly onDrill: (milestoneId: MilestoneId) => void }) {
  return (
    <FlatList aria-label="Milestones">
      {milestones.map((each) => {
        const tone = MILESTONE_STATUS_TONE[each.status];
        const code = shownMilestoneCode(each);
        return (
          <FlatListRow key={each.milestoneId}>
            <StatusRow
              tone={tone.tone}
              code={code}
              title={each.title}
              link={<TicketLink projectId={projectId} ticket={each.ticket} />}
              badge={tone.word}
              meta={<span className="inline-flex items-center gap-2 [&_[role=progressbar]]:h-[3px] [&_[role=progressbar]]:w-20 [&_[role=progressbar]]:shrink-0"><MilestoneProgress milestone={each} thin /><WaveCue milestone={each} /></span>}
              onClick={() => onDrill(each.milestoneId)}
            />
          </FlatListRow>
        );
      })}
    </FlatList>
  );
}

/** Slices ready to build anywhere in the plan; the list's one quiet `Build ready` line shows only while it is above zero. */
const readyIn = (index: PlanIndex): number => [...index.entries.values()].filter((entry) => entry.status.kind === 'planned').length;

type PageProps = Pick<PhoneRoadmapProps, 'projectId' | 'backTo' | 'backLabel' | 'index' | 'filter' | 'onFilter' | 'onArchive' | 'opened' | 'onOpen' | 'highlighted' | 'types'> & { readonly milestone: Milestone };

/** A milestone opened from the list: its progress, its slices that match the filters, its records; Back returns to the list. */
function MilestonePage({ projectId, milestone, backTo, backLabel, index, filter, onFilter, onArchive, opened, onOpen, highlighted, types }: PageProps) {
  const status = MILESTONE_STATUS_TONE[milestone.status];
  const code = shownMilestoneCode(milestone);
  const entries = matchingEntries(milestone, index, filter);
  const ready = plannedIn(milestone, index);
  const [mode, setMode] = useState<'list' | 'waves'>('list');
  const hasWaves = shownWaves(milestone) !== null;
  const row = (entry: Entry) => <SliceRow key={entry.slice.sliceId} projectId={projectId} entry={entry} index={index} layout="stacked" opened={opened} highlighted={highlighted.has(entry.slice.sliceId)} onOpen={onOpen} />;
  return (
    <DrillPage
      title={code ?? 'Milestone'}
      backLabel={backLabel}
      backTo={backTo}
      meta={<WorkStatus {...status} />}
      actions={<MilestoneMenu milestone={milestone} onArchive={onArchive} touch />}
      footer={ready === 0 ? null : <BuildReady key={milestone.milestoneId} projectId={projectId} count={ready} milestoneId={milestone.milestoneId} />}
      flush
    >
      <div className="flex min-w-0 flex-col gap-3 px-4 pt-3">
        <div className="flex min-w-0 items-start gap-2">
          <h2 className="title m-0 min-w-0 flex-1 wrap-anywhere">{milestone.title}</h2>
          <span className="flex pt-0.5"><TicketLink projectId={projectId} ticket={milestone.ticket} /></span>
        </div>
        {milestone.purpose !== '' && <Text variant="small" muted as="p" title={milestone.purpose} className="line-clamp-2">{milestone.purpose}</Text>}
        <div className="flex min-w-0 flex-wrap items-center gap-x-3.5 gap-y-2">
          <span className="flex">
            <MilestoneProgress milestone={milestone} />
          </span>
          <Parallelism projectId={projectId} milestone={milestone} />
        </div>
        <MilestoneBranch key={`branch-${milestone.milestoneId}`} projectId={projectId} milestone={milestone} touch />
        <PullSection projectId={projectId} link={milestone} />
        <MilestoneAttachments key={milestone.milestoneId} projectId={projectId} milestone={milestone} />
        <div className="flex min-w-0 flex-wrap items-center gap-x-2">
          {hasWaves && <SegmentedControl aria-label="Roadmap layout" size="touch" items={[{ value: 'list', label: 'List' }, { value: 'waves', label: 'Waves' }]} value={mode} onValueChange={(next) => setMode(next as 'list' | 'waves')} />}
          <SliceFilters index={index} milestone={milestone} phone filter={filter} onChange={onFilter} types={types} shownCount={entries.length} />
        </div>
      </div>
      {milestone.slices.length === 0 ? <div className="px-4 pb-4"><EmptyState size="panel" icon="square-kanban" title="No slices yet" description="Slices appear here once the Lead has planned this milestone." /></div>
        : entries.length === 0 ? <div className="px-4 pb-4"><EmptyState size="panel" description="No slices here match your filters." action={<Button size="sm" onClick={() => onFilter(cleared(filter))}>Clear filters</Button>} /></div>
        : hasWaves && mode === 'waves' ? <WaveGroups key={milestone.milestoneId} milestone={milestone} entries={entries} index={index}>{row}</WaveGroups>
        : <WorkRows label={`${code ?? milestone.title} slices`}>{entries.map(row)}</WorkRows>}
    </DrillPage>
  );
}
