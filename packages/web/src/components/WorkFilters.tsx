import { useState } from 'react';
import { Button, IconButton } from './relay/Button';
import { Input, Select } from './relay/Form';
import { PickRow } from './relay/Mobile';
import { SegmentedControl } from './relay/SegmentedControl';
import { Chip } from './relay/Extras';
import { StatusDot, StatusIcon } from './relay/Status';
import { PageHeader } from './relay/Shell';
import { RailLabel, Sheet } from './relay/Templates';
import { LANES, SliceWorkType, laneOf, type Entry, type Milestone, type LaneId, type PlanIndex } from './work-index';

/**
 * The Work screen's one filter state, used by the Roadmap: which milestones
 * (live or archived), a search, a status group and a work type. Statuses group as the status lanes do, from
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
const narrows = ({ query, status, type }: WorkFilter): boolean => query.trim() !== '' || status !== 'all' || type !== 'all';

/** Whether a slice shows under the filter: its title or place has the search, its status is in the group, its workflow is the type. */
function matches({ slice, place, status }: Entry, { query, status: group, type }: WorkFilter): boolean {
  const needle = query.trim().toLowerCase();
  return (group === 'all' || laneOf(status.kind) === group)
    && (type === 'all' || slice.workflowSlug === type)
    && (needle === '' || slice.title.toLowerCase().includes(needle) || place.toLowerCase().includes(needle));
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

/** Fills the desktop rail header; a phone switches scope in the Filter sheet instead (`PhoneWorkHeader`). */
export function WorkScope({ filter, onChange, active, archived }: FilterProps & {
  readonly active: number | undefined;
  readonly archived: number | undefined;
}) {
  const disabled = active === undefined;
  const items = [
    { value: 'active', label: 'Active', disabled, ...(active === undefined ? {} : { count: active }) },
    { value: 'archived', label: 'Archived', disabled, ...(archived === undefined ? {} : { count: archived }) },
  ];
  return <SegmentedControl aria-label="Milestones shown" block size="sm" items={items} value={filter.scope} onValueChange={(scope) => onChange({ ...filter, scope: scope as Scope })} />;
}

/**
 * The phone list's one 44px header: the title, a search icon that swaps the title for the milestone search, and a
 * filter icon whose sheet holds Active / Archived. The icon carries a dot while Archived is on.
 */
export function PhoneWorkHeader({ filter, onChange, active, archived, query, onQuery }: FilterProps & {
  readonly active: number | undefined;
  readonly archived: number | undefined;
  readonly query: string;
  readonly onQuery: (query: string) => void;
}) {
  const [searching, setSearching] = useState(false);
  const [open, setOpen] = useState(false);
  const expanded = searching || query !== '';
  const disabled = active === undefined;
  const on = filter.scope === 'archived';
  const count = (value: number | undefined) => value === undefined ? null : <span className="text-xs text-muted-foreground tabular-nums">{value}</span>;
  const pick = (scope: Scope, label: string, value: number | undefined) => (
    <PickRow selected={filter.scope === scope} trailing={count(value)} onClick={() => !disabled && onChange({ ...filter, scope })}>{label}</PickRow>
  );
  return (
    <>
      <PageHeader
        title={expanded
          ? <Input type="search" icon="search" variant="quiet" size="sm" autoFocus aria-label="Search milestones" placeholder="Search milestones" value={query} onChange={(event) => onQuery(event.target.value)} className="flex-1" />
          : 'Work'}
        actions={<>
          <IconButton icon={expanded ? 'x' : 'search'} label={expanded ? 'Close search' : 'Search milestones'} onClick={() => {
            setSearching(!expanded);
            onQuery('');
          }} />
          <span className="relative">
            <IconButton icon="sliders-horizontal" label={on ? 'Filter, 1 on' : 'Filter'} onClick={() => setOpen(true)} />
            {on && <StatusDot tone="primary" className="pointer-events-none absolute top-2.5 right-2.5" />}
          </span>
        </>}
      />
      <Sheet open={open} onOpenChange={setOpen} kind="form" side="bottom" title="Filter milestones"
        footer={<Button variant="primary" size="md" block onClick={() => setOpen(false)}>Done</Button>}
      >
        <div className="px-2"><RailLabel>Show</RailLabel></div>
        {pick('active', 'Active', active)}
        {pick('archived', 'Archived', archived)}
      </Sheet>
    </>
  );
}

interface FilterSource {
  readonly index: PlanIndex;
  readonly milestone?: Milestone;
}

/** Slice counts per status group under every filter but the status itself, so each count is what picking that status would show. */
function statusCounts({ filter, index, milestone }: ListProps) {
  const counts = new Map<LaneId, number>();
  const withoutStatus = { ...filter, status: 'all' } as const;
  const candidates = milestone ? matchingEntries(milestone, index, withoutStatus) : index.entries.values();
  let total = 0;
  for (const entry of candidates) {
    if (!milestone && !matches(entry, withoutStatus)) continue;
    const lane = laneOf(entry.status.kind);
    counts.set(lane, (counts.get(lane) ?? 0) + 1);
    total++;
  }
  return { counts, total };
}

function StatusShortcuts(props: ListProps) {
  const { filter, onChange } = props;
  const { counts, total } = statusCounts(props);
  const items = [
    { value: 'all', label: 'All', count: total },
    ...LANES.filter(({ id }) => counts.has(id)).map(({ id, label, tone }) => ({
      value: id, label: <><StatusIcon tone={tone} animate={false} />{label}</>, count: counts.get(id) ?? 0,
    })),
  ];
  return (
    <div className="flex min-w-0 flex-auto basis-40 max-[901px]:basis-full">
      <SegmentedControl pressedButtons size="sm" aria-label="Status" items={items} value={filter.status}
        onValueChange={(status) => onChange({ ...filter, status: status as WorkFilter['status'] })} />
    </div>
  );
}

function FilterChips({ filter, onChange, phone }: ListProps) {
  const status = LANES.find((lane) => lane.id === filter.status);
  const query = phone ? '' : filter.query.trim();
  return (
    <>
      {status && <Chip removeLabel={`Remove status filter ${status.label}`} onRemove={() => onChange({ ...filter, status: 'all' })}>{status.label}</Chip>}
      {query && <Chip removeLabel={`Remove search filter ${query}`} onRemove={() => onChange({ ...filter, query: '' })}>“{query}”</Chip>}
      {filter.type !== 'all' && <Chip removeLabel={`Remove type filter ${filter.type}`} onRemove={() => onChange({ ...filter, type: 'all' })}><SliceWorkType slug={filter.type} /></Chip>}
    </>
  );
}

interface ListProps extends FilterProps, FilterSource {
  readonly types: readonly string[];
  readonly shownCount: number;
  readonly phone: boolean;
}

export function SliceFilters(props: ListProps) {
  const { filter, onChange, types, shownCount, phone } = props;
  const [searching, setSearching] = useState(false);
  const result = <span className="md:ml-auto max-md:mr-auto text-xs text-muted-foreground tabular-nums">{shownCount} {shownCount === 1 ? 'slice' : 'slices'}</span>;
  const search = <Input type="search" icon="search" variant="quiet" size="sm" autoFocus={phone} aria-label="Search slices" placeholder="Search slices" value={filter.query} onChange={(event) => onChange({ ...filter, query: event.target.value })} className={phone ? 'flex-1' : 'w-44'} />;
  const expanded = searching || filter.query !== '';
  if (phone) return (
    <>
      {expanded ? search : result}
      <IconButton size="md" icon={expanded ? 'x' : 'search'} label={expanded ? 'Close search' : 'Search slices'} onClick={() => {
        setSearching(!expanded);
        onChange({ ...filter, query: '' });
      }} />
      <PhoneFilters {...props} />
    </>
  );
  return (
    <>
      <StatusShortcuts {...props} />
      {search}
      <Select variant="ghost" size="sm" aria-label="Work type" label="Type" value={filter.type}
        options={[{ value: 'all', label: 'All' }, ...types.map((slug) => ({ value: slug, label: <SliceWorkType slug={slug} /> }))]}
        onValueChange={(type) => onChange({ ...filter, type })} />
      <ActiveFilters {...props} />
    </>
  );
}

/** "Showing N of M slices" with a chip per active filter, only while the filter narrows the list. */
function ActiveFilters(props: ListProps) {
  const { filter, onChange, shownCount, milestone, index } = props;
  if (!narrows(filter)) return null;
  return (
    <div role="status" className="flex w-full min-w-0 flex-wrap items-center gap-2 text-xs tabular-nums">
      <span>Showing {shownCount} of {milestone?.slices.length ?? index.entries.size} slices</span>
      <FilterChips {...props} />
      <Button variant="ghost" size="sm" onClick={() => onChange(cleared(filter))}>Clear all</Button>
    </div>
  );
}

function PhoneFilters(props: ListProps) {
  const { filter, onChange, types, shownCount } = props;
  const [open, setOpen] = useState(false);
  const status = LANES.find((lane) => lane.id === filter.status);
  const count = Number(status !== undefined) + Number(filter.type !== 'all');
  const { counts, total } = statusCounts(props);
  const number = (value: number) => <span className="text-xs text-muted-foreground tabular-nums">{value}</span>;
  return (
    <>
      <span className="relative">
        <IconButton icon="sliders-horizontal" label={count === 0 ? 'Filter' : `Filter, ${count} on`} size="md" onClick={() => setOpen(true)} />
        {count > 0 && <StatusDot tone="primary" className="pointer-events-none absolute top-2.5 right-2.5" />}
      </span>
      {count > 0 && <div className="flex w-full flex-wrap gap-2 pb-2">
        <FilterChips {...props} />
      </div>}
      <Sheet open={open} onOpenChange={setOpen} kind="form" side="bottom" title="Filter slices"
        footer={<>
          <Button size="md" disabled={count === 0} onClick={() => onChange({ ...filter, type: 'all', status: 'all' })}>Clear</Button>
          <Button variant="primary" size="md" block onClick={() => setOpen(false)}>Show {shownCount} {shownCount === 1 ? 'slice' : 'slices'}</Button>
        </>}
      >
        <div className="px-2"><RailLabel>Status</RailLabel></div>
        <PickRow selected={filter.status === 'all'} trailing={number(total)} onClick={() => onChange({ ...filter, status: 'all' })}>All statuses</PickRow>
        {LANES.filter(({ id }) => counts.has(id)).map((lane) => (
          <PickRow key={lane.id} leading={<StatusIcon tone={lane.tone} animate={false} />} selected={filter.status === lane.id} trailing={number(counts.get(lane.id) ?? 0)} onClick={() => onChange({ ...filter, status: lane.id })}>{lane.label}</PickRow>
        ))}
        <div className="px-2"><RailLabel>Work type</RailLabel></div>
        <PickRow selected={filter.type === 'all'} onClick={() => onChange({ ...filter, type: 'all' })}>All types</PickRow>
        {types.map((slug) => <PickRow key={slug} selected={filter.type === slug} onClick={() => onChange({ ...filter, type: slug })}><SliceWorkType slug={slug} /></PickRow>)}
      </Sheet>
    </>
  );
}
