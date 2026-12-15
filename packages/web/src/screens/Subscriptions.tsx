import type { RpcInput, Subscription } from '@relay-v3/contract';
import { useCallback, useMemo, useState, type ReactNode } from 'react';
import { Button, ButtonGroup, IconButton } from '../components/relay/Button';
import { Banner, Skeleton } from '../components/relay/Extras';
import { Tabs } from '../components/relay/Tabs';
import { UsageBurnPanel } from '../components/UsageBurnPanel';
import { navigate, useLocation } from '../layouts/nav';
import { Grid } from '../components/relay/Layout';
import { ActionMenu } from '../components/relay/Menu';
import { EmptyState } from '../components/relay/Panel';
import { PageHeader } from '../components/relay/Shell';
import { withHostScope } from '../components/SettingsPanel';
import { Page } from '../components/relay/Templates';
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

const TABS = [{ value: 'subscriptions', label: 'Subscriptions' }, { value: 'usage', label: 'Usage & Burn' }] as const;

/** The tab the hash names (`?tab=usage`); a switch rewrites only that parameter, keeping `from`. */
function useTab(): { readonly tab: 'subscriptions' | 'usage'; readonly choose: (value: string) => void } {
  const location = useLocation();
  const tab = location.params.get('tab') === 'usage' ? 'usage' : 'subscriptions';
  const choose = (value: string) => {
    const params = new URLSearchParams(location.params);
    if (value === 'usage') params.set('tab', 'usage');
    else params.delete('tab');
    const query = params.toString();
    navigate(`#/settings/subscriptions${query === '' ? '' : `?${query}`}`, { replace: true });
  };
  return { tab, choose };
}

/** Every AI tool on this host as a card, with what can be done to each and, from the header menu, to all of them; add one from a sheet. Its second tab is the host's token burn. */
export function Subscriptions() {
  const { tab, choose } = useTab();
  const phone = useMediaQuery(BELOW_MD);
  const subscriptions = useLastReady(useView(SUBSCRIPTIONS))?.subscriptions ?? null;
  const { socket, busy, error, run } = useSubscriptionCalls();
  const [sheet, setSheet] = useState<Sheet>(null);
  const taken = useMemo(() => new Set((subscriptions ?? []).map((subscription) => subscription.id)), [subscriptions]);
  const add = () => setSheet({ kind: 'add' });
  const act = (subscription: Subscription) => (action: SubscriptionAction) => {
    if (action.op === 'edit') return setSheet({ kind: 'edit', id: subscription.id });
    if (action.op === 'auth') return setSheet({ kind: 'auth', id: subscription.id, tab: action.tab });
    run(subscription.id, callFor(socket, subscription.id, action));
  };
  const allBusy = busy.has(ALL);
  const all = (call: () => Promise<unknown>) => () => run(ALL, call);
  return (
    <>
      <PageHeader
        title="Subscriptions"
        meta={phone ? undefined : withHostScope()}
        tabs={<Tabs variant={phone ? 'equal' : 'bar'} items={TABS} value={tab} onValueChange={choose} />}
        actions={tab !== 'subscriptions' ? undefined : (
          <ButtonGroup>
            {phone ? <IconButton icon="plus" label="Add subscription" size="touch" onClick={add} /> : <Button variant="primary" icon="plus" onClick={add}>Add subscription</Button>}
            <ActionMenu
              label="Subscription actions"
              size={phone ? 'touch' : 'md'}
              items={[
                { id: 'usage', label: 'Refresh usage', icon: 'refresh-cw', disabled: allBusy, onSelect: all(() => socket.call('global.subscriptions.change', { op: 'refreshUsage', force: true })) },
                { id: 'updates', label: 'Check updates', icon: 'arrow-up', disabled: allBusy, onSelect: all(() => socket.call('global.subscriptions.change', { op: 'checkUpdates' })) },
                { id: 'probe', label: 'Probe all', icon: 'search', disabled: allBusy, onSelect: all(() => socket.call('global.subscriptions.probe', { force: true })) },
              ]}
            />
          </ButtonGroup>
        )}
      />
      {error !== null && <Banner icon="circle-alert"><span role="alert" className="text-destructive">{error}</span></Banner>}
      <Page gap={4}>
        {tab === 'usage' ? <UsageBurnPanel /> : (
          <SubscriptionList subscriptions={subscriptions} render={(subscription) => (
            <SubscriptionCard key={subscription.id} subscription={subscription} busy={busy.has(subscription.id)} onAction={act(subscription)} />
          )} />
        )}
      </Page>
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
  readonly render: (subscription: Subscription) => ReactNode;
}

function SubscriptionList({ subscriptions, render }: SubscriptionListProps) {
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
