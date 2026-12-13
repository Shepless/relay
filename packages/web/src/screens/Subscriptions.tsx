import type { RpcInput, Subscription } from '@relay-v3/contract';
import { useCallback, useMemo, useState, type ReactNode } from 'react';
import { Button, ButtonGroup, IconButton } from '../components/relay/Button';
import { Banner, Skeleton } from '../components/relay/Extras';
import { Grid } from '../components/relay/Layout';
import { ActionMenu } from '../components/relay/Menu';
import { EmptyState } from '../components/relay/Panel';
import { PageHeader } from '../components/relay/Shell';
import { Page } from '../components/relay/Templates';
import { SubscriptionCard, type SubscriptionAction } from '../components/SubscriptionCard';
import { AddSubscriptionSheet, EditSubscriptionSheet } from '../components/SubscriptionDrawers';
import { useSettingsHeaderTitle } from '../layouts/SettingsShell';
import { messageOf } from '../transport/error';
import { useLastReady, useTransport, useView } from '../transport/react';
import type { RelaySocket } from '../transport/ws';
import { BELOW_MD, useMediaQuery } from '../ui/use-media-query';

const SUBSCRIPTIONS = { name: 'subscriptions' } as const;
/** The busy key of a call about every subscription at once. */
const ALL = '*';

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

/** The call an action on one card makes; `edit` opens a sheet instead, so it makes none. */
function callFor(socket: RelaySocket, id: string, action: Exclude<SubscriptionAction, { op: 'edit' }>, notify: (id: string, text: string) => void): () => Promise<unknown> {
  const change = (input: RpcInput<'global.subscriptions.change'>) => () => socket.call('global.subscriptions.change', input);
  switch (action.op) {
    case 'probe':
      return () => socket.call('global.subscriptions.probe', { id, force: true });
    case 'signIn':
      return async () => notify(id, (await socket.call('global.subscriptions.signIn', { op: 'start', id, ...(action.methodId === undefined ? {} : { methodId: action.methodId }) })).message);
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

/** Which sheet is open: adding a tool, or changing one by its id (so it follows the tool's live state); null when none is. */
type Sheet = { readonly kind: 'add' } | { readonly kind: 'edit'; readonly id: string } | null;

/** Every AI tool on this host as a card, with what can be done to each and, from the header menu, to all of them; add one from a sheet. */
export function Subscriptions() {
  const phone = useMediaQuery(BELOW_MD);
  const title = useSettingsHeaderTitle('Subscriptions');
  const subscriptions = useLastReady(useView(SUBSCRIPTIONS))?.subscriptions ?? null;
  const { socket, busy, notices, error, run, notify } = useSubscriptionCalls();
  const [sheet, setSheet] = useState<Sheet>(null);
  const taken = useMemo(() => new Set((subscriptions ?? []).map((subscription) => subscription.id)), [subscriptions]);
  const editing = sheet?.kind === 'edit' ? subscriptions?.find((subscription) => subscription.id === sheet.id) : undefined;
  const add = () => setSheet({ kind: 'add' });
  const act = (subscription: Subscription) => (action: SubscriptionAction) =>
    action.op === 'edit' ? setSheet({ kind: 'edit', id: subscription.id }) : run(subscription.id, callFor(socket, subscription.id, action, notify));
  const allBusy = busy.has(ALL);
  const all = (call: () => Promise<unknown>) => () => run(ALL, call);
  return (
    <>
      <PageHeader
        title={title}
        actions={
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
        }
      />
      {error !== null && <Banner icon="circle-alert"><span role="alert" className="text-destructive">{error}</span></Banner>}
      <Page gap={4}>
        <SubscriptionList subscriptions={subscriptions} render={(subscription) => (
          <SubscriptionCard key={subscription.id} subscription={subscription} busy={busy.has(subscription.id)} notice={notices[subscription.id] ?? null} onAction={act(subscription)} />
        )} />
      </Page>
      {sheet?.kind === 'add' && <AddSubscriptionSheet taken={taken} onClose={() => setSheet(null)} />}
      {editing !== undefined && <EditSubscriptionSheet key={editing.id} subscription={editing} onClose={() => setSheet(null)} />}
    </>
  );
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
  if (subscriptions.length === 0) return <EmptyState size="panel" icon="key-round" description="No AI tools yet. Add one to give Relay something to run on." />;
  return <Grid cols={2}>{subscriptions.map(render)}</Grid>;
}
