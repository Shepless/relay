import type { RpcInput, Subscription } from '@relay-v3/contract';
import { ArrowUpCircle, KeyRound, Plus, RefreshCw, Search } from 'lucide-react';
import { useCallback, useMemo, useState, type ReactNode } from 'react';
import { SubscriptionCard, type SubscriptionAction } from '../components/SubscriptionCard';
import { AddSubscriptionDrawer, SubscriptionEditorDrawer } from '../components/SubscriptionDrawers';
import { useSlideOver } from '../layouts/slide-over';
import { useLastReady, useTransport, useView } from '../transport/react';
import type { RelaySocket } from '../transport/ws';
import { Button } from '../ui/button';

const SUBSCRIPTIONS = { name: 'subscriptions' } as const;
/** The busy key of a call about every subscription at once. */
const ALL = '*';
const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/**
 * Calls about subscriptions: which are under way (by subscription id, or `ALL`), what each card's last sign-in said,
 * and the last failure. What a call changes reaches the screen through the `subscriptions` view.
 */
function useSubscriptionCalls() {
  const socket = useTransport();
  const [busy, setBusy] = useState<ReadonlySet<string>>(new Set());
  const [notices, setNotices] = useState<Readonly<Record<string, string>>>({});
  const [error, setError] = useState<string | null>(null);
  const run = useCallback((key: string, call: () => Promise<unknown>) => {
    setBusy((now) => new Set(now).add(key));
    setError(null);
    // a new action on a card makes what its last sign-in said out of date
    setNotices((now) => {
      if (!(key in now)) return now;
      const rest = { ...now };
      delete rest[key];
      return rest;
    });
    call()
      .catch((failure: unknown) => setError(messageOf(failure)))
      .finally(() =>
        setBusy((now) => {
          const next = new Set(now);
          next.delete(key);
          return next;
        }),
      );
  }, []);
  const notify = useCallback((id: string, text: string) => setNotices((now) => ({ ...now, [id]: text })), []);
  return { socket, busy, notices, error, run, notify };
}

/** The call an action on one card makes; `edit` opens a slide-over instead, so it makes none. */
function callFor(socket: RelaySocket, id: string, action: Exclude<SubscriptionAction, { op: 'edit' }>, notify: (id: string, text: string) => void): () => Promise<unknown> {
  const change = (input: RpcInput<'global.subscriptions.change'>) => () => socket.call('global.subscriptions.change', input);
  switch (action.op) {
    case 'probe':
      return () => socket.call('global.subscriptions.probe', { id, force: true });
    case 'signIn':
      return async () => notify(id, (await socket.call('global.subscriptions.signIn', { id, ...(action.methodId === undefined ? {} : { methodId: action.methodId }) })).message);
    case 'refreshUsage':
      return change({ op: 'refreshUsage', id, force: true });
    case 'update':
      return change({ op: 'update', id, targetVersion: action.targetVersion });
    case 'carryOn':
      return change({ op: 'carryOn', id });
    case 'remove':
      return change({ op: 'remove', id });
  }
}

/** Every AI tool on this host as a card, with what can be done to each and to all of them; add one from a slide-over. */
export function Subscriptions() {
  const slideOver = useSlideOver();
  const subscriptions = useLastReady(useView(SUBSCRIPTIONS))?.subscriptions ?? null;
  const { socket, busy, notices, error, run, notify } = useSubscriptionCalls();
  const taken = useMemo(() => new Set((subscriptions ?? []).map((subscription) => subscription.id)), [subscriptions]);
  const add = () =>
    slideOver.open({ title: 'Add subscription', description: 'From a preset, the ACP Registry, or a command of your own.', body: <AddSubscriptionDrawer taken={taken} onDone={slideOver.close} /> });
  const edit = (subscription: Subscription) =>
    slideOver.open({ title: `Edit ${subscription.label}`, description: 'Its name and how its tool starts.', body: <SubscriptionEditorDrawer subscription={subscription} onDone={slideOver.close} /> });
  const act = (subscription: Subscription) => (action: SubscriptionAction) =>
    action.op === 'edit' ? edit(subscription) : run(subscription.id, callFor(socket, subscription.id, action, notify));
  const allBusy = busy.has(ALL);
  return (
    <div className="mx-auto flex w-full max-w-5xl min-w-0 flex-col gap-4 p-4 md:p-8">
      <header className="flex flex-wrap items-center gap-2">
        <h1 className="min-w-0 flex-1 text-lg font-semibold tracking-tight">Subscriptions</h1>
        <Button size="sm" onClick={add}>
          <Plus /> Add subscription
        </Button>
        <Button size="sm" variant="outline" disabled={allBusy} onClick={() => run(ALL, () => socket.call('global.subscriptions.change', { op: 'refreshUsage', force: true }))}>
          <RefreshCw /> Refresh usage
        </Button>
        <Button size="sm" variant="outline" disabled={allBusy} onClick={() => run(ALL, () => socket.call('global.subscriptions.change', { op: 'checkUpdates' }))}>
          <ArrowUpCircle /> Check updates
        </Button>
        <Button size="sm" variant="outline" disabled={allBusy} onClick={() => run(ALL, () => socket.call('global.subscriptions.probe', { force: true }))}>
          <Search /> Probe all
        </Button>
      </header>
      {error !== null && (
        <p role="alert" className="break-words text-sm text-destructive">
          {error}
        </p>
      )}
      <SubscriptionList subscriptions={subscriptions} onAdd={add} render={(subscription) => (
        <SubscriptionCard key={subscription.id} subscription={subscription} busy={busy.has(subscription.id)} notice={notices[subscription.id] ?? null} onAction={act(subscription)} />
      )} />
    </div>
  );
}

interface SubscriptionListProps {
  readonly subscriptions: readonly Subscription[] | null;
  readonly onAdd: () => void;
  readonly render: (subscription: Subscription) => ReactNode;
}

function SubscriptionList({ subscriptions, onAdd, render }: SubscriptionListProps) {
  if (subscriptions === null) return <p className="text-sm text-muted-foreground">Loading subscriptions…</p>;
  if (subscriptions.length === 0) {
    return (
      <div className="flex flex-col items-center gap-3 rounded-xl border border-dashed px-4 py-12 text-center">
        <span className="flex size-10 items-center justify-center rounded-xl bg-primary/15 text-primary">
          <KeyRound className="size-5" />
        </span>
        <p className="text-sm text-muted-foreground">No AI tools yet. Add one to give Relay something to run on.</p>
        <Button size="sm" onClick={onAdd}>
          <Plus /> Add subscription
        </Button>
      </div>
    );
  }
  return <div className="grid min-w-0 grid-cols-1 gap-4 lg:grid-cols-2">{subscriptions.map(render)}</div>;
}
