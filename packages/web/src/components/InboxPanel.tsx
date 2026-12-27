import { INBOX_GROUP_LABELS, type InboxGroup } from '@relay-v3/contract';
import { useState, type ReactNode } from 'react';
import { moveKey, useReportedRows, type InboxActions, type InboxMove } from './inbox-actions';
import { byGroup } from './inbox-model';
import { InboxRow, type InboxRowData, type InboxRowState } from './InboxRow';
import { Button } from './relay/Button';
import { Skeleton } from './relay/Extras';
import type { IconName } from './relay/Icon';
import { EmptyState, FlatGroup, FlatList } from './relay/Panel';
import { SegmentedControl } from './relay/SegmentedControl';

export type InboxView = InboxRowState['view'];

type SnoozedRow = InboxRowData & { readonly until: number };

interface InboxLists {
  /** Waiting, as last reported. */
  readonly rows: readonly InboxRowData[];
  readonly snoozed: readonly SnoozedRow[];
}

interface InboxPanelProps extends InboxLists {
  readonly actions: InboxActions;
  /** Nothing has been read yet. */
  readonly loading?: boolean;
  /** Why the lists are no longer kept up to date; what was read stays listed. */
  readonly error?: string | null;
  readonly onRetry?: () => void;
  /** What leads on to older items under one view. */
  readonly older?: (view: InboxView) => ReactNode;
  /** Home's message-inbox rows. */
  readonly message?: boolean;
  /** What shares the tabs' row, after them. */
  readonly beside?: ReactNode;
  /** How many waiting items are counted but not carried in `rows`. */
  readonly uncarried?: number;
  /** Where a card about a message shown beside the list goes; none for any other card. */
  readonly jumpOf?: JumpOf;
}

type JumpOf = (row: InboxRowData) => (() => void) | undefined;

const keyOf = (row: InboxRowData): string => moveKey(row, row.item);

/** The reported lists with what the owner has just done applied, so an item and its counts move at once. */
function settled({ rows, snoozed }: InboxLists, moves: ReadonlyMap<string, InboxMove>): InboxLists {
  const listed = new Set(snoozed.map(keyOf));
  const todo: InboxRowData[] = [];
  const nowSnoozed: SnoozedRow[] = [];
  for (const row of rows) {
    const move = moves.get(keyOf(row));
    if (move === undefined) todo.push(row);
    else if (move.to === 'snoozed' && !listed.has(keyOf(row))) nowSnoozed.push({ ...row, until: move.until });
  }
  return { rows: todo, snoozed: [...snoozed, ...nowSnoozed] };
}

/** Each type group's mark on its bar. */
const MARK: Readonly<Record<InboxGroup, IconName>> = {
  decisions: 'message-circle-question',
  releases: 'rocket',
  blocked: 'triangle-alert',
  system: 'key-round',
  reminders: 'pin',
};

const EMPTY: Readonly<Record<InboxView, { readonly title: string; readonly description: string }>> = {
  todo: { title: 'All caught up', description: 'Questions, approvals and releases waiting on you will show up here.' },
  snoozed: { title: 'Nothing snoozed', description: 'Items you snooze wait here until they come back.' },
};

/** The one Inbox list: what needs the owner, by type, and what is snoozed. Lead and Home feed it alike. */
export function InboxPanel({ actions, loading = false, error = null, onRetry, older, message = false, beside, uncarried = 0, jumpOf, ...lists }: InboxPanelProps) {
  const [view, setView] = useState<InboxView>('todo');
  // held here so that a group stays as it was left while another tab is up
  const [shut, setShut] = useState<ReadonlySet<InboxGroup>>(new Set());
  const toggle = (group: InboxGroup) => setShut((now) => {
    const next = new Set(now);
    if (!next.delete(group)) next.add(group);
    return next;
  });
  useReportedRows(actions, loading ? null : lists.rows);
  const now = settled(lists, actions.moves);
  const count = { todo: now.rows.length + uncarried, snoozed: now.snoozed.length };
  return (
    <div className="flex min-h-full min-w-0 flex-1 flex-col gap-3">
      <div className="flex min-w-0 flex-wrap items-center justify-between gap-x-3 gap-y-1 border-b border-hairline">
        <Tabs view={view} onView={setView} count={count} />
        {beside}
      </div>
      {actions.error !== null && <p role="alert" className="caption text-destructive wrap-anywhere">{actions.error}</p>}
      {error !== null && <Failed error={error} loading={loading} onRetry={onRetry} />}
      {loading ? error === null && <Loading /> : (
        <>
          {count[view] === 0 ? <EmptyState size="panel" icon="inbox" {...EMPTY[view]} /> : <Rows view={view} lists={now} actions={actions} message={message} shut={shut} onToggle={toggle} jumpOf={jumpOf} />}
          {older?.(view)}
        </>
      )}
    </div>
  );
}

interface TabsProps {
  readonly view: InboxView;
  readonly onView: (view: InboxView) => void;
  readonly count: Readonly<Record<InboxView, number>>;
}

function Tabs({ view, onView, count }: TabsProps) {
  return (
    <SegmentedControl
      variant="line"
      aria-label="Show"
      items={(['todo', 'snoozed'] as const).map((value) => ({
        value, label: { todo: 'Needs you', snoozed: 'Snoozed' }[value], ...(count[value] ? { count: count[value] } : {}),
      }))}
      value={view}
      onValueChange={(next) => onView(next as InboxView)}
    />
  );
}

function Failed({ error, loading, onRetry }: { readonly error: string; readonly loading: boolean; readonly onRetry: (() => void) | undefined }) {
  return (
    <div role="alert" className="flex min-w-0 flex-wrap items-center gap-3">
      <p className="caption min-w-0 flex-1 text-destructive wrap-anywhere">{loading ? 'Couldn’t load the Inbox.' : 'Couldn’t update the Inbox, so this may be out of date.'} {error}</p>
      {onRetry && <Button size="sm" variant="outline" icon="rotate-cw" onClick={onRetry}>Retry</Button>}
    </div>
  );
}

function Loading() {
  return (
    <div role="status" aria-busy="true" aria-label="Loading inbox" className="flex flex-col gap-3">
      {['w-1/2', 'w-1/3', 'w-3/5'].map((width) => <Skeleton key={width} className={`h-12 ${width}`} />)}
    </div>
  );
}

const rowKey = (row: InboxRowData): string => `${row.projectId ?? ''}/${row.item.kind}:${row.item.entityId}`;

interface RowsProps {
  readonly view: InboxView;
  readonly lists: InboxLists;
  readonly actions: InboxActions;
  readonly message: boolean;
  /** Which type groups are closed. */
  readonly shut: ReadonlySet<InboxGroup>;
  readonly onToggle: (group: InboxGroup) => void;
  readonly jumpOf: JumpOf | undefined;
}

function Rows({ view, lists, actions, message, shut, onToggle, jumpOf }: RowsProps) {
  if (view === 'snoozed') {
    return <FlatList aria-label="Snoozed" className="md:mx-0">{lists.snoozed.map((row) => <InboxRow key={rowKey(row)} row={row} actions={actions} message={message} state={{ view, until: row.until }} onJump={jumpOf?.(row)} />)}</FlatList>;
  }
  return (
    <div className="flex min-w-0 flex-col">
      {byGroup(lists.rows, (row) => row.item).map(({ group, rows }) => {
        const label = INBOX_GROUP_LABELS[group];
        const expanded = !shut.has(group);
        return (
          <FlatGroup key={group} variant="bar" label={label} count={rows.length} icon={MARK[group]} expanded={expanded} onToggle={() => onToggle(group)}>
            {expanded && (
              <FlatList aria-label={label} className="gap-1.5 md:mx-0">
                {rows.map((row) => <InboxRow key={rowKey(row)} row={row} actions={actions} message={message} onJump={jumpOf?.(row)} />)}
              </FlatList>
            )}
          </FlatGroup>
        );
      })}
    </div>
  );
}
