import { useState, type ReactNode } from 'react';
import { Button, IconButton } from './relay/Button';
import { Input, Select } from './relay/Form';
import { PickRow } from './relay/Mobile';
import { SegmentedControl } from './relay/SegmentedControl';
import { Chip } from './relay/Extras';
import { StatusDot, StatusIcon } from './relay/Status';
import { RailLabel, Sheet } from './relay/Templates';
import { LANES, SliceWorkType, laneOf, type Entry, type Milestone, type LaneId, type PlanIndex } from './WorkBoard';

/**
 * The Work screen's one filter state, shared by the Roadmap and Board: which milestones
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

/** Whether a slice shows under the filter: its title or place has the search, its status is in the group, its workflow is the type. */
function matches({ slice, place, status }: Entry, { query, status: group, type }: WorkFilter): boolean {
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

export function matchingEntries(milestone: Milestone, index: PlanIndex, filter: WorkFilter) {
  return milestone.slices.flatMap((slice) => {
    const entry = index.entries.get(slice.sliceId);
    return entry !== undefined && matches(entry, filter) ? [entry] : [];
  });
}

interface FilterProps {
  readonly filter: WorkFilter;
  readonly onChange: (filter: WorkFilter) => void;
}

export function WorkScope({ filter, onChange, active, archived, phone, block }: FilterProps & {
  readonly active: number | undefined;
  readonly archived: number | undefined;
  readonly phone: boolean;
  readonly block: boolean;
}) {
  const disabled = active === undefined;
  const items = [
    { value: 'active', label: 'Active', disabled, ...(active === undefined ? {} : { count: active }) },
    { value: 'archived', label: 'Archived', disabled, ...(archived === undefined ? {} : { count: archived }) },
  ];
  return <SegmentedControl aria-label="Milestones shown" block={block} size={phone ? 'touch' : 'sm'} items={items} value={filter.scope} onValueChange={(scope) => onChange({ ...filter, scope: scope as Scope })} />;
}

const ALL_STATUSES = [{ value: 'all', label: 'All' }, ...LANES.map((lane) => ({ value: lane.id, label: lane.label }))];

interface ListProps extends FilterProps {
  readonly types: readonly string[];
  readonly shownCount: number;
  readonly disabled?: boolean;
  readonly phone: boolean;
  readonly children?: ReactNode;
}

export function SliceFilters(props: ListProps) {
  const { filter, onChange, types, shownCount, disabled = false, phone, children } = props;
  const [searching, setSearching] = useState(false);
  const result = <span className="md:ml-auto max-md:mr-auto text-xs text-muted-foreground tabular-nums">{shownCount} {shownCount === 1 ? 'slice' : 'slices'}</span>;
  const search = <Input disabled={disabled} type="search" icon="search" variant="quiet" size={phone ? 'touch' : 'sm'} autoFocus={phone} aria-label="Search slices" placeholder="Search slices" value={filter.query} onChange={(event) => onChange({ ...filter, query: event.target.value })} className={phone ? 'flex-1' : 'w-44'} />;
  const expanded = searching || filter.query !== '';
  if (phone) return (
    <>
      {expanded ? search : result}
      <IconButton disabled={disabled} size="touch" icon={expanded ? 'x' : 'search'} label={expanded ? 'Close search' : 'Search slices'} onClick={() => {
        setSearching(!expanded);
        onChange({ ...filter, query: '' });
      }} />
      <PhoneFilters {...props} />
    </>
  );
  return (
    <>
      {search}
      <Select disabled={disabled} variant="ghost" size="sm" aria-label="Status" label="Status" value={filter.status} options={ALL_STATUSES} onValueChange={(status) => onChange({ ...filter, status: status as WorkFilter['status'] })} />
      <Select disabled={disabled} variant="ghost" size="sm" aria-label="Work type" label="Type" value={filter.type}
        options={[{ value: 'all', label: 'All' }, ...types.map((slug) => ({ value: slug, label: <SliceWorkType slug={slug} /> }))]}
        onValueChange={(type) => onChange({ ...filter, type })} />
      {children}
      {result}
    </>
  );
}

function PhoneFilters({ filter, onChange, types, shownCount, disabled }: ListProps) {
  const [open, setOpen] = useState(false);
  const status = LANES.find((lane) => lane.id === filter.status);
  const count = Number(status !== undefined) + Number(filter.type !== 'all');
  return (
    <>
      <span className="relative">
        <IconButton disabled={disabled} icon="sliders-horizontal" label={count === 0 ? 'Filter' : `Filter, ${count} on`} size="touch" onClick={() => setOpen(true)} />
        {count > 0 && <StatusDot tone="primary" className="pointer-events-none absolute top-2.5 right-2.5" />}
      </span>
      {count > 0 && <div className="flex w-full flex-wrap gap-2 pb-2">
        {status && <Chip onRemove={() => onChange({ ...filter, status: 'all' })}>{status.label}</Chip>}
        {filter.type !== 'all' && <Chip onRemove={() => onChange({ ...filter, type: 'all' })}><SliceWorkType slug={filter.type} /></Chip>}
      </div>}
      <Sheet open={open} onOpenChange={setOpen} kind="form" side="bottom" title="Filter slices"
        footer={<>
          <Button size="touch" disabled={count === 0} onClick={() => onChange({ ...filter, type: 'all', status: 'all' })}>Clear</Button>
          <Button variant="primary" size="touch" block onClick={() => setOpen(false)}>Show {shownCount} {shownCount === 1 ? 'slice' : 'slices'}</Button>
        </>}
      >
        <div className="px-2"><RailLabel>Status</RailLabel></div>
        <PickRow selected={filter.status === 'all'} onClick={() => onChange({ ...filter, status: 'all' })}>All statuses</PickRow>
        {LANES.map((lane) => (
          <PickRow key={lane.id} leading={<StatusIcon tone={lane.tone} animate={false} />} selected={filter.status === lane.id} onClick={() => onChange({ ...filter, status: lane.id })}>{lane.label}</PickRow>
        ))}
        <div className="px-2"><RailLabel>Work type</RailLabel></div>
        <PickRow selected={filter.type === 'all'} onClick={() => onChange({ ...filter, type: 'all' })}>All types</PickRow>
        {types.map((slug) => <PickRow key={slug} selected={filter.type === slug} onClick={() => onChange({ ...filter, type: slug })}><SliceWorkType slug={slug} /></PickRow>)}
      </Sheet>
    </>
  );
}
