import { useContext, useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import type { PlanMilestone } from '../../../src/shared/contracts/plan';
import type { Trace } from '../../../src/shared/contracts/trace';
import type { Bridge } from '../bridge';
import type { PlanActions } from '../cockpit/Plan';
import type { RoadmapActions } from '../next/Roadmap';
import { InsideRelay, PageTitle } from '../inside';
import { ListDetail, Tabs } from '../kit';
import { Board, type BoardActions } from '../shell/Board';
import { MilestonePage, reportUrl } from '../shell/Milestone';
import type { SliceEntry } from '../shell/model';
import { useIsMobile } from '../shell/useIsMobile';
import { useView } from '../views';
import { Decisions } from './Decisions';
import { InvestigationDrawer } from './InvestigationDrawer';
import { MilestoneItems, type ItemsView, type MilestoneItemsProps } from './MilestoneItems';
import { MilestoneList, defaultMilestone } from './MilestoneList';
import type { RoadmapFilter } from './standing';
import { useTotals } from './useTotals';
import { traceView } from './useTrace';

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
  /** The question the address names (`/roadmap/<milestone>/i<n>`), by its number: its drawer opens. */
  investigation?: number;
  /** Shows a decision on its milestone (`/roadmap/<milestone>/d<n>`), from a question's drawer. */
  onDecision?(id: string): void;
}

/** Stands in for a bridge when there is none: no view is read. */
const NO_BRIDGE = { peekView: () => undefined, watchView: () => () => undefined } as unknown as Bridge;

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

function MilestonesTab({ projectId, milestoneId, milestones, entries, selectedSlice, actions, more, onMilestone, onSlice, mobile: mobileOverride, ...rest }: RoadmapPageProps) {
  const { bridge, projectRoot, decision, investigation, onInvestigation, onDecision } = rest;
  const [filter, setFilter] = useState<RoadmapFilter>('all');
  const [view, setView] = useItemsView(projectId);
  const mobile = useIsMobile(mobileOverride);
  const named = milestoneId ? milestones.find((milestone) => milestone.id === milestoneId) : undefined;
  const shown = named ?? defaultMilestone(milestones, entries);
  const chosen = Boolean(named);
  // (on a phone with none chosen the list shows alone: the milestone, and its buttons in the page bar, are not drawn)
  const drawn = shown && (chosen || !mobile) ? shown : undefined;
  const traced = Boolean(bridge && projectRoot && drawn);
  const trace = useView<Trace>(bridge ?? NO_BRIDGE, traced && drawn ? traceView(projectRoot as string, drawn.id) : 'none');
  // (its costs from the Efficiency report and the trace, both views of their own: the Roadmap adds nothing up)
  const totals = useTotals(bridge, drawn?.id, trace);
  const own = drawn ? entries.filter((entry) => entry.milestone.id === drawn.id) : [];
  // (the address's question opens its drawer; Shell leaves it out while one of its own drawers is open)
  const asked = named && investigation !== undefined ? trace?.investigations.find((one) => one.n === investigation) : undefined;
  const items: MilestoneItemsProps | undefined = drawn
    ? {
        milestone: drawn,
        entries,
        view,
        onView: setView,
        selected: selectedSlice ? { kind: 'slice', specPath: selectedSlice } : undefined,
        onSlice,
        investigations: trace?.investigations,
        decisions: trace?.decisions,
        pickedInvestigation: asked?.id,
        onInvestigation,
      }
    : undefined;
  return (
    <ListDetail
      label="Milestones"
      list={<MilestoneList milestones={milestones} entries={entries} selected={shown?.id ?? null} onPick={(id) => onMilestone(id)} filter={filter} onFilter={setFilter} />}
      chosen={chosen}
      backLabel="All milestones"
      onBack={() => onMilestone(null)}
      drawer={
        asked && named
          ? {
              key: asked.id,
              label: `Question · ${named.tag ?? named.id}`,
              onClose: () => onMilestone(named.id),
              children: (slots) => (
                <>
                  {slots.title ? createPortal(<h2>{`Question · ${named.tag ?? named.id}`}</h2>, slots.title) : null}
                  <InvestigationDrawer investigation={asked} decisions={trace?.decisions ?? []} entries={own} bridge={bridge} openChat={actions.openChat} onSlice={onSlice} onDecision={onDecision} />
                </>
              ),
            }
          : null
      }
    >
      {drawn && items ? (
        <div className="rp-milestone">
          <MilestonePage milestone={drawn} entries={own} actions={actions} more={more} totals={totals} report={reportUrl(projectId, drawn.id)}>
            {traced ? (
              <ItemsAndDecisions trace={trace} items={items} decision={named ? decision : undefined} onInvestigation={onInvestigation} />
            ) : (
              <MilestoneItems {...items} />
            )}
          </MilestonePage>
        </div>
      ) : null}
    </ListDetail>
  );
}

/** The milestone's items, and beside or under them its decisions when there are any. */
function ItemsAndDecisions({ trace, items, decision, onInvestigation }: { trace?: Trace; items: MilestoneItemsProps; decision?: number; onInvestigation?(id: string): void }) {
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
