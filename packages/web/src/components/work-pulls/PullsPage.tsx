import type { RpcOutput } from '@relay-v3/contract';
import { useCallback, useEffect, useRef, useState } from 'react';
import { navigate, projectHref } from '../../layouts/nav';
import { messageOf } from '../../transport/error';
import { useLastReady, useTransport, useView } from '../../transport/react';
import { BELOW_MD, useMediaQuery } from '../../ui/use-media-query';
import { Button, IconButton } from '../relay/Button';
import { Callout, Skeleton } from '../relay/Extras';
import { DrillPage } from '../relay/Mobile';
import { EmptyState, FlatList, FlatListRow, StatusRow } from '../relay/Panel';
import { PageHeader } from '../relay/Shell';
import { mainBranchOf } from '../worktrees/worktree-state';
import { PullRow } from './PullRow';
import type { PullNames, PullRow as Row } from './pull-row-model';

type Items = RpcOutput<'external.items'>;

interface Listing {
  readonly rows: readonly Row[];
  readonly next: string | null;
  readonly total: number;
  readonly alertsOn: boolean;
}

/** Reads the open pull requests a page at a time; a failed read keeps what is shown and offers a retry. */
function usePulls(projectId: string) {
  const socket = useTransport();
  const [listing, setListing] = useState<Listing | null>(null);
  const [loading, setLoading] = useState(true);
  const [fault, setFault] = useState<string | null>(null);
  const live = useRef(true);
  useEffect(() => { live.current = true; return () => { live.current = false; }; }, []);

  const load = useCallback((cursor: string | null) => {
    setLoading(true);
    setFault(null);
    socket.call('external.items', cursor === null ? { op: 'pulls' } : { op: 'pulls', cursor }, projectId).then(
      (answer: Items) => {
        if (!live.current) return;
        setLoading(false);
        if (answer.op === 'pulls') setListing((was) => ({ rows: cursor === null || was === null ? answer.rows : [...was.rows, ...answer.rows], next: answer.next, total: answer.total, alertsOn: answer.alertsOn }));
        else setFault(answer.op === 'fault' ? answer.fault.message : 'GitHub sent back something unexpected.');
      },
      (failure: unknown) => { if (live.current) { setLoading(false); setFault(messageOf(failure)); } },
    );
  }, [socket, projectId]);
  useEffect(() => { load(null); }, [load]);

  const owned = (prNumber: number, ownership: Row['ownership']) => setListing((was) => was && ({ ...was, rows: was.rows.map((row) => (row.number === prNumber ? { ...row, ownership, blocked: null, blockedReason: null } : row)) }));
  return { listing, loading, fault, load, owned };
}

/** Own one pull request; the row turns into "Owned · Watching" in place, or says why not. */
function useOwn(projectId: string, owned: (prNumber: number, ownership: Row['ownership']) => void) {
  const socket = useTransport();
  const [busy, setBusy] = useState<number | null>(null);
  const [errors, setErrors] = useState<ReadonlyMap<number, string>>(new Map());
  const own = (prNumber: number) => {
    if (busy !== null) return;
    setBusy(prNumber);
    const fail = (why: string) => setErrors((now) => new Map(now).set(prNumber, `Couldn't own #${prNumber}. ${why}`));
    socket.call('external.items', { op: 'own', prNumber }, projectId).then(
      (answer: Items) => {
        if (answer.op === 'owned') { setErrors((now) => { const next = new Map(now); next.delete(prNumber); return next; }); owned(prNumber, answer.ownership); }
        else fail(answer.op === 'fault' ? answer.fault.message : 'Try again.');
      },
      (failure: unknown) => fail(messageOf(failure)),
    ).finally(() => setBusy(null));
  };
  return { busy, errors, own };
}

/** The project's target branch for refusal wording; until it is read (or if it can't be), the plain words stand in. */
function useMainBranch(projectId: string): string {
  const socket = useTransport();
  const [branch, setBranch] = useState('the main branch');
  useEffect(() => {
    let live = true;
    socket.call('release.settings', { op: 'get' }, projectId).then(
      (settings) => { if (live) setBranch(mainBranchOf(settings)); },
      // the list itself still loads; only the refusal wording falls back
      () => undefined,
    );
    return () => void (live = false);
  }, [socket, projectId]);
  return branch;
}

function projectNameOf(projects: readonly { readonly projectId: string; readonly path?: string | null; readonly summary: { readonly title: string } }[]) {
  return (projectId: string): string => {
    const project = projects.find((each) => each.projectId === projectId);
    return project?.summary.title || project?.path?.split('/').pop() || 'another project';
  };
}

function Loading() {
  return (
    <div aria-busy="true" aria-label="Loading pull requests" className="flex flex-col md:px-6">
      {[0, 1, 2, 3].map((key) => (
        <div key={key} className="grid grid-cols-[20px_minmax(0,1fr)] gap-x-2.5 px-4 py-3 md:grid-cols-[20px_minmax(0,1fr)_72px] md:px-3">
          <Skeleton className="size-4" />
          <div className="flex flex-col gap-2"><Skeleton className="h-4 w-3/5" /><Skeleton className="h-3 w-2/5" /></div>
          <Skeleton className="hidden h-7 md:block" />
        </div>
      ))}
    </div>
  );
}

interface ListProps {
  readonly listing: Listing;
  readonly loading: boolean;
  readonly fault: string | null;
  readonly load: (cursor: string | null) => void;
  readonly rowProps: { readonly alertsOn: boolean; readonly names: PullNames; readonly busy: number | null; readonly errors: ReadonlyMap<number, string>; readonly onOwn: (prNumber: number) => void };
}

function PullList({ listing, loading, fault, load, rowProps }: ListProps) {
  return (
        <div className="pt-2 pb-4 md:px-6">
          <FlatList aria-label="Open pull requests">
            {listing.rows.map((row) => (
              <PullRow key={row.number} row={row} alertsOn={rowProps.alertsOn} names={rowProps.names} owning={rowProps.busy === row.number} error={rowProps.errors.get(row.number) ?? null} onOwn={rowProps.onOwn} />
            ))}
          </FlatList>
          <div className="mt-1 flex items-center justify-between gap-3 border-t border-hairline px-4 pt-3 text-xs md:px-0 text-muted-foreground">
            <span>Showing {listing.rows.length} of {listing.total}</span>
            {fault !== null ? <span role="alert" className="text-destructive">{fault}</span> : null}
            {listing.next !== null ? <Button size="sm" loading={loading} onClick={() => load(listing.next)}>Load more</Button> : null}
          </div>
        </div>
  );
}

function AlertsOffNote({ projectId }: { readonly projectId: string }) {
  return (
    <div className="px-4 pt-3 md:px-6">
      <Callout
        tone="neutral"
        icon="eye-off"
        title="Pull request alerts are off"
        description="Relay isn't watching any pull requests here. Turn alerts on to watch yours and own teammates'."
        actions={<Button size="sm" onClick={() => navigate(projectHref(projectId, 'settings', { tab: 'delivery' }))}>Open Delivery settings</Button>}
      />
    </div>
  );
}

/** Before the first page arrives: skeletons, or GitHub's error with a retry. */
function FirstLoad({ loading, fault, load }: { readonly loading: boolean; readonly fault: string | null; readonly load: (cursor: string | null) => void }) {
  if (fault !== null) return <EmptyState tone="error" icon="triangle-alert" title="Couldn't load pull requests" description={fault} action={<Button size="sm" onClick={() => load(null)}>Try again</Button>} />;
  return loading ? <Loading /> : null;
}

interface BodyProps {
  readonly projectId: string;
  readonly state: ReturnType<typeof usePulls>;
  readonly own: ReturnType<typeof useOwn>;
}

function PullsBody({ projectId, state, own }: BodyProps) {
  const { listing, loading, fault, load } = state;
  const { busy, errors } = own;
  const projects = useLastReady(useView({ name: 'projects' }))?.projects ?? [];
  const alertsOn = listing?.alertsOn ?? true;
  const names = { mainBranch: useMainBranch(projectId), projectName: projectNameOf(projects) };
  return (
    <>
      <p className="small px-4 pt-2 text-muted-foreground md:px-6">Every open pull request in this repository. Relay watches yours and the ones you own, and puts their alerts in your Inbox.</p>
      {listing !== null && !alertsOn ? <AlertsOffNote projectId={projectId} /> : null}
      {listing === null ? <FirstLoad loading={loading} fault={fault} load={load} /> : null}
      {listing !== null && listing.rows.length === 0 ? <EmptyState icon="git-pull-request" title="No open pull requests" description="Open pull requests in this repository appear here." /> : null}
      {listing !== null && listing.rows.length > 0 ? <PullList listing={listing} loading={loading} fault={fault} load={load} rowProps={{ alertsOn, names, busy, errors, onOwn: own.own }} /> : null}
    </>
  );
}

/** Work's Pull requests: every open pull request in the repository, newest first, with one-click Own. */
export function PullsPage({ projectId }: { readonly projectId: string }) {
  const state = usePulls(projectId);
  const own = useOwn(projectId, state.owned);
  const phone = useMediaQuery(BELOW_MD);
  const back = projectHref(projectId, 'work');
  const body = <PullsBody projectId={projectId} state={state} own={own} />;

  if (phone) return <DrillPage title="Pull requests" backLabel="Work" backTo={back} flush>{body}</DrillPage>;
  return (
    <>
      <PageHeader title={<span className="flex min-w-0 items-center gap-1.5"><IconButton icon="arrow-left" label="Back to Work" onClick={() => navigate(back)} /><h1 className="title m-0 truncate">Pull requests</h1></span>} />
      <div className="flex min-h-0 flex-1 flex-col overflow-y-auto">{body}</div>
    </>
  );
}

/** Above the milestone list, under Quick tasks and Worktrees. No count: opening Work must not cost a GitHub call. */
export function PullsEntry({ onClick }: { readonly onClick: () => void }) {
  return (
    <FlatList aria-label="Pull requests" className="border-b border-hairline">
      <FlatListRow>
        <StatusRow icon="git-pull-request" title="Pull requests" onClick={onClick} />
      </FlatListRow>
    </FlatList>
  );
}
