import type { InboxCursor, ProjectInbox } from '@relay-v3/contract';
import { useMemo, useState } from 'react';
import { useLastReady, useRetryView, useView } from '../transport/react';
import type { InboxProject } from './home/global-inbox-model';
import { moveKey, useReportedRows, type InboxActions } from './inbox-actions';
import { olderLabel } from './inbox-model';
import { InboxRow, type InboxRowData } from './InboxRow';
import { Button } from './relay/Button';
import { Skeleton } from './relay/Extras';
import { FlatList } from './relay/Panel';

interface OlderProps {
  readonly projectId: string;
  readonly label: InboxProject;
  readonly actions: InboxActions;
  readonly jumpOf?: (row: InboxRowData) => (() => void) | undefined;
}

/** One button for each source with older items; each press reads one more bounded page of it. */
export function OlderItems({ cursors, ...props }: OlderProps & { readonly cursors: readonly InboxCursor[] }) {
  return cursors.map((cursor) => <OlderSource key={cursor.source} cursor={cursor} {...props} />);
}

function OlderSource({ cursor, ...props }: OlderProps & { readonly cursor: InboxCursor }) {
  const [open, setOpen] = useState(false);
  if (open) return <PageWindow key={JSON.stringify(cursor)} first={cursor} close={() => setOpen(false)} {...props} />;
  return <Button variant="ghost" size="sm" className="my-1 self-start" onClick={() => setOpen(true)}>{olderLabel(cursor.source)}</Button>;
}

// Keep only cursor history, never previous subscriptions. A changed first boundary resets this whole window.
function PageWindow({ first, close, ...props }: OlderProps & { readonly first: InboxCursor; readonly close: () => void }) {
  const [history, setHistory] = useState([first]);
  const cursor = history.at(-1)!;
  return (
    <OlderPage key={JSON.stringify(cursor)} cursor={cursor} {...props}
      previous={history.length === 1 ? close : () => setHistory(history.slice(0, -1))}
      next={(after) => setHistory([...history, after].slice(-32))} />
  );
}

interface PageProps extends OlderProps {
  readonly cursor: InboxCursor;
  readonly previous: () => void;
  readonly next: (after: InboxCursor) => void;
}

function OlderPage({ projectId, label, cursor, previous, next, ...props }: PageProps) {
  const view = { name: 'inbox', projectId, after: cursor } as const;
  const entry = useView(view);
  const retry = useRetryView(view);
  const inbox = useLastReady(entry);
  // Each page reports its own rows: an item moved on an older page is not on the first one.
  useReportedRows(props.actions, useMemo(() => inbox?.items.map((item) => ({ projectId, item })) ?? null, [projectId, inbox]));
  const after = inbox?.more[0];
  return (
    <>
      {entry.status === 'error' && (
        <div role="alert" className="flex min-w-0 flex-wrap items-center gap-3">
          <p className="caption min-w-0 flex-1 text-destructive wrap-anywhere">Couldn't load older items. {entry.message}</p>
          <Button variant="outline" size="sm" icon="rotate-cw" onClick={retry}>Retry</Button>
        </div>
      )}
      {inbox !== null ? <PageRows projectId={projectId} label={label} inbox={inbox} {...props} />
        : entry.status !== 'error' && <Skeleton aria-label="Loading older items" className="h-12 w-3/5" />}
      <div className="flex flex-wrap gap-2">
        <Button variant="ghost" size="sm" onClick={previous}>Previous</Button>
        {after && <Button variant="ghost" size="sm" onClick={() => next(after)}>Next</Button>}
      </div>
    </>
  );
}

function PageRows({ projectId, label, inbox, actions, jumpOf }: OlderProps & { readonly inbox: ProjectInbox }) {
  const rows = [
    ...inbox.snoozed.map(({ item, until }) => ({ item, state: { view: 'snoozed', until } as const })),
    ...inbox.items.map((item) => ({ item, state: undefined })),
  ];
  if (rows.length === 0) return <p className="caption py-2 text-muted-foreground">No current items on this page.</p>;
  return (
    <FlatList aria-label="Older">
      {rows.map(({ item, state }) => {
        const row = { projectId, ...label, item };
        return <InboxRow key={moveKey(row, item)} row={row} actions={actions} onJump={jumpOf?.(row)} {...(state && { state })} />;
      })}
    </FlatList>
  );
}
