import type { SliceStatus } from '@relay-v3/contract';
import { SearchIcon, SlidersHorizontal, XIcon } from 'lucide-react';
import { useState } from 'react';
import { Badge } from '../ui/badge';
import { Button } from '../ui/button';
import { ButtonGroup } from '../ui/button-group';
import { Input } from '../ui/input';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '../ui/select';
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle, SheetTrigger } from '../ui/sheet';
import { workTypeOf } from '../ui/work-type-badge';
import type { Entry, PlanIndex } from './WorkBoard';

/**
 * The Work screen's one filter state, shared by the desktop filter bar and the phone's Filter sheet: which milestones
 * (live or archived), a search, a status group and a work type. Statuses group as the Board's lanes do, from
 * `sliceStatusOf` kinds only.
 */

type Scope = 'active' | 'archived';
type StatusGroup = 'needs' | 'running' | 'held' | 'queued' | 'planned' | 'done';

export interface WorkFilter {
  readonly scope: Scope;
  readonly query: string;
  readonly status: StatusGroup | 'all';
  /** A workflow slug, or every type. */
  readonly type: string;
}

export const NO_FILTER: WorkFilter = { scope: 'active', query: '', status: 'all', type: 'all' };

/** The filter with every slice narrowing dropped, keeping which milestones are shown. */
export const cleared = (filter: WorkFilter): WorkFilter => ({ ...NO_FILTER, scope: filter.scope });

export const SCOPES = [{ value: 'active', label: 'Active' }, { value: 'archived', label: 'Archived' }] as const;

const STATUS_GROUPS: readonly { readonly value: StatusGroup; readonly label: string; readonly kinds: readonly SliceStatus['kind'][] }[] = [
  { value: 'needs', label: 'Needs you', kinds: ['waiting_owner'] },
  { value: 'running', label: 'In progress', kinds: ['building', 'retrying'] },
  { value: 'held', label: 'Held', kinds: ['held', 'stopped'] },
  { value: 'queued', label: 'Queued', kinds: ['queued'] },
  { value: 'planned', label: 'Planned', kinds: ['planned'] },
  { value: 'done', label: 'Done', kinds: ['merged', 'released'] },
];
const GROUP_OF = new Map(STATUS_GROUPS.flatMap((group) => group.kinds.map((kind) => [kind, group.value])));
const statusLabel = (value: StatusGroup) => STATUS_GROUPS.find((group) => group.value === value)?.label ?? value;

/** Whether the filter narrows the slices at all (the scope picks milestones, not slices). */
export const narrows = ({ query, status, type }: WorkFilter): boolean => query.trim() !== '' || status !== 'all' || type !== 'all';

/** How many shown filters differ from the default: the phone's Filter button count (the scope counts only where it is shown). */
const activeCount = (filter: WorkFilter, withScope: boolean): number => {
  if (withScope && filter.scope === 'archived') return 1;
  return [filter.query.trim() !== '', filter.status !== 'all', filter.type !== 'all'].filter(Boolean).length;
};

/** Whether a slice shows under the filter: its title or place has the search, its status is in the group, its workflow is the type. */
export function matches({ slice, place, status }: Entry, { query, status: group, type }: WorkFilter): boolean {
  const needle = query.trim().toLowerCase();
  return (group === 'all' || GROUP_OF.get(status.kind) === group)
    && (type === 'all' || slice.workflowSlug === type)
    && (needle === '' || slice.title.toLowerCase().includes(needle) || place.toLowerCase().includes(needle));
}

/** The plan narrowed to matching slices; the same index when nothing narrows it. */
export function narrowed(index: PlanIndex, filter: WorkFilter): PlanIndex {
  if (!narrows(filter)) return index;
  return { ...index, entries: new Map([...index.entries].filter(([, entry]) => matches(entry, filter))) };
}

/** The work types the plan uses, each once, by its word. */
export const typesOf = (index: PlanIndex): readonly { readonly value: string; readonly label: string }[] =>
  [...new Set([...index.entries.values()].map(({ slice }) => slice.workflowSlug))].map((slug) => ({ value: slug, label: workTypeOf({ slug }).word }));

interface FilterProps {
  readonly filter: WorkFilter;
  readonly onChange: (filter: WorkFilter) => void;
  readonly types: readonly { readonly value: string; readonly label: string }[];
  /** Only the Roadmap chooses between live and archived milestones. */
  readonly withScope: boolean;
}

function SearchInput({ filter, onChange }: Pick<FilterProps, 'filter' | 'onChange'>) {
  return (
    <span className="relative flex min-w-0 items-center">
      <SearchIcon aria-hidden className="pointer-events-none absolute left-2.5 size-4 text-muted-foreground" />
      <Input type="search" aria-label="Search slices" placeholder="Search slices" value={filter.query} onChange={(event) => onChange({ ...filter, query: event.target.value })} className="h-8 pl-8" />
    </span>
  );
}

function StatusSelect({ filter, onChange, className }: Pick<FilterProps, 'filter' | 'onChange'> & { readonly className?: string }) {
  return (
    <Select value={filter.status} onValueChange={(value) => onChange({ ...filter, status: value as WorkFilter['status'] })}>
      <SelectTrigger size="sm" aria-label="Status" className={className}><SelectValue /></SelectTrigger>
      <SelectContent>
        <SelectItem value="all">All statuses</SelectItem>
        {STATUS_GROUPS.map((group) => <SelectItem key={group.value} value={group.value}>{group.label}</SelectItem>)}
      </SelectContent>
    </Select>
  );
}

function TypeSelect({ filter, onChange, types, className }: Pick<FilterProps, 'filter' | 'onChange' | 'types'> & { readonly className?: string }) {
  return (
    <Select value={filter.type} onValueChange={(value) => onChange({ ...filter, type: value })}>
      <SelectTrigger size="sm" aria-label="Work type" className={className}><SelectValue /></SelectTrigger>
      <SelectContent>
        <SelectItem value="all">All types</SelectItem>
        {types.map((type) => <SelectItem key={type.value} value={type.value}>{type.label}</SelectItem>)}
      </SelectContent>
    </Select>
  );
}

/** Desktop: the scope (Roadmap only, with its milestone count), search and two selects, then each active filter as a removable chip. */
export function FilterBar({ filter, onChange, types, withScope, scopeCount }: FilterProps & { readonly scopeCount: number | null }) {
  const showingArchived = withScope && filter.scope === 'archived';
  const chips: readonly { readonly key: string; readonly text: string; readonly clear: Partial<WorkFilter> }[] = showingArchived ? [] : [
    ...(filter.query.trim() === '' ? [] : [{ key: 'query', text: `“${filter.query.trim()}”`, clear: { query: '' } }]),
    ...(filter.status === 'all' ? [] : [{ key: 'status', text: statusLabel(filter.status), clear: { status: 'all' as const } }]),
    ...(filter.type === 'all' ? [] : [{ key: 'type', text: workTypeOf({ slug: filter.type }).word, clear: { type: 'all' } }]),
  ];
  return (
    <div className="flex min-w-0 flex-col gap-2">
      <div className="flex min-w-0 flex-wrap items-center gap-2">
        {withScope && (
          <span className="flex items-center gap-1.5">
            <ButtonGroup label="Milestones shown" options={SCOPES} value={filter.scope} onChange={(scope) => onChange({ ...filter, scope })} className="[&>button]:cursor-pointer" />
            {scopeCount !== null && <span aria-label={`${scopeCount} ${scopeCount === 1 ? 'milestone' : 'milestones'}`} className="rounded-md bg-muted px-1.5 font-mono text-[11px] text-muted-foreground">{scopeCount}</span>}
          </span>
        )}
        {!showingArchived && (
          <>
            <span className="w-56"><SearchInput filter={filter} onChange={onChange} /></span>
            <StatusSelect filter={filter} onChange={onChange} className="cursor-pointer" />
            <TypeSelect filter={filter} onChange={onChange} types={types} className="cursor-pointer" />
          </>
        )}
      </div>
      {chips.length > 0 && (
        <ul aria-label="Active filters" className="flex flex-wrap items-center gap-1.5">
          {chips.map((chip) => (
            <li key={chip.key}>
              <Badge variant="secondary" shape="pill" className="gap-1 pr-1">
                {chip.text}
                <Button size="icon" variant="ghost" aria-label={`Remove ${chip.text}`} onClick={() => onChange({ ...filter, ...chip.clear })} className="size-4 cursor-pointer rounded-full hover:bg-muted-foreground/20">
                  <XIcon className="size-3" />
                </Button>
              </Badge>
            </li>
          ))}
          <li><Button size="sm" variant="ghost" className="h-6 cursor-pointer px-2 text-xs text-muted-foreground" onClick={() => onChange(cleared(filter))}>Clear all</Button></li>
        </ul>
      )}
    </div>
  );
}

/** Phone: one Filter button with the count of non-default filters, opening the same filters in a bottom sheet that apply live. */
export function FilterSheet({ filter, onChange, types, withScope, shownCount }: FilterProps & { readonly shownCount: number }) {
  const [open, setOpen] = useState(false);
  const showingArchived = withScope && filter.scope === 'archived';
  const count = activeCount(filter, withScope);
  return (
    <Sheet open={open} onOpenChange={setOpen}>
      <SheetTrigger asChild>
        <Button size="icon" variant="outline" aria-label={count === 0 ? 'Filter' : `Filter, ${count} active`} className="relative cursor-pointer">
          <SlidersHorizontal />
          {count > 0 && <Badge shape="pill" size="xs" className="absolute -top-1.5 -right-1.5 min-w-4 px-1">{count}</Badge>}
        </Button>
      </SheetTrigger>
      <SheetContent side="bottom" className="gap-3">
        <SheetHeader className="pb-0">
          <SheetTitle>Filter</SheetTitle>
          <SheetDescription className="sr-only">Narrow the slices shown.</SheetDescription>
        </SheetHeader>
        <div className="flex flex-col gap-3 px-4">
          {withScope && <ButtonGroup label="Milestones shown" options={SCOPES} value={filter.scope} onChange={(scope) => onChange({ ...filter, scope })} fill />}
          {!showingArchived && (
            <>
              <SearchInput filter={filter} onChange={onChange} />
              <StatusSelect filter={filter} onChange={onChange} className="w-full" />
              <TypeSelect filter={filter} onChange={onChange} types={types} className="w-full" />
            </>
          )}
        </div>
        <footer className="flex gap-2 px-4">
          <Button variant="outline" className="flex-1" disabled={count === 0} onClick={() => onChange(withScope ? NO_FILTER : cleared(filter))}>Reset</Button>
          <Button className="flex-1" onClick={() => setOpen(false)}>{showingArchived ? 'Done' : `Show ${shownCount} ${shownCount === 1 ? 'slice' : 'slices'}`}</Button>
        </footer>
      </SheetContent>
    </Sheet>
  );
}
