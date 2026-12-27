import { INBOX_PRIORITIES, type InboxPriority } from '@relay-v3/contract';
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
}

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

const LABEL: Readonly<Record<InboxPriority, string>> = { high: 'High', normal: 'Normal', low: 'Low' };

const EMPTY: Readonly<Record<InboxView, { readonly title: string; readonly description: string }>> = {
  todo: { title: 'All caught up', description: 'Questions, approvals and finished work will show up here.' },
  snoozed: { title: 'Nothing snoozed', description: 'Items you snooze wait here until they come back.' },
  done: { title: 'Nothing done yet', description: 'Items you dismiss and questions you answer show up here.' },
};

/** The one Inbox list: what waits (High first), what is snoozed and what is done. Lead and Home feed it alike. */
export function InboxPanel({ actions, loading = false, error = null, onRetry, older, ...lists }: InboxPanelProps) {
  const [view, setView] = useState<InboxView>('todo');
  useReportedRows(actions, loading ? null : lists.rows);
  const now = settled(lists, actions.moves);
  const count = { todo: now.rows.length, snoozed: now.snoozed.length, done: now.done.length };
  return (
    <div className="flex min-w-0 flex-col gap-3">
      <SegmentedControl
        size="slim"
        block
        aria-label="Show"
        items={(['todo', 'snoozed', 'done'] as const).map((value) => ({
          value, label: { todo: 'To do', snoozed: 'Snoozed', done: 'Done' }[value], ...(count[value] ? { count: count[value] } : {}),
        }))}
        value={view}
        onValueChange={(next) => setView(next as InboxView)}
      />
      {actions.error !== null && <p role="alert" className="caption text-destructive wrap-anywhere">{actions.error}</p>}
      {error !== null && (
        <div role="alert" className="flex min-w-0 flex-wrap items-center gap-3">
          <p className="caption min-w-0 flex-1 text-destructive wrap-anywhere">{loading ? 'Couldn’t load the Inbox.' : 'Couldn’t update the Inbox, so this may be out of date.'} {error}</p>
          {onRetry && <Button size="sm" variant="outline" icon="rotate-cw" onClick={onRetry}>Retry</Button>}
        </div>
      )}
      {loading ? error === null && <Loading /> : (
        <>
          {count[view] === 0 ? <EmptyState size="panel" icon="inbox" {...EMPTY[view]} /> : <Rows view={view} lists={now} actions={actions} />}
          {older?.(view)}
        </>
      )}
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

function Rows({ view, lists, actions }: { readonly view: InboxView; readonly lists: InboxLists; readonly actions: InboxActions }) {
  if (view === 'snoozed') {
    return <FlatList aria-label="Snoozed" className="md:mx-0">{lists.snoozed.map((row) => <InboxRow key={rowKey(row)} row={row} actions={actions} state={{ view, until: row.until }} />)}</FlatList>;
  }
  if (view === 'done') {
    return <FlatList aria-label="Done" className="md:mx-0">{lists.done.map((row) => <InboxRow key={rowKey(row)} row={row} actions={actions} state={{ view, at: row.at, how: row.how, answer: row.answer }} />)}</FlatList>;
  }
  const groups = byPriority(lists.rows, (row) => row.item);
  return (
    <div className="flex min-w-0 flex-col">
      {INBOX_PRIORITIES.filter((priority) => groups[priority].length > 0).map((priority) => (
        // only High stands on cards; the rest are plain rows
        <RailGroup key={priority} title={LABEL[priority]} count={groups[priority].length} queued={priority !== 'high'} phase="still">
          <FlatList aria-label={LABEL[priority]} className="md:mx-0">
            {groups[priority].map((row) => <InboxRow key={rowKey(row)} row={row} actions={actions} />)}
          </FlatList>
        </RailGroup>
      ))}
    </div>
  );
}
