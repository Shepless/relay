import type { RpcInput, Subscription } from '@relay-v3/contract';
import { useCallback, useMemo, useState, type ReactNode } from 'react';
import { Button, IconButton } from '../components/relay/Button';
import { Banner, Callout, Skeleton } from '../components/relay/Extras';
import { UsageBurnPanel } from '../components/UsageBurnPanel';
import { useLocation } from '../layouts/nav';
import { SettingsModalChrome } from '../layouts/SettingsModal';
import { Grid } from '../components/relay/Layout';
import { ActionMenu } from '../components/relay/Menu';
import { EmptyState } from '../components/relay/Panel';
import { SubscriptionAuthSheet, type AuthSheetTab } from '../components/SubscriptionAuthSheet';
import { SubscriptionCard, type SubscriptionAction } from '../components/SubscriptionCard';
import { AddSubscriptionSheet, EditSubscriptionSheet } from '../components/SubscriptionDrawers';
import { messageOf } from '../transport/error';
import { useLastReady, useTransport, useView } from '../transport/react';
import type { RelaySocket } from '../transport/ws';
import { BELOW_MD, useMediaQuery } from '../ui/use-media-query';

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
  // A failed read is retried by remounting, which subscribes to the view afresh.
  const [attempt, setAttempt] = useState(0);
  return <SubscriptionsScreen key={attempt} tab={tab} onRetry={() => setAttempt((count) => count + 1)} />;
}

function SubscriptionsScreen({ tab, onRetry }: SubscriptionsProps & { readonly onRetry: () => void }) {
  const open = useTab(tab);
  const phone = useMediaQuery(BELOW_MD);
  const entry = useView(SUBSCRIPTIONS);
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
      {phone ? <IconButton icon="plus" label="Add subscription" variant="primary" size="touch" onClick={add} /> : <Button size="sm" variant="primary" icon="plus" onClick={add}>Add subscription</Button>}
      <ActionMenu
        label="Subscription actions"
        size={phone ? 'touch' : 'sm'}
        items={[
          { id: 'usage', label: 'Refresh usage', icon: 'refresh-cw', disabled: allBusy, onSelect: all(() => socket.call('global.subscriptions.change', { op: 'refreshUsage', force: true })) },
          { id: 'updates', label: 'Check updates', icon: 'arrow-up', disabled: allBusy, onSelect: all(() => socket.call('global.subscriptions.change', { op: 'checkUpdates' })) },
          { id: 'probe', label: 'Probe all', icon: 'search', disabled: allBusy, onSelect: all(() => socket.call('global.subscriptions.probe', { force: true })) },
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
          <SubscriptionList subscriptions={subscriptions} failure={entry.status === 'error' ? entry.message : null} onRetry={onRetry} render={(subscription) => (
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

function ActiveSheet({ sheet, subscriptions, taken, onClose }: ActiveSheetProps) {
  if (sheet === null) return null;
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
  readonly render: (subscription: Subscription) => ReactNode;
}

function SubscriptionList({ subscriptions, failure, onRetry, render }: SubscriptionListProps) {
  if (subscriptions === null && failure !== null) {
    return (
      <div role="alert">
        <Callout tone="destructive" icon="circle-alert" title="Couldn't read subscriptions" description={failure} actions={<Button size="sm" icon="refresh-cw" onClick={onRetry}>Retry</Button>} />
      </div>
    );
  }
  if (subscriptions === null) {
    return (
      <div aria-label="Loading subscriptions" aria-busy="true">
        <Grid cols={2}>{[0, 1].map((index) => <Skeleton key={index} className="h-40 w-full" />)}</Grid>
      </div>
    );
  }
  if (subscriptions.length === 0) return <EmptyState size="page" icon="key-round" description="No AI tools yet. Add one to give Relay something to run on." />;
  return <Grid cols={2}>{subscriptions.map(render)}</Grid>;
}
