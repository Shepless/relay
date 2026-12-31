import { useState, type ReactNode } from 'react';
import { moveKey, useReportedRows, type InboxActions, type InboxMove } from './inbox-actions';
import { InboxList, InboxRow, type InboxRowData, type InboxRowState } from './InboxRow';
import { Button } from './relay/Button';
import { Skeleton } from './relay/Extras';
import { EmptyState, FlatList } from './relay/Panel';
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

const EMPTY: Readonly<Record<InboxView, { readonly title: string; readonly description: string }>> = {
  todo: { title: 'All caught up', description: 'Questions, approvals and releases waiting on you will show up here.' },
  snoozed: { title: 'Nothing snoozed', description: 'Items you snooze wait here until they come back.' },
};

/** The one Inbox list: what needs the owner, by type, and what is snoozed. Lead and Home feed it alike. */
export function InboxPanel({ actions, loading = false, error = null, onRetry, older, message = false, beside, uncarried = 0, jumpOf, ...lists }: InboxPanelProps) {
  const [view, setView] = useState<InboxView>('todo');
  useReportedRows(actions, loading ? null : lists.rows);
  const now = settled(lists, actions.moves);
  const count = { todo: now.rows.length + uncarried, snoozed: now.snoozed.length };
  function content() {
    if (loading) return error === null && <Loading />;
    if (view === 'todo' && now.rows.length > 0) {
      return <InboxList rows={now.rows} actions={actions} message={message} showScope={!beside} jumpOf={jumpOf} older={older?.(view)} />;
    }
    return (
      <>
        {count[view] === 0 && <EmptyState size="panel" icon="inbox" {...EMPTY[view]} />}
        {view === 'snoozed' && now.snoozed.length > 0 && (
          <FlatList aria-label="Snoozed" className="md:mx-0">
            {now.snoozed.map(row => <InboxRow key={keyOf(row)} row={row} actions={actions} message={message} state={{ view, until: row.until }} onJump={jumpOf?.(row)} />)}
          </FlatList>
        )}
        {older?.(view)}
      </>
    );
  }
  return (
    <div className="flex min-h-full min-w-0 flex-1 flex-col gap-3">
      <div className="flex min-w-0 flex-wrap items-center justify-between gap-x-3 gap-y-1 border-b border-hairline">
        <Tabs view={view} onView={setView} count={count} />
        {beside}
      </div>
      {actions.error !== null && <p role="alert" className="caption text-destructive wrap-anywhere">{actions.error}</p>}
      {error !== null && <Failed error={error} loading={loading} onRetry={onRetry} />}
      {content()}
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
