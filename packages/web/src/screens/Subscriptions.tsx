import type { RpcInput, Subscription } from '@relay-v3/contract';
import { useCallback, useMemo, useState, type ReactNode } from 'react';
import { Button, IconButton } from '../components/relay/Button';
import { Banner, Skeleton } from '../components/relay/Extras';
import { UsageBurnPanel } from '../components/UsageBurnPanel';
import { useLocation } from '../layouts/nav';
import { SettingsModalChrome } from '../layouts/SettingsModal';
import { ActionMenu } from '../components/relay/Menu';
import { EmptyState, FlatGroup, FlatList, FlatListRow } from '../components/relay/Panel';
import { SubscriptionAuthSheet, type AuthSheetTab } from '../components/SubscriptionAuthSheet';
import { SubscriptionCard, type SubscriptionAction } from '../components/SubscriptionCard';
import { AddSubscriptionSheet, EditSubscriptionSheet } from '../components/SubscriptionDrawers';
import { messageOf } from '../transport/error';
import { useLastReady, useRetryView, useTransport, useView } from '../transport/react';
import type { RelaySocket } from '../transport/ws';
import { BELOW_MD, useMediaQuery } from '../ui/use-media-query';
import { ExitPresence } from '../ui/presence';

const SUBSCRIPTIONS = { name: 'subscriptions' } as const;
/** The busy key of a call about every subscription at once. */
const ALL = '*';

/**
 * Calls about subscriptions: which are under way (by subscription id, or `ALL`) and the last failure.
 * What a call changes reaches the screen through the `subscriptions` view.
 */
function useSubscriptionCalls() {
  const socket = useTransport();
  const [busy, setBusy] = useState<ReadonlySet<string>>(new Set());
  const [error, setError] = useState<string | null>(null);
  const run = useCallback((key: string, call: () => Promise<unknown>) => {
    setBusy((now) => new Set(now).add(key));
    setError(null);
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
  return { socket, busy, error, run };
}

/** The call an action on one card makes; `edit` and `auth` open sheets instead, so they make none. */
function callFor(socket: RelaySocket, id: string, action: Exclude<SubscriptionAction, { op: 'edit' } | { op: 'auth' }>): () => Promise<unknown> {
  const change = (input: RpcInput<'global.subscriptions.change'>) => () => socket.call('global.subscriptions.change', input);
  switch (action.op) {
    case 'probe':
      return () => socket.call('global.subscriptions.probe', { id, force: true });
    case 'signOut':
      return () => socket.call('global.subscriptions.signIn', { op: 'logout', id });
    case 'update':
      return change({ op: 'update', id, targetVersion: action.targetVersion });
    case 'carryOn':
      return change({ op: 'carryOn', id });
    case 'remove':
      return change({ op: 'remove', id });
  }
}

/** Which sheet is open: adding a tool, editing one, or authenticating one (following its live state by id); null when none is. */
type Sheet =
  | { readonly kind: 'add' }
  | { readonly kind: 'edit'; readonly id: string }
  | { readonly kind: 'auth'; readonly id: string; readonly tab?: AuthSheetTab | undefined }
  | null;

/** The tab the settings overlay names (`?settings=subscriptions.usage`); the modal owns the tab bar, so a screen only reads it. */
function useTab(tab: string | undefined): 'accounts' | 'usage' {
  const named = useLocation().settings?.tab;
  return (tab ?? named) === 'usage' ? 'usage' : 'accounts';
}

interface SubscriptionsProps {
  /** The open tab, for a screen shown outside the modal; by default the one `?settings=` names. `'subscriptions'` is the old name of `accounts`. */
  readonly tab?: string | undefined;
}

/** Every AI tool on this host as a card, with what can be done to each and, from the tab bar, to all of them; add one from a sheet. Its second tab is the host's token burn. */
export function Subscriptions({ tab }: SubscriptionsProps) {
  const open = useTab(tab);
  const phone = useMediaQuery(BELOW_MD);
  const entry = useView(SUBSCRIPTIONS);
  const retry = useRetryView(SUBSCRIPTIONS);
  const subscriptions = useLastReady(entry)?.subscriptions ?? null;
  const { socket, busy, error, run } = useSubscriptionCalls();
  const [sheet, setSheet] = useState<Sheet>(null);
  const taken = useMemo(() => new Set((subscriptions ?? []).map((subscription) => subscription.id)), [subscriptions]);
  const count = subscriptions?.length;
  const counts = useMemo(() => ({ accounts: count }), [count]);
  const add = () => setSheet({ kind: 'add' });
  const act = (subscription: Subscription) => (action: SubscriptionAction) => {
    if (action.op === 'edit') return setSheet({ kind: 'edit', id: subscription.id });
    if (action.op === 'auth') return setSheet({ kind: 'auth', id: subscription.id, tab: action.tab });
    run(subscription.id, callFor(socket, subscription.id, action));
  };
  const allBusy = busy.has(ALL);
  const all = (call: () => Promise<unknown>) => () => run(ALL, call);
  const actions = open !== 'accounts' ? undefined : (
    <>
      {phone ? <IconButton icon="plus" label="Add subscription" variant="primary" size="md" onClick={add} /> : <Button size="sm" variant="primary" icon="plus" onClick={add}>Add subscription</Button>}
      <ActionMenu
        label="Subscription actions"
        size="sm"
        items={[
          { id: 'updates', label: 'Check updates', icon: 'arrow-up', disabled: allBusy, onSelect: all(() => socket.call('global.subscriptions.change', { op: 'checkUpdates' })) },
          { id: 'probe', label: 'Refresh all', icon: 'refresh-cw', disabled: allBusy, onSelect: all(() => socket.call('global.subscriptions.probe', { force: true })) },
        ]}
      />
    </>
  );
  return (
    <>
      <SettingsModalChrome tabActions={actions} tabCounts={counts} />
      <div className="flex flex-col gap-4">
        {error !== null && <Banner icon="circle-alert"><span role="alert" className="text-destructive">{error}</span></Banner>}
        {open === 'usage' ? <UsageBurnPanel /> : (
          <SubscriptionList subscriptions={subscriptions} failure={entry.status === 'error' ? entry.message : null} onRetry={retry} onAdd={add} render={(subscription) => (
            <SubscriptionCard key={subscription.id} subscription={subscription} busy={busy.has(subscription.id)} onAction={act(subscription)} />
          )} />
        )}
      </div>
      <ActiveSheet sheet={sheet} subscriptions={subscriptions} taken={taken} onClose={() => setSheet(null)} />
    </>
  );
}

interface ActiveSheetProps {
  readonly sheet: Sheet;
  readonly subscriptions: readonly Subscription[] | null;
  readonly taken: ReadonlySet<string>;
  readonly onClose: () => void;
}

function ActiveSheet({ sheet, ...rest }: ActiveSheetProps) {
  return <ExitPresence value={sheet}>{(shown) => <SheetFor sheet={shown} {...rest} />}</ExitPresence>;
}

function SheetFor({ sheet, subscriptions, taken, onClose }: ActiveSheetProps & { readonly sheet: NonNullable<Sheet> }) {
  if (sheet.kind === 'add') return <AddSubscriptionSheet taken={taken} onClose={onClose} />;
  const target = subscriptions?.find((subscription) => subscription.id === sheet.id);
  if (target === undefined) return null;
  if (sheet.kind === 'edit') return <EditSubscriptionSheet key={target.id} subscription={target} onClose={onClose} />;
  return <SubscriptionAuthSheet key={target.id} subscription={target} initialTab={sheet.tab} onClose={onClose} />;
}

interface SubscriptionListProps {
  readonly subscriptions: readonly Subscription[] | null;
  /** Why the view could not be read, when it never has been. */
  readonly failure: string | null;
  readonly onRetry: () => void;
  readonly onAdd: () => void;
  readonly render: (subscription: Subscription) => ReactNode;
}

function SubscriptionList({ subscriptions, failure, onRetry, onAdd, render }: SubscriptionListProps) {
  if (subscriptions === null && failure !== null) {
    return (
      <EmptyState
        tone="error"
        size="page"
        icon="circle-alert"
        title="Couldn't read subscriptions"
        description={failure}
        action={<Button size="sm" icon="refresh-cw" onClick={onRetry}>Retry</Button>}
      />
    );
  }
  if (subscriptions === null) {
    return (
      <div role="status" aria-busy="true" aria-label="Loading subscriptions">
        <FlatGroup label="AI tools" className="max-md:-mx-4">
          <FlatList aria-label="Loading subscriptions">
            {[0, 1].map((index) => (
              <FlatListRow key={index} className="before:left-16 hover:bg-transparent focus-within:bg-transparent md:before:left-15">
                <div className="grid min-w-0 grid-cols-[2.25rem_minmax(0,1fr)_auto] items-start gap-x-3 gap-y-2 px-4 py-3 md:px-3">
                  <Skeleton className="size-9 rounded-md" />
                  <div className="flex min-w-0 flex-col gap-2">
                    <Skeleton className="h-3.5 w-2/5" />
                    <Skeleton className="h-3 w-3/4" />
                    {index === 0 && <Skeleton className="mt-1 h-1 w-11/12 rounded-full" />}
                  </div>
                  <Skeleton className="h-7 w-[76px] rounded-sm" />
                </div>
              </FlatListRow>
            ))}
          </FlatList>
        </FlatGroup>
      </div>
    );
  }
  if (subscriptions.length === 0) {
    return (
      <EmptyState
        size="page"
        icon="key-round"
        title="No AI tools yet"
        description="Add one to give Relay something to run on."
        action={<Button variant="primary" size="sm" icon="plus" onClick={onAdd}>Add subscription</Button>}
      />
    );
  }
  return (
    <FlatGroup label="AI tools" className="max-md:-mx-4">
      <FlatList aria-label="AI tools">
        {subscriptions.map(render)}
      </FlatList>
    </FlatGroup>
  );
}
