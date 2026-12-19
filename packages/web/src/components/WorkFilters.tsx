import type { ReactNode } from 'react';
import { Button, IconButton } from './relay/Button';
import { Input, Select } from './relay/Form';
import { PickRow } from './relay/Mobile';
import { SegmentedControl } from './relay/SegmentedControl';
import { Toolbar } from './relay/Shell';
import { StatusDot, StatusIcon } from './relay/Status';
import { RailLabel, Sheet } from './relay/Templates';
import { LANES, SliceWorkType, laneOf, type Entry, type LaneId, type PlanIndex } from './WorkBoard';

/**
 * The Work screen's one filter state, shared by the desktop `Toolbar` and the phone's form `Sheet`: which milestones
 * (live or archived), a search, a status group and a work type. Statuses group as the Board's lanes do, from
 * `sliceStatusOf` kinds only.
 */

type Scope = 'active' | 'archived';

export interface WorkFilter {
  readonly scope: Scope;
  readonly query: string;
  readonly status: LaneId | 'all';
  /** A workflow slug, or every type. */
  readonly type: string;
}

export const NO_FILTER: WorkFilter = { scope: 'active', query: '', status: 'all', type: 'all' };

/** The filter with every slice narrowing dropped, keeping which milestones are shown. */
export const cleared = (filter: WorkFilter): WorkFilter => ({ ...NO_FILTER, scope: filter.scope });

/** Whether the filter narrows the slices at all (the scope picks milestones, not slices). */
export const narrows = ({ query, status, type }: WorkFilter): boolean => query.trim() !== '' || status !== 'all' || type !== 'all';

/** How many shown filters differ from the default: the phone Filter button's mark (the scope counts only where it is shown). */
const activeCount = (filter: WorkFilter, withScope: boolean): number => {
  if (withScope && filter.scope === 'archived') return 1;
  return [filter.query.trim() !== '', filter.status !== 'all', filter.type !== 'all'].filter(Boolean).length;
};

/** Whether a slice shows under the filter: its title or place has the search, its status is in the group, its workflow is the type. */
export function matches({ slice, place, status }: Entry, { query, status: group, type }: WorkFilter): boolean {
  const needle = query.trim().toLowerCase();
  return (group === 'all' || laneOf(status.kind) === group)
    && (type === 'all' || slice.workflowSlug === type)
    && (needle === '' || slice.title.toLowerCase().includes(needle) || place.toLowerCase().includes(needle));
}

/** The plan narrowed to matching slices; the same index when nothing narrows it. */
export function narrowed(index: PlanIndex, filter: WorkFilter): PlanIndex {
  if (!narrows(filter)) return index;
  return { ...index, entries: new Map([...index.entries].filter(([, entry]) => matches(entry, filter))) };
}

/** The workflow slugs the plan uses, each once. */
export const typesOf = (index: PlanIndex): readonly string[] => [...new Set([...index.entries.values()].map(({ slice }) => slice.workflowSlug))];

interface FilterProps {
  readonly filter: WorkFilter;
  readonly onChange: (filter: WorkFilter) => void;
  readonly types: readonly string[];
  /** Only the Roadmap chooses between live and archived milestones. */
  readonly withScope: boolean;
}

const ALL_STATUSES = [{ value: 'all', label: 'All statuses' }, ...LANES.map((lane) => ({ value: lane.id, label: lane.label }))];

interface ToolbarProps extends FilterProps {
  readonly disabled: boolean;
  /** How many milestones each scope holds, once known. */
  readonly counts: { readonly active: number | null; readonly archived: number | null };
  /** The muted count at the right: "5 slices". */
  readonly result: ReactNode;
}

/** Desktop: the scope (Roadmap only), search and two selects in one row; the archived scope has no slices to narrow. */
export function WorkToolbar({ filter, onChange, types, withScope, counts, result, disabled }: ToolbarProps) {
  const archived = withScope && filter.scope === 'archived';
  const scopes = [
    { value: 'active', label: 'Active', ...(counts.active === null ? {} : { count: counts.active }) },
    { value: 'archived', label: 'Archived', ...(counts.archived === null ? {} : { count: counts.archived }) },
  ];
  return (
    <Toolbar result={result === null ? null : <span className="tabular-nums">{result}</span>}>
      {withScope && <SegmentedControl aria-label="Milestones shown" size="sm" items={scopes} value={filter.scope} onValueChange={(scope) => onChange({ ...filter, scope: scope as Scope })} />}
      {!archived && (
        <>
          <Input disabled={disabled} type="search" icon="search" variant="toolbar" size="sm" aria-label="Search slices" placeholder="Search slices" value={filter.query} onChange={(event) => onChange({ ...filter, query: event.target.value })} className="w-60" />
          <Select disabled={disabled} variant="toolbar" size="sm" aria-label="Status" value={filter.status} options={ALL_STATUSES} onValueChange={(status) => onChange({ ...filter, status: status as WorkFilter['status'] })} />
          <Select
            disabled={disabled}
            variant="toolbar"
            size="sm"
            aria-label="Work type"
            value={filter.type}
            options={[{ value: 'all', label: 'All types' }, ...types.map((slug) => ({ value: slug, label: <SliceWorkType slug={slug} /> }))]}
            onValueChange={(type) => onChange({ ...filter, type })}
          />
        </>
      )}
    </Toolbar>
  );
}

/** Phone: the top bar's Filter icon, marked while any filter differs from the default. */
export function FilterButton({ filter, withScope, onClick, disabled = false }: Pick<FilterProps, 'filter' | 'withScope'> & { readonly disabled?: boolean; readonly onClick: () => void }) {
  const count = activeCount(filter, withScope);
  return (
    <span className="relative">
      <IconButton disabled={disabled} icon="sliders-horizontal" label={count === 0 ? 'Filter' : `Filter, ${count} active`} size="touch" onClick={onClick} />
      {count > 0 && <StatusDot tone="primary" className="absolute top-2.5 right-2.5" />}
    </span>
  );
}

interface FilterSheetProps extends FilterProps {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  /** What Show would reveal: the slices the filters leave. */
  readonly shownCount: number;
}

/** Phone: the same filters as a form sheet that applies live; Clear resets them, Show closes the sheet. */
export function FilterSheet({ open, onOpenChange, filter, onChange, types, withScope, shownCount }: FilterSheetProps) {
  const archived = withScope && filter.scope === 'archived';
  const count = activeCount(filter, withScope);
  return (
    <Sheet
      open={open}
      onOpenChange={onOpenChange}
      kind="form"
      side="bottom"
      title="Filter slices"
      footer={
        <>
          <Button size="touch" disabled={count === 0} onClick={() => onChange(withScope ? NO_FILTER : cleared(filter))}>Clear</Button>
          <Button variant="primary" size="touch" block onClick={() => onOpenChange(false)}>{archived ? 'Done' : `Show ${shownCount} ${shownCount === 1 ? 'slice' : 'slices'}`}</Button>
        </>
      }
    >
      <div className="flex flex-col gap-3 px-4 pb-3">
        {withScope && <SegmentedControl aria-label="Milestones shown" size="touch" items={[{ value: 'active', label: 'Active' }, { value: 'archived', label: 'Archived' }]} value={filter.scope} onValueChange={(scope) => onChange({ ...filter, scope: scope as Scope })} />}
        {!archived && <Input type="search" icon="search" size="touch" aria-label="Search slices" placeholder="Search slices" value={filter.query} onChange={(event) => onChange({ ...filter, query: event.target.value })} />}
      </div>
      {!archived && (
        <>
          <div className="px-2"><RailLabel>Status</RailLabel></div>
          <PickRow selected={filter.status === 'all'} onClick={() => onChange({ ...filter, status: 'all' })}>All statuses</PickRow>
          {LANES.map((lane) => (
            <PickRow key={lane.id} leading={<StatusIcon tone={lane.tone} animate={false} />} selected={filter.status === lane.id} onClick={() => onChange({ ...filter, status: lane.id })}>{lane.label}</PickRow>
          ))}
          <div className="px-2"><RailLabel>Work type</RailLabel></div>
          <PickRow selected={filter.type === 'all'} onClick={() => onChange({ ...filter, type: 'all' })}>All types</PickRow>
          {types.map((slug) => <PickRow key={slug} selected={filter.type === slug} onClick={() => onChange({ ...filter, type: slug })}><SliceWorkType slug={slug} /></PickRow>)}
        </>
      )}
    </Sheet>
  );
}
