import { useContext, useEffect, useState } from 'react';
import type { PlanMilestone } from '../../../src/shared/contracts/plan';
import type { Bridge } from '../bridge';
import type { PlanActions } from '../cockpit/Plan';
import type { RoadmapActions } from '../next/Roadmap';
import { InsideRelay, PageTitle } from '../inside';
import { ListDetail, Tabs } from '../kit';
import { Board, type BoardActions } from '../shell/Board';
import { MilestonePage } from '../shell/Milestone';
import type { SliceEntry } from '../shell/model';
import { useIsMobile } from '../shell/useIsMobile';
import { Decisions } from './Decisions';
import { MilestoneItems, type ItemsView, type MilestoneItemsProps } from './MilestoneItems';
import { MilestoneList, defaultMilestone } from './MilestoneList';
import type { RoadmapFilter } from './standing';
import { useTrace } from './useTrace';

/** The page's two tabs; each is a route of its own (`/p/:id/roadmap`, `/p/:id/board`). */
export type RoadmapTab = 'roadmap' | 'board';

const TABS: { id: RoadmapTab; label: string }[] = [
  { id: 'roadmap', label: 'Milestones' },
  { id: 'board', label: 'Board' },
];

/** Where a project's List / Graph choice is kept, so it outlives a reload. */
export const viewKey = (projectId: string) => `relay.roadmap.view:${projectId}`;

function readView(projectId: string): ItemsView {
  try {
    return localStorage.getItem(viewKey(projectId)) === 'graph' ? 'graph' : 'list';
  } catch {
    return 'list';
  }
}

/** The List / Graph choice for this project, read from and written to `localStorage`. */
function useItemsView(projectId: string): [ItemsView, (view: ItemsView) => void] {
  const [view, setView] = useState<ItemsView>(() => readView(projectId));
  useEffect(() => setView(readView(projectId)), [projectId]);
  const choose = (next: ItemsView) => {
    setView(next);
    try {
      localStorage.setItem(viewKey(projectId), next);
    } catch {
      // (a window with no storage of its own: the choice lasts while the page is shown)
    }
  };
  return [view, choose];
}

export interface RoadmapPageProps {
  projectId: string;
  tab: RoadmapTab;
  /** The milestone the address names, if any. */
  milestoneId?: string;
  milestones: PlanMilestone[];
  entries: SliceEntry[];
  /** The slice whose drawer is open, if any. */
  selectedSlice?: string;
  actions: Pick<PlanActions, 'planMilestone' | 'openChat' | 'build'>;
  more: RoadmapActions;
  board: BoardActions;
  /** Goes to a tab, or to a milestone on the Milestones tab (null: none named). */
  onTab(tab: RoadmapTab): void;
  onMilestone(id: string | null): void;
  onSlice(specPath: string): void;
  /** Test override for the phone layout (< 900px). */
  mobile?: boolean;
  /** Where the milestone's decisions are read from (the view `trace:<project folder>:<milestone>`); left out, none show. */
  bridge?: Bridge;
  projectRoot?: string;
  /** The decision the address names (`/roadmap/<milestone>/d<n>`), by its number. */
  decision?: number;
  /** Opens a question's address (`/roadmap/<milestone>/i<n>`), from the decision it led to. */
  onInvestigation?(id: string): void;
}

/**
 * The Roadmap: Milestones (the milestone list on the left, the chosen milestone on the right, or the default one
 * without changing the address) and Board (the Board as it is), as two tabs of one page.
 */
export function RoadmapPage(props: RoadmapPageProps) {
  const { projectId, tab, onTab } = props;
  return (
    <div className="rp-page">
      <PageTitle>Roadmap</PageTitle>
      <Tabs<RoadmapTab> label="Roadmap" tabs={TABS} value={tab} onChange={onTab} />
      <div className="rp-body">{tab === 'board' ? <BoardTab {...props} /> : <MilestonesTab key={projectId} {...props} />}</div>
    </div>
  );
}

/** The Board, with its own page title held back: the page's is "Roadmap". */
function BoardTab({ milestones, entries, selectedSlice, board, mobile }: RoadmapPageProps) {
  const inside = useContext(InsideRelay);
  return (
    <InsideRelay.Provider value={inside ? { ...inside, title: null } : inside}>
      <Board milestones={milestones} entries={entries} selected={selectedSlice} act={board} mobile={mobile} />
    </InsideRelay.Provider>
  );
}

function MilestonesTab({ projectId, milestoneId, milestones, entries, selectedSlice, actions, more, onMilestone, onSlice, mobile: mobileOverride, ...trace }: RoadmapPageProps) {
  const [filter, setFilter] = useState<RoadmapFilter>('all');
  const [view, setView] = useItemsView(projectId);
  const mobile = useIsMobile(mobileOverride);
  const named = milestoneId ? milestones.find((milestone) => milestone.id === milestoneId) : undefined;
  const shown = named ?? defaultMilestone(milestones, entries);
  const chosen = Boolean(named);
  // (on a phone with none chosen the list shows alone: the milestone, and its buttons in the page bar, are not drawn)
  const drawn = shown && (chosen || !mobile) ? shown : undefined;
  return (
    <ListDetail
      label="Milestones"
      list={<MilestoneList milestones={milestones} entries={entries} selected={shown?.id ?? null} onPick={(id) => onMilestone(id)} filter={filter} onFilter={setFilter} />}
      chosen={chosen}
      backLabel="All milestones"
      onBack={() => onMilestone(null)}
    >
      {drawn ? (
        <div className="rp-milestone">
          <MilestonePage milestone={drawn} entries={entries.filter((entry) => entry.milestone.id === drawn.id)} actions={actions} more={more}>
            <ItemsAndDecisions {...trace} decision={named ? trace.decision : undefined} items={{ milestone: drawn, entries, view, onView: setView, selected: selectedSlice ? { kind: 'slice', specPath: selectedSlice } : undefined, onSlice }} />
          </MilestonePage>
        </div>
      ) : null}
    </ListDetail>
  );
}

type TraceProps = Pick<RoadmapPageProps, 'bridge' | 'projectRoot' | 'decision' | 'onInvestigation'>;

/** The milestone's items, and beside or under them its decisions, when there are any and a bridge to read them from. */
function ItemsAndDecisions({ bridge, projectRoot, items, ...rest }: TraceProps & { items: MilestoneItemsProps }) {
  return bridge && projectRoot ? <Traced bridge={bridge} projectRoot={projectRoot} items={items} {...rest} /> : <MilestoneItems {...items} />;
}

function Traced({ bridge, projectRoot, items, decision, onInvestigation }: TraceProps & { bridge: Bridge; projectRoot: string; items: MilestoneItemsProps }) {
  const trace = useTrace(bridge, projectRoot, items.milestone.id);
  const decisions = trace?.decisions ?? [];
  // (with no decisions there is no column and no heading)
  return (
    <div className="dec-grid" data-decisions={decisions.length ? 'true' : 'false'}>
      <MilestoneItems {...items} />
      {decisions.length ? (
        <Decisions
          decisions={decisions}
          investigations={trace?.investigations ?? []}
          entries={items.entries.filter((entry) => entry.milestone.id === items.milestone.id)}
          highlight={decision}
          onSlice={items.onSlice}
          onInvestigation={onInvestigation}
        />
      ) : null}
    </div>
  );
}
