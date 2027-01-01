import type { RenderedSurface } from '@relay-v3/contract';
import { OwnerSurface } from './relay/OwnerSurface';
import { useCallback, useEffect, useRef, useState } from 'react';
import { describeSurface, messageOf, ownProblem } from '../transport/error';
import { useTransport } from '../transport/react';
import { Button } from './relay/Button';
import { Skeleton } from './relay/Extras';
import { Input } from './relay/Form';
import { Icon } from './relay/Icon';
import { EmptyState, FlatList, FlatListRow, StatusRow } from './relay/Panel';
import { SegmentedControl } from './relay/SegmentedControl';
import { StatusBadge } from './relay/Status';
import { PROGRESS, WorkItemPanel, type BacklogRow } from './WorkItemPanel';
import { ago } from './work-index';

type Listing = { readonly status: 'loading' } | { readonly status: 'fault'; readonly message: string; readonly code: string }
  | { readonly status: 'ready'; readonly rows: readonly BacklogRow[]; readonly canEdit: boolean; readonly next: string | null };
type Show = 'open' | 'started' | 'all';

const SHOWS = [{ value: 'open', label: 'Open' }, { value: 'started', label: 'Started' }, { value: 'all', label: 'All' }] as const;
/** Open is the source's own open/closed state (a started item stays open); Started is any item with linked work. */
const shown = (show: Show) => (row: BacklogRow) => (show === 'open' ? row.open : show === 'started' ? row.progress !== 'not_started' : true);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** A tracker's short key (`#412`, `PAY-204`) as is; a generated UUID cut to its first 8 characters so the title keeps the row. */
const shortKey = (remoteId: string) => (UUID.test(remoteId) ? remoteId.slice(0, 8) : remoteId);

/**
 * The backlog the project's Work source serves, read page by page (`work.get`). A source that cannot answer is a state of
 * the Backlog, never a throw, so what runs below it stays usable; `reload` reads the first page again.
 */
function useBacklog(projectId: string) {
  const socket = useTransport();
  const [listing, setListing] = useState<Listing>({ status: 'loading' });
  const latest = useRef(0);
  const read = useCallback(async (cursor: string | null, keep: readonly BacklogRow[]) => {
    const ticket = ++latest.current;
    let next: Listing;
    try {
      const answer = await socket.call('work.get', { op: 'list', ...(cursor === null ? {} : { cursor }) }, projectId);
      if (answer.op === 'list') next = { status: 'ready', rows: [...keep, ...answer.rows], canEdit: answer.canEdit, next: answer.next };
      else next = answer.op === 'fault' ? { status: 'fault', message: answer.fault.message, code: answer.fault.code } : { status: 'loading' };
    } catch (failure) {
      next = { status: 'fault', message: messageOf(failure), code: 'offline' };
    }
    if (ticket === latest.current) setListing(next);
  }, [socket, projectId]);
  useEffect(() => { void read(null, []); }, [read]);
  return { listing, reload: () => void read(null, []), more: () => listing.status === 'ready' && listing.next !== null ? void read(listing.next, listing.rows) : undefined };
}

function NewItemBar({ projectId, onAdded, onCancel }: { readonly projectId: string; readonly onAdded: () => void; readonly onCancel: () => void }) {
  const socket = useTransport();
  const [title, setTitle] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<RenderedSurface | null>(null);
  const add = async () => {
    if (busy || title.trim() === '') return;
    setBusy(true);
    setError(null);
    try {
      const answer = await socket.call('work.act', { op: 'create', title: title.trim() }, projectId);
      if (answer.op === 'fault') setError(describeSurface(ownProblem(answer.fault.message)));
      else onAdded();
    } catch (failure) {
      setError(describeSurface(failure));
    }
    setBusy(false);
  };
  return (
    <FlatListRow>
      <form aria-label="New backlog item" className="flex flex-wrap items-center gap-2 px-4 py-2 md:px-3"
        onSubmit={(event) => { event.preventDefault(); void add(); }} onKeyDown={(event) => event.key === 'Escape' && onCancel()}>
        <Icon name="plus" className="text-muted-foreground" />
        <Input autoFocus aria-label="Item title" placeholder="What needs doing?" className="min-w-0 flex-1" value={title} onChange={(event) => setTitle(event.target.value)} />
        <Button type="submit" variant="primary" size="sm" loading={busy} disabled={title.trim() === ''}>Add</Button>
        <Button size="sm" variant="ghost" disabled={busy} onClick={onCancel}>Cancel</Button>
        {error !== null && <OwnerSurface variant="inline" className="basis-full" surface={error} />}
      </form>
    </FlatListRow>
  );
}

function Rows({ rows, selected, onSelect }: { readonly rows: readonly BacklogRow[]; readonly selected: string | null; readonly onSelect: (row: BacklogRow) => void }) {
  return (
    <>
      {rows.map((row) => {
        const progress = PROGRESS[row.progress];
        return (
          <FlatListRow key={row.key.remoteId} selected={selected === row.key.remoteId} data-item={row.key.remoteId}>
            <StatusRow icon={row.progress === 'not_started' ? 'circle-dashed' : 'circle-play'} code={shortKey(row.key.remoteId)} title={row.title}
              cue={row.updatedAt === null ? undefined : ago(Date.parse(row.updatedAt))}
              badge={row.progress === 'not_started' ? undefined : <StatusBadge tone={progress.tone}>{progress.word}</StatusBadge>} onClick={() => onSelect(row)} />
          </FlatListRow>
        );
      })}
    </>
  );
}

interface HeaderProps {
  readonly listing: Extract<Listing, { status: 'ready' }>;
  readonly show: Show;
  readonly query: string;
  readonly onShow: (show: Show) => void;
  readonly onQuery: (query: string) => void;
  readonly onNew: () => void;
}

/** The ready Backlog's source badge, open count, search, Open/Started/All filter and (only where the source can edit) `+ New item`. */
function BacklogTools({ listing, show, query, onShow, onQuery, onNew }: HeaderProps) {
  const source = listing.rows[0]?.key.source;
  return (
    <>
      {source !== undefined && <span className="inline-flex items-center gap-1 text-xs text-muted-foreground"><Icon name="inbox" size={14} />{source}</span>}
      <span className="text-xs tabular-nums text-muted-foreground">{listing.rows.filter((row) => row.open).length} open</span>
      <span className="grow" />
      <Input icon="search" type="search" aria-label="Search backlog" placeholder="Search backlog" size="sm" className="w-44 max-md:w-full" value={query} onChange={(event) => onQuery(event.target.value)} />
      <SegmentedControl size="sm" aria-label="Show" items={SHOWS} value={show} onValueChange={(next) => onShow(next as Show)} />
      {listing.canEdit && <Button size="sm" icon="plus" onClick={onNew}>New item</Button>}
    </>
  );
}

interface BodyProps {
  readonly projectId: string;
  readonly listing: Exclude<Listing, { status: 'ready' }> | (Extract<Listing, { status: 'ready' }> & { readonly visible: readonly BacklogRow[] });
  readonly creating: boolean;
  readonly selected: string | null;
  readonly onSelect: (row: BacklogRow) => void;
  readonly onCreated: () => void;
  readonly onCancel: () => void;
  readonly reload: () => void;
  readonly more: () => void;
}

/** Loading, a source that cannot answer (calm note with Try again), or the rows with their empty and `Load more` states. */
function BacklogBody({ projectId, listing, creating, selected, onSelect, onCreated, onCancel, reload, more }: BodyProps) {
  if (listing.status === 'loading') {
    return <div role="status" aria-label="Loading backlog" aria-busy="true" className="flex flex-col gap-3 px-4 py-2 md:px-0"><Skeleton className="shimmer h-5 w-2/3" /><Skeleton className="shimmer h-5 w-1/2" /></div>;
  }
  if (listing.status === 'fault') {
    return (
      <EmptyState size="panel" tone="error" description={listing.code === 'offline' ? `The backlog is offline right now. ${listing.message}` : listing.message}
        action={<Button size="sm" onClick={reload}>Try again</Button>} />
    );
  }
  const empty = listing.visible.length === 0 && !creating;
  return (
    <>
      <FlatList aria-label="Backlog items">
        {creating && <NewItemBar projectId={projectId} onCancel={onCancel} onAdded={onCreated} />}
        <Rows rows={listing.visible} selected={selected} onSelect={onSelect} />
      </FlatList>
      {empty && <EmptyState size="inline" description={listing.rows.length === 0 ? 'Nothing in the backlog yet.' : 'No items match.'} />}
      {listing.next !== null && <div className="px-4 py-2 md:px-0"><Button size="sm" variant="ghost" onClick={more}>Load more</Button></div>}
    </>
  );
}

/**
 * Backlog above In progress: whichever Work source the project uses, through one component driven only by what the source
 * answers (`canEdit` gates `+ New item`). A source that is offline or empty shows a calm note; the Work below stays interactive.
 */
export function WorkBacklog({ projectId }: { readonly projectId: string }) {
  const { listing, reload, more } = useBacklog(projectId);
  const [show, setShow] = useState<Show>('open');
  const [query, setQuery] = useState('');
  const [creating, setCreating] = useState(false);
  const [opened, setOpened] = useState<BacklogRow | null>(null);
  const needle = query.trim().toLowerCase();
  const body = listing.status === 'ready' ? { ...listing, visible: listing.rows.filter(shown(show)).filter((row) => row.title.toLowerCase().includes(needle)) } : listing;
  const open = listing.status === 'ready' && opened !== null ? (listing.rows.find((row) => row.key.remoteId === opened.key.remoteId) ?? opened) : null;
  return (
    <section aria-label="Backlog" className="flex shrink-0 flex-col gap-1 border-b border-hairline py-3">
      <div className="flex flex-wrap items-center gap-2 px-4 md:px-6">
        <h3 className="title">Backlog</h3>
        {listing.status === 'ready' && <BacklogTools listing={listing} show={show} query={query} onShow={setShow} onQuery={setQuery} onNew={() => setCreating(true)} />}
      </div>
      <div className="max-h-[40dvh] overflow-y-auto md:px-6">
        <BacklogBody projectId={projectId} listing={body} creating={creating} selected={open?.key.remoteId ?? null} onSelect={setOpened}
          onCreated={() => { setCreating(false); reload(); }} onCancel={() => setCreating(false)} reload={reload} more={more} />
      </div>
      {open !== null && <WorkItemPanel projectId={projectId} row={open} canEdit={listing.status === 'ready' && listing.canEdit} onClose={() => setOpened(null)} onChanged={reload} />}
    </section>
  );
}
