import { canDismiss, INBOX_PRIORITIES, type InboxPriority } from '@relay-v3/contract';
import { useState, type ReactNode } from 'react';
import { moveKey, useReportedRows, type InboxActions, type InboxMove } from './inbox-actions';
import { byPriority } from './inbox-model';
import { InboxRow, type InboxRowData, type InboxRowState } from './InboxRow';
import { RailGroup } from './lead-rail-parts';
import { Button } from './relay/Button';
import { Skeleton } from './relay/Extras';
import { EmptyState, FlatList } from './relay/Panel';
import { SegmentedControl } from './relay/SegmentedControl';

export type InboxView = InboxRowState['view'];

type SnoozedRow = InboxRowData & { readonly until: number };
type DoneRow = InboxRowData & { readonly at: number; readonly how: 'done' | 'answered'; readonly answer?: string | undefined };

/** Exact totals of what waits at each priority, for those that are known. */
type InboxTotals = Readonly<Partial<Record<InboxPriority, number>>>;
/** A priority that can be cleared at once; High waits on the owner. */
type ClearablePriority = Exclude<InboxPriority, 'high'>;

interface InboxLists {
  /** Waiting, as last reported. */
  readonly rows: readonly InboxRowData[];
  readonly snoozed: readonly SnoozedRow[];
  readonly done: readonly DoneRow[];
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
  /** What shares the tabs' row, ahead of them. */
  readonly lead?: ReactNode;
  /** The exact totals where `rows` carry only some of the items. */
  readonly totals?: InboxTotals | undefined;
  /** `done` lists only the newest; there is more. */
  readonly doneHasMore?: boolean;
  /** Marks every dismissible item of a priority done; left out, nothing offers it. */
  readonly onClearPriority?: ((priority: ClearablePriority) => void) | undefined;
  /** Where a card about a message shown beside the list goes; none for any other card. */
  readonly jumpOf?: JumpOf;
}

type JumpOf = (row: InboxRowData) => (() => void) | undefined;

const keyOf = (row: InboxRowData): string => moveKey(row, row.item);

/** The reported lists with what the owner has just done applied, so an item and its counts move at once. */
function settled({ rows, snoozed, done }: InboxLists, moves: ReadonlyMap<string, InboxMove>): InboxLists {
  const listed = { snoozed: new Set(snoozed.map(keyOf)), done: new Set(done.map(keyOf)) };
  const todo: InboxRowData[] = [];
  const nowSnoozed: SnoozedRow[] = [];
  const nowDone: DoneRow[] = [];
  for (const row of rows) {
    const move = moves.get(keyOf(row));
    if (move === undefined) todo.push(row);
    else if (move.to === 'snoozed' && !listed.snoozed.has(keyOf(row))) nowSnoozed.push({ ...row, until: move.until });
    else if (move.to === 'done' && !listed.done.has(keyOf(row))) nowDone.push({ ...row, at: move.at, how: move.how, answer: move.answer });
  }
  return { rows: todo, snoozed: [...snoozed, ...nowSnoozed], done: [...nowDone, ...done] };
}

/** How many of the carried `rows` are at each priority. */
function listedAt(rows: readonly InboxRowData[]): Record<InboxPriority, number> {
  const groups = byPriority(rows, (row) => row.item);
  return { high: groups.high.length, normal: groups.normal.length, low: groups.low.length };
}

/** The lists as they stand now, and what each tab counts. */
function tally(lists: InboxLists, moves: ReadonlyMap<string, InboxMove>, totals: InboxTotals = {}, doneHasMore = false) {
  const now = settled(lists, moves);
  // what is carried short of a total stays counted; a move takes its own item off it
  const listed = listedAt(lists.rows);
  const short = (priority: InboxPriority) => Math.max(0, (totals[priority] ?? 0) - listed[priority]);
  const uncarried = { high: short('high'), normal: short('normal'), low: short('low') };
  const todo = now.rows.length + uncarried.high + uncarried.normal + uncarried.low;
  // A capped list stays at what was reported, so a move never makes it jump past the cap and back.
  const done = doneHasMore ? `${lists.done.length}+` : now.done.length;
  return { now, uncarried, count: { todo, snoozed: now.snoozed.length, done } };
}

const LABEL: Readonly<Record<InboxPriority, string>> = { high: 'High', normal: 'Normal', low: 'Low' };

const EMPTY: Readonly<Record<InboxView, { readonly title: string; readonly description: string }>> = {
  todo: { title: 'All caught up', description: 'Questions, approvals and finished work will show up here.' },
  snoozed: { title: 'Nothing snoozed', description: 'Items you snooze wait here until they come back.' },
  done: { title: 'Nothing done yet', description: 'Items you dismiss and questions you answer show up here.' },
};

/** The one Inbox list: what waits (High first), what is snoozed and what is done. Lead and Home feed it alike. */
export function InboxPanel({ actions, loading = false, error = null, onRetry, older, message = false, lead, totals, doneHasMore, onClearPriority, jumpOf, ...lists }: InboxPanelProps) {
  const [view, setView] = useState<InboxView>('todo');
  useReportedRows(actions, loading ? null : lists.rows);
  const { now, uncarried, count } = tally(lists, actions.moves, totals, doneHasMore);
  const tabs = <Tabs view={view} onView={setView} count={count} block={lead === undefined} />;
  return (
    <div className="flex min-w-0 flex-col gap-3">
      {lead === undefined ? tabs : (
        <div className="flex min-w-0 flex-wrap items-center justify-between gap-2">{lead}{tabs}</div>
      )}
      {actions.error !== null && <p role="alert" className="caption text-destructive wrap-anywhere">{actions.error}</p>}
      {error !== null && <Failed error={error} loading={loading} onRetry={onRetry} />}
      {loading ? error === null && <Loading /> : (
        <>
          {count[view] === 0 ? <EmptyState size="panel" icon="inbox" {...EMPTY[view]} /> : <Rows view={view} lists={now} actions={actions} message={message} uncarried={uncarried} onClearPriority={onClearPriority} jumpOf={jumpOf} />}
          {older?.(view)}
        </>
      )}
    </div>
  );
}

interface TabsProps {
  readonly view: InboxView;
  readonly onView: (view: InboxView) => void;
  readonly count: Readonly<Record<InboxView, number | string>>;
  readonly block: boolean;
}

function Tabs({ view, onView, count, block }: TabsProps) {
  return (
    <SegmentedControl
      size="slim"
      block={block}
      aria-label="Show"
      items={(['todo', 'snoozed', 'done'] as const).map((value) => ({
        value, label: { todo: 'To do', snoozed: 'Snoozed', done: 'Done' }[value], ...(count[value] ? { count: count[value] } : {}),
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
  /** Items counted but not listed, at each priority. */
  readonly uncarried: Readonly<Record<InboxPriority, number>>;
  readonly onClearPriority: ((priority: ClearablePriority) => void) | undefined;
  readonly jumpOf: JumpOf | undefined;
}

function Rows({ view, lists, actions, message, uncarried, onClearPriority, jumpOf }: RowsProps) {
  if (view === 'snoozed') {
    return <FlatList aria-label="Snoozed" className="md:mx-0">{lists.snoozed.map((row) => <InboxRow key={rowKey(row)} row={row} actions={actions} message={message} state={{ view, until: row.until }} onJump={jumpOf?.(row)} />)}</FlatList>;
  }
  if (view === 'done') {
    return <FlatList aria-label="Done" className="md:mx-0">{lists.done.map((row) => <InboxRow key={rowKey(row)} row={row} actions={actions} message={message} state={{ view, at: row.at, how: row.how, answer: row.answer }} onJump={jumpOf?.(row)} />)}</FlatList>;
  }
  const groups = byPriority(lists.rows, (row) => row.item);
  return (
    <div className="flex min-w-0 flex-col">
      {INBOX_PRIORITIES.map((priority) => {
        const count = groups[priority].length + uncarried[priority];
        if (count === 0) return null;
        return (
          // only High stands on cards; the rest are plain rows
          <RailGroup key={priority} title={LABEL[priority]} count={count} queued={priority !== 'high'} phase="still"
            action={priority !== 'high' && onClearPriority && (uncarried[priority] > 0 || groups[priority].some((row) => canDismiss(row.item))) && (
              <Button variant="ghost" size="sm" aria-label={`Clear all ${LABEL[priority]}`} className="text-muted-foreground" onClick={() => onClearPriority(priority)}>Clear all</Button>
            )}>
            <FlatList aria-label={LABEL[priority]} className="md:mx-0">
              {groups[priority].map((row) => <InboxRow key={rowKey(row)} row={row} actions={actions} message={message} onJump={jumpOf?.(row)} />)}
            </FlatList>
          </RailGroup>
        );
      })}
    </div>
  );
}
