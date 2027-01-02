import type { RpcInput, RpcOutput } from '@relay-v3/contract';
import { useCallback, useEffect, useRef, useState } from 'react';
import { messageOf, ownProblem } from '../../transport/error';
import { useTransport } from '../../transport/react';
import { Button } from '../relay/Button';
import { Skeleton } from '../relay/Extras';
import { Input } from '../relay/Form';
import { Icon } from '../relay/Icon';
import { OwnerSurface } from '../relay/OwnerSurface';
import { EmptyState, FlatList, FlatListRow, StatusRow } from '../relay/Panel';
import { SegmentedControl } from '../relay/SegmentedControl';
import { StatusBadge } from '../relay/Status';
import { useGithubSettings, WorkSourceFailure } from '../PipelineIssuesStage';
import { WorkBacklog } from '../WorkBacklog';
import { ago } from '../work-index';
import { IssueDetailPane } from './IssueDetailPane';

type Listed = Extract<RpcOutput<'external.items'>, { op: 'list' }>;
type Issue = Listed['rows'][number];
type Show = NonNullable<Extract<RpcInput<'external.items'>, { op: 'list' }>['filter']>;
type Fault = NonNullable<Listed['offline']>;
/** `offline` is set when GitHub could not be read and the rows are the saved copies of issues already started. */
type Listing = { readonly status: 'loading' } | { readonly status: 'fault'; readonly message: string }
  | { readonly status: 'ready'; readonly rows: readonly Issue[]; readonly total: number | null; readonly next: string | null; readonly offline: string | null };

/** The next page's read: whether it is under way, and why the last one failed. */
interface Paging { readonly busy: boolean; readonly failure: string | null }

const SHOWS = [{ value: 'open', label: 'Open' }, { value: 'started', label: 'Started' }, { value: 'mine', label: 'Mine' }] as const;

/** `owner/repo` of an issue's link, for the section's label. */
const repoOf = (url: string): string | null => /^https:\/\/github\.com\/([^/]+\/[^/]+)\/issues\//.exec(url)?.[1] ?? null;

/** Only a network failure is worded as GitHub being out of reach; signed out, rate limited and the rest say what they are. */
const faultText = ({ code, message }: Fault): string => (code === 'offline' ? `GitHub is not reachable right now. ${message}` : message);

/** The issues for the chosen filter and search. GitHub being out of reach is a state of the list, never a throw, so what runs below stays usable. */
function useIssues(projectId: string, filter: Show, search: string) {
  const socket = useTransport();
  const [listing, setListing] = useState<Listing>({ status: 'loading' });
  const [paging, setPaging] = useState<Paging>(IDLE);
  const latest = useRef(0);
  const ask = useCallback(async (cursor: string | null): Promise<Listing> => {
    try {
      const answer = await socket.call('external.items', { op: 'list', filter, ...(search === '' ? {} : { search }), ...(cursor === null ? {} : { cursor }) }, projectId);
      if (answer.op === 'list') return { status: 'ready', rows: answer.rows, total: answer.total, next: answer.next, offline: answer.offline === undefined ? null : faultText(answer.offline) };
      return { status: 'fault', message: answer.op === 'fault' ? faultText(answer.fault) : 'GitHub did not answer.' };
    } catch (failure) {
      return { status: 'fault', message: messageOf(failure) };
    }
  }, [socket, projectId, filter, search]);
  const read = useCallback(async () => {
    const ticket = ++latest.current;
    setPaging(IDLE);
    const first = await ask(null);
    if (ticket === latest.current) setListing(first);
  }, [ask]);
  useEffect(() => { void read(); }, [read]);
  /** Appends the next page; a failure keeps the rows already read and says why beside the button. */
  const more = async () => {
    if (listing.status !== 'ready' || listing.next === null || paging.busy) return;
    const ticket = latest.current;
    setPaging({ busy: true, failure: null });
    const page = await ask(listing.next);
    if (ticket !== latest.current) return;
    if (page.status !== 'ready' || page.offline !== null) {
      setPaging({ busy: false, failure: page.status === 'fault' ? page.message : page.status === 'ready' ? page.offline : null });
      return;
    }
    const seen = new Set(listing.rows.map((row) => row.remoteId));
    setListing({ ...page, rows: [...listing.rows, ...page.rows.filter((row) => !seen.has(row.remoteId))] });
    setPaging(IDLE);
  };
  return { listing, reload: () => void read(), more: () => void more(), paging };
}

const IDLE: Paging = { busy: false, failure: null };

function IssueRows({ rows, selected, onSelect }: { readonly rows: readonly Issue[]; readonly selected: string | null; readonly onSelect: (issue: Issue) => void }) {
  return (
    <FlatList aria-label="GitHub issues">
      {rows.map((row) => (
        <FlatListRow key={row.remoteId} selected={selected === row.remoteId} data-item={row.remoteId}>
          <StatusRow icon={row.linkId === null ? 'circle-dashed' : 'circle-play'} code={`#${row.number}`} title={row.title} meta={row.labels.join(', ') || undefined}
            cue={ago(row.updatedAt)} badge={row.linkId === null ? undefined : <StatusBadge tone="building">Started</StatusBadge>} onClick={() => onSelect(row)} />
        </FlatListRow>
      ))}
    </FlatList>
  );
}

function IssueBody({ listing, reload }: { readonly listing: Exclude<Listing, { status: 'ready' }>; readonly reload: () => void }) {
  return listing.status === 'loading'
    ? <div role="status" aria-label="Loading issues" aria-busy="true" className="flex flex-col gap-3 px-4 py-2 md:px-0"><Skeleton className="shimmer h-5 w-2/3" /><Skeleton className="shimmer h-5 w-1/2" /></div>
    : <EmptyState size="panel" tone="error" description={listing.message} action={<Button size="sm" onClick={reload}>Try again</Button>} />;
}

/** The button for the next page, while there is one. */
function MoreIssues({ listing, paging, more }: { readonly listing: Listing; readonly paging: Paging; readonly more: () => void }) {
  if (listing.status !== 'ready' || listing.next === null) return null;
  return (
    <div className="flex flex-wrap items-center gap-2 px-4 py-2 md:px-0">
      <Button size="sm" variant="ghost" loading={paging.busy} onClick={more}>Load more</Button>
      {paging.failure !== null && <OwnerSurface variant="inline" failure={ownProblem(paging.failure)} />}
    </div>
  );
}

/** How many issues the list holds, and what they are: saved copies while GitHub is out of reach. */
function countOf(listing: Extract<Listing, { status: 'ready' }>, show: Show): string {
  const what = listing.offline !== null ? 'saved' : show === 'open' ? 'open' : 'shown';
  const total = listing.total ?? listing.rows.length;
  return listing.next === null ? `${total} ${what}` : `${listing.rows.length} of ${total} ${what}`;
}

function OfflineNote({ message }: { readonly message: string }) {
  return <p role="status" className="small flex items-center gap-1.5 px-4 text-muted-foreground md:px-6"><Icon name="circle-alert" size={14} />{message} Showing saved copies of issues already started.</p>;
}

/** The read-only GitHub Issues backlog above In progress: search, Open / Started / Mine, and an issue's detail beside or over it. */
function GithubBacklog({ projectId }: { readonly projectId: string }) {
  const [show, setShow] = useState<Show>('open');
  const [draft, setDraft] = useState('');
  const [search, setSearch] = useState('');
  const [opened, setOpened] = useState<Issue | null>(null);
  const { listing, reload, more, paging } = useIssues(projectId, show, search);
  // an emptied box (typed away or its clear button) shows every issue again at once; other text waits for Enter
  const editSearch = (text: string) => {
    setDraft(text);
    if (text.trim() === '') setSearch('');
  };
  const rows = listing.status === 'ready' ? listing.rows : [];
  const repo = rows.length === 0 ? null : repoOf(rows[0]!.url);
  return (
    <section aria-label="Backlog" className="flex shrink-0 flex-col gap-1 border-b border-hairline py-3">
      <div className="flex flex-wrap items-center gap-2 px-4 md:px-6">
        <h3 className="title">Backlog</h3>
        <span className="inline-flex items-center gap-1 text-xs text-muted-foreground"><Icon name="inbox" size={14} />{repo ?? 'GitHub Issues'}</span>
        {listing.status === 'ready' && <span className="text-xs tabular-nums text-muted-foreground">{countOf(listing, show)}</span>}
        <span className="grow" />
        <form role="search" className="max-md:w-full" onSubmit={(event) => { event.preventDefault(); setSearch(draft.trim()); }}>
          <Input icon="search" type="search" aria-label="Search issues" placeholder="Search issues" size="sm" className="w-44 max-md:w-full" value={draft} onChange={(event) => editSearch(event.target.value)} />
        </form>
        <SegmentedControl size="sm" aria-label="Show" items={SHOWS} value={show} onValueChange={(next) => setShow(next as Show)} />
      </div>
      <p className="small px-4 text-muted-foreground md:px-6">Read-only here. Edit issues on GitHub.</p>
      {listing.status === 'ready' && listing.offline !== null && <OfflineNote message={listing.offline} />}
      <div className="max-h-[40dvh] overflow-y-auto md:px-6">
        {listing.status === 'ready'
          ? (rows.length === 0 ? <EmptyState size="inline" description="No issues match." /> : <IssueRows rows={rows} selected={opened?.remoteId ?? null} onSelect={setOpened} />)
          : <IssueBody listing={listing} reload={reload} />}
        <MoreIssues listing={listing} paging={paging} more={more} />
      </div>
      {opened !== null && <IssueDetailPane projectId={projectId} remoteId={opened.remoteId} title={opened.title} url={opened.url} onClose={() => setOpened(null)} onChanged={reload} />}
    </section>
  );
}

export function BacklogSection({ projectId }: { readonly projectId: string }) {
  return <ProjectBacklog key={projectId} projectId={projectId} />;
}

function ProjectBacklog({ projectId }: { readonly projectId: string }) {
  const state = useGithubSettings(projectId);
  // A retry clears remote.failed immediately. Keep the saved problem mounted until a read succeeds.
  const [hadFailure, setHadFailure] = useState(false);
  if (state.remote.failed && !hadFailure) setHadFailure(true);
  if (hadFailure && state.remote.value === null) {
    return (
      <section aria-label="Backlog" className="flex flex-col gap-2 px-4 py-3 md:px-6">
        <h3 className="title">Backlog unavailable</h3>
        <WorkSourceFailure state={state} />
      </section>
    );
  }
  // work.get resolves the binding itself. Only the GitHub-specific controls need a confirmed choice.
  return state.remote.value?.workSource === 'github' ? <GithubBacklog projectId={projectId} /> : <WorkBacklog projectId={projectId} />;
}
