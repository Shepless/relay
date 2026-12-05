import { useState, type ReactElement } from 'react';
import type { PlanMilestone } from '../../../src/shared/contracts/plan';
import { KIND_WORD, SLICE_KINDS, type SliceKind } from '../../../src/shared/sliceKinds';
import { Disclosure, FilterChip, KindMark, SegControl } from '../kit';
import { standingOf, type SliceEntry } from '../shell/model';
import type { RoadmapMapProps } from '../shell/Roadmap';
import { useIsMobile } from '../shell/useIsMobile';
import { MilestoneGraph, StatusDot } from './MilestoneGraph';
import { sliceRowStatus } from './standing';

/** How a milestone's items are shown: one list, or the dependency graph of what is still to do. */
export type ItemsView = 'list' | 'graph';

/** How many Next rows show before "and n more". */
export const NEXT_SHOWN = 6;

/** The kind chips show only for a milestone of more items than this. */
export const KIND_CHIPS_ABOVE = 12;

export interface ItemGroups {
  /** Needs you, then being worked on. */
  now: SliceEntry[];
  /** Ready, then waiting its turn. */
  next: SliceEntry[];
  /** Merged. */
  done: SliceEntry[];
}

/** Puts every slice in exactly one of Now (needs you, being worked on), Next (ready, waiting) and Done (merged), each in roadmap order. */
export function itemGroups(entries: readonly SliceEntry[]): ItemGroups {
  const of = (...groups: SliceEntry['group'][]) => groups.flatMap((group) => entries.filter((entry) => entry.group === group));
  return { now: of('needs', 'active'), next: of('next', 'later'), done: of('done') };
}

export interface MilestoneItemsProps {
  milestone: PlanMilestone;
  entries: SliceEntry[];
  view: ItemsView;
  onView(view: ItemsView): void;
  selected?: RoadmapMapProps['selected'];
  onSlice(specPath: string): void;
}

const VIEWS: { value: ItemsView; label: string }[] = [
  { value: 'list', label: 'List' },
  { value: 'graph', label: 'Graph' },
];

/**
 * A milestone's slices: one list grouped Now, Next and Done (Done folded, Next six then "and n more"), narrowed to one
 * kind by chips above 12 items, or, with Graph, the dependency graph of what is still to do.
 */
export function MilestoneItems({ milestone, entries, view, onView, selected, onSlice }: MilestoneItemsProps) {
  const [kind, setKind] = useState<SliceKind | 'all'>('all');
  const mobile = useIsMobile();
  const own = entries.filter((entry) => entry.milestone.id === milestone.id);
  const groups = itemGroups(own);
  const picked = selected?.kind === 'slice' ? selected.specPath : undefined;
  const counts = new Map(SLICE_KINDS.map((each) => [each, own.filter((entry) => entry.slice.kind === each).length]));
  const kinds = SLICE_KINDS.filter((each) => counts.get(each) || each === kind);
  const chips = view === 'list' && own.length > KIND_CHIPS_ABOVE;
  const narrowed = chips && kind !== 'all' ? kind : null;
  const row = (entry: SliceEntry) => <ItemRow key={entry.slice.specPath} entry={entry} current={entry.slice.specPath === picked} onSlice={onSlice} />;

  return (
    <section className="mi" aria-label="Items">
      <header className="mi-head">
        <h3 className="mi-title">
          Items <span className="mi-n">{own.length}</span>
        </h3>
        <SegControl label="View" value={view} options={VIEWS} onChange={onView} />
      </header>
      {chips ? (
        <div className="mi-chips" role="group" aria-label="Filter by kind">
          <FilterChip active={kind === 'all'} count={own.length} onClick={() => setKind('all')}>
            All
          </FilterChip>
          {kinds.map((each) => (
            <FilterChip key={each} active={kind === each} count={counts.get(each)} onClick={() => setKind(each)}>
              {KIND_WORD[each]}
            </FilterChip>
          ))}
        </div>
      ) : null}
      {!own.length ? <p className="mi-none">No slices yet.</p> : null}
      {own.length && view === 'graph' ? <ItemsGraph milestone={milestone} groups={groups} selected={selected} mobile={mobile} onSlice={onSlice} /> : null}
      {own.length && view === 'list' && narrowed ? <KindList entries={[...groups.now, ...groups.next, ...groups.done].filter((entry) => entry.slice.kind === narrowed)} row={row} /> : null}
      {own.length && view === 'list' && !narrowed ? <GroupedList groups={groups} picked={picked} row={row} /> : null}
    </section>
  );
}

function KindList({ entries, row }: { entries: SliceEntry[]; row(entry: SliceEntry): ReactElement }) {
  return entries.length ? <div className="mi-rows">{entries.map(row)}</div> : <p className="mi-none">Nothing of this kind.</p>;
}

function GroupedList({ groups, picked, row }: { groups: ItemGroups; picked?: string; row(entry: SliceEntry): ReactElement }) {
  const [allNext, setAllNext] = useState(false);
  const [doneOpen, setDoneOpen] = useState<boolean | null>(null);
  // (a chosen row is not hidden behind a fold, until the owner closes it)
  const nextOpen = allNext || groups.next.slice(NEXT_SHOWN).some((entry) => entry.slice.specPath === picked);
  const showDone = doneOpen ?? groups.done.some((entry) => entry.slice.specPath === picked);
  const nextShown = nextOpen ? groups.next : groups.next.slice(0, NEXT_SHOWN);
  const more = groups.next.length - nextShown.length;
  return (
    <div className="mi-rows">
      {groups.now.length ? <GroupHead name="Now" count={groups.now.length} /> : null}
      {groups.now.map(row)}
      {groups.next.length ? <GroupHead name="Next" count={groups.next.length} /> : null}
      {nextShown.map(row)}
      {more > 0 ? (
        <button type="button" className="mi-more" onClick={() => setAllNext(true)}>
          {`and ${more} more`}
        </button>
      ) : null}
      {groups.done.length ? (
        <Disclosure open={showDone} onToggle={setDoneOpen} label={`Show ${groups.done.length} done`} openLabel={`Hide the ${groups.done.length} done`}>
          {groups.done.map(row)}
        </Disclosure>
      ) : null}
    </div>
  );
}

function GroupHead({ name, count }: { name: string; count: number }) {
  return (
    <h4 className="mi-group">
      {name} <span className="mi-n">{count}</span>
    </h4>
  );
}

function ItemRow({ entry, current, onSlice }: { entry: SliceEntry; current: boolean; onSlice(specPath: string): void }) {
  const standing = standingOf(entry);
  const line = sliceRowStatus(entry);
  return (
    <button
      type="button"
      className="mi-row"
      data-item={entry.slice.specPath}
      aria-current={current ? 'true' : undefined}
      aria-label={`${entry.n} ${entry.slice.title}, ${line}`}
      onClick={() => onSlice(entry.slice.specPath)}
    >
      <span className="mi-dot">
        <StatusDot tone={standing.tone} />
      </span>
      <span className="mi-num">{entry.n}</span>
      <span className="mi-text">
        <span className="mi-name">{entry.slice.title}</span>
        <span className="mi-line">{line}</span>
      </span>
      <KindMark kind={entry.slice.kind} />
    </button>
  );
}

function ItemsGraph({ milestone, groups, selected, mobile, onSlice }: { milestone: PlanMilestone; groups: ItemGroups; selected?: RoadmapMapProps['selected']; mobile: boolean; onSlice(specPath: string): void }) {
  const todo = [...groups.now, ...groups.next];
  const paths = new Set(todo.map((entry) => entry.slice.specPath));
  const left = groups.done.length;
  return (
    <div className="mi-graph">
      {todo.length ? (
        <MilestoneGraph milestone={{ ...milestone, slices: milestone.slices.filter((slice) => paths.has(slice.specPath)) }} entries={todo} selected={selected} mobile={mobile} onSlice={onSlice} />
      ) : (
        <p className="mi-none">Nothing left to do.</p>
      )}
      {left ? <p className="mi-left">{`${left} done ${left === 1 ? 'is' : 'are'} left out`}</p> : null}
    </div>
  );
}
