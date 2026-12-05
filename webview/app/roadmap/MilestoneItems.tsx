import { useState, type ReactElement } from 'react';
import type { PlanMilestone } from '../../../src/shared/contracts/plan';
import type { Decision, Investigation } from '../../../src/shared/contracts/trace';
import { KIND_WORD, SLICE_KINDS, type SliceKind } from '../../../src/shared/sliceKinds';
import { Disclosure, FilterChip, KindMark, SegControl } from '../kit';
import { standingOf, type SliceEntry } from '../shell/model';
import type { RoadmapMapProps } from '../shell/Roadmap';
import { useIsMobile } from '../shell/useIsMobile';
import { investigationKind, questionLedTo } from './InvestigationDrawer';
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
  /** The milestone's questions (the `trace:` view): a running one sits in Now, an answered one in Done. */
  investigations?: Investigation[];
  /** Its decisions, for the slices a question led to through them. */
  decisions?: Decision[];
  /** The question whose drawer is open, by its id. */
  pickedInvestigation?: string;
  /** Opens a question's drawer; left out, questions are not listed. */
  onInvestigation?(id: string): void;
}

/** The kind chips' filter: a slice's kind, or Questions. */
type ItemKind = SliceKind | 'question';

const VIEWS: { value: ItemsView; label: string }[] = [
  { value: 'list', label: 'List' },
  { value: 'graph', label: 'Graph' },
];

/**
 * A milestone's slices: one list grouped Now, Next and Done (Done folded, Next six then "and n more"), narrowed to one
 * kind by chips above 12 items, or, with Graph, the dependency graph of what is still to do.
 */
export function MilestoneItems({ milestone, entries, view, onView, selected, onSlice, investigations = [], decisions = [], pickedInvestigation, onInvestigation }: MilestoneItemsProps) {
  const [kind, setKind] = useState<ItemKind | 'all'>('all');
  const mobile = useIsMobile();
  const own = entries.filter((entry) => entry.milestone.id === milestone.id);
  const questions = onInvestigation ? investigations : [];
  const groups = itemGroups(own);
  const picked = selected?.kind === 'slice' ? selected.specPath : undefined;
  const counts = new Map<ItemKind, number>([...SLICE_KINDS.map((each): [ItemKind, number] => [each, own.filter((entry) => entry.slice.kind === each).length]), ['question', questions.length]]);
  const kinds = [...SLICE_KINDS, 'question' as const].filter((each) => counts.get(each) || each === kind);
  const total = own.length + questions.length;
  const chips = view === 'list' && total > KIND_CHIPS_ABOVE;
  const narrowed = chips && kind !== 'all' ? kind : null;
  const row = (entry: SliceEntry) => <ItemRow key={entry.slice.specPath} entry={entry} current={entry.slice.specPath === picked} onSlice={onSlice} />;
  const question = (one: Investigation) => (
    <QuestionRow key={one.id} investigation={one} slices={questionLedTo(one, decisions, own).length} current={one.id === pickedInvestigation} onOpen={() => onInvestigation?.(one.id)} />
  );
  const asked = { running: questions.filter((one) => one.state === 'running'), answered: questions.filter((one) => one.state === 'answered') };

  return (
    <section className="mi" aria-label="Items">
      <header className="mi-head">
        <h3 className="mi-title">
          Items <span className="mi-n">{total}</span>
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
              {each === 'question' ? 'Questions' : KIND_WORD[each]}
            </FilterChip>
          ))}
        </div>
      ) : null}
      {!total ? <p className="mi-none">No slices yet.</p> : null}
      {total && view === 'graph' ? <ItemsGraph milestone={milestone} groups={groups} running={asked.running} selected={selected} mobile={mobile} onSlice={onSlice} onInvestigation={onInvestigation} /> : null}
      {total && view === 'list' && narrowed ? (
        <KindList rows={narrowed === 'question' ? [...asked.running, ...asked.answered].map(question) : [...groups.now, ...groups.next, ...groups.done].filter((entry) => entry.slice.kind === narrowed).map(row)} />
      ) : null}
      {total && view === 'list' && !narrowed ? <GroupedList groups={groups} asked={asked} picked={picked} pickedInvestigation={pickedInvestigation} row={row} question={question} /> : null}
    </section>
  );
}

function KindList({ rows }: { rows: ReactElement[] }) {
  return rows.length ? <div className="mi-rows">{rows}</div> : <p className="mi-none">Nothing of this kind.</p>;
}

interface GroupedListProps {
  groups: ItemGroups;
  asked: { running: Investigation[]; answered: Investigation[] };
  picked?: string;
  pickedInvestigation?: string;
  row(entry: SliceEntry): ReactElement;
  question(one: Investigation): ReactElement;
}

function GroupedList({ groups, asked, picked, pickedInvestigation, row, question }: GroupedListProps) {
  const [allNext, setAllNext] = useState(false);
  const [doneOpen, setDoneOpen] = useState<boolean | null>(null);
  // (a chosen row is not hidden behind a fold, until the owner closes it)
  const nextOpen = allNext || groups.next.slice(NEXT_SHOWN).some((entry) => entry.slice.specPath === picked);
  const showDone = doneOpen ?? (groups.done.some((entry) => entry.slice.specPath === picked) || asked.answered.some((one) => one.id === pickedInvestigation));
  const now = groups.now.length + asked.running.length;
  const done = groups.done.length + asked.answered.length;
  const nextShown = nextOpen ? groups.next : groups.next.slice(0, NEXT_SHOWN);
  const more = groups.next.length - nextShown.length;
  return (
    <div className="mi-rows">
      {now ? <GroupHead name="Now" count={now} /> : null}
      {groups.now.map(row)}
      {asked.running.map(question)}
      {groups.next.length ? <GroupHead name="Next" count={groups.next.length} /> : null}
      {nextShown.map(row)}
      {more > 0 ? (
        <button type="button" className="mi-more" onClick={() => setAllNext(true)}>
          {`and ${more} more`}
        </button>
      ) : null}
      {done ? (
        <Disclosure open={showDone} onToggle={setDoneOpen} label={`Show ${done} done`} openLabel={`Hide the ${done} done`}>
          {groups.done.map(row)}
          {asked.answered.map(question)}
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

/** A question's row: a diamond where a slice has a dot, its agent's initial where a slice has its number. */
function QuestionRow({ investigation: one, slices, current, onOpen }: { investigation: Investigation; slices: number; current: boolean; onOpen(): void }) {
  const running = one.state === 'running';
  const line = running ? `${one.agent ?? 'An agent'} · running` : `${one.shortAnswer ?? 'Answered'} · led to ${slices} ${slices === 1 ? 'slice' : 'slices'}`;
  return (
    <button type="button" className="mi-row" data-question={one.id} aria-current={current ? 'true' : undefined} aria-label={`${one.question}, ${line}`} onClick={onOpen}>
      <span className="mi-dot">
        <span className={`inv-dia${running ? ' inv-dia-run' : ''}`} aria-hidden="true" />
      </span>
      <span className="mi-num">{(one.agent ?? '?').slice(0, 1).toUpperCase()}</span>
      <span className="mi-text">
        <span className="mi-name">{one.question}</span>
        <span className="mi-line">{line}</span>
      </span>
      <KindMark kind={investigationKind(one)} />
    </button>
  );
}

interface ItemsGraphProps {
  milestone: PlanMilestone;
  groups: ItemGroups;
  /** Running questions: dashed diamond nodes, joined to the slices that name them. */
  running: Investigation[];
  selected?: RoadmapMapProps['selected'];
  mobile: boolean;
  onSlice(specPath: string): void;
  onInvestigation?(id: string): void;
}

function ItemsGraph({ milestone, groups, running, selected, mobile, onSlice, onInvestigation }: ItemsGraphProps) {
  const todo = [...groups.now, ...groups.next];
  const paths = new Set(todo.map((entry) => entry.slice.specPath));
  const left = groups.done.length;
  return (
    <div className="mi-graph">
      {todo.length || running.length ? (
        <MilestoneGraph
          milestone={{ ...milestone, slices: milestone.slices.filter((slice) => paths.has(slice.specPath)) }}
          entries={todo}
          selected={selected}
          mobile={mobile}
          onSlice={onSlice}
          questions={running}
          onQuestion={onInvestigation}
        />
      ) : (
        <p className="mi-none">Nothing left to do.</p>
      )}
      {left ? <p className="mi-left">{`${left} done ${left === 1 ? 'is' : 'are'} left out`}</p> : null}
    </div>
  );
}
