import { effectiveUsagePercent, quotaWindowsFor, type Subscription } from '@relay-v3/contract';
import { useState } from 'react';
import { useLastReady, useTransport, useView } from '../transport/react';
import { CardAction } from './BtwCard';
import { BrandIcon } from './relay/BrandIcon';
import { brandOfProvider } from './relay/brands';
import { Progress } from './relay/Form';
import { Icon } from './relay/Icon';
import { Panel, PanelRow } from './relay/Panel';

const SUBSCRIPTIONS = { name: 'subscriptions' } as const;

const resetText = (resetsAt: number): string => `resets ${new Date(resetsAt).toLocaleString(undefined, { weekday: 'short', hour: 'numeric', minute: '2-digit' })}`;

/**
 * Above the composer, from `/usage`: each configured subscription's live quota windows, read from the host-wide
 * `subscriptions` view. Refresh polls every tool's usage again; nothing is saved, it lives until dismissed.
 */
export function UsageCard({ onDismiss }: { readonly onDismiss: () => void }) {
  const socket = useTransport();
  const subscriptions = useLastReady(useView(SUBSCRIPTIONS))?.subscriptions ?? null;
  const [refreshing, setRefreshing] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const refresh = () => {
    setRefreshing(true);
    setFailure(null);
    socket
      .call('global.subscriptions.change', { op: 'refreshUsage', force: true })
      .catch((error: unknown) => setFailure(error instanceof Error ? error.message : 'Could not refresh usage'))
      .finally(() => setRefreshing(false));
  };
  const now = Date.now();
  return (
    <section
      aria-label="Usage"
      className="text-sm"
      onKeyDown={(event) => {
        if (event.key !== 'Escape') return;
        event.preventDefault();
        onDismiss();
      }}
    >
      <Panel
        title={
          <>
            <Icon name="gauge" className="text-primary" />
            <span className="code text-primary">/usage</span>
            <span className="caption min-w-0 truncate font-normal text-muted-foreground">Quota snapshot · not saved</span>
          </>
        }
        actions={
          <>
            <CardAction icon="refresh-cw" label="Refresh usage" disabled={refreshing} onClick={refresh} />
            <CardAction icon="x" label="Dismiss (Esc)" onClick={onDismiss} />
          </>
        }
      >
        <PanelRow top>
          <div className="small flex min-w-0 flex-1 flex-col gap-3">
            {failure !== null && <p role="alert" className="caption text-destructive">{failure}</p>}
            {subscriptions === null ? (
              <p className="text-muted-foreground">Loading…</p>
            ) : subscriptions.length === 0 ? (
              <p className="text-muted-foreground">No subscriptions configured</p>
            ) : (
              subscriptions.map((subscription) => <SubscriptionUsage key={subscription.id} subscription={subscription} now={now} />)
            )}
          </div>
        </PanelRow>
      </Panel>
    </section>
  );
}

function SubscriptionUsage({ subscription, now }: { readonly subscription: Subscription; readonly now: number }) {
  const windows = quotaWindowsFor(subscription.providerKey, subscription.quotaWindows);
  const note = !subscription.auth.signedIn ? 'Signed out' : subscription.status === 'error' ? (subscription.lastError ?? 'Error') : null;
  return (
    <div aria-label={subscription.label} role="group" className="flex min-w-0 flex-col gap-1.5">
      <div className="flex min-w-0 items-center gap-2">
        <BrandIcon name={brandOfProvider(subscription.providerKey)} size={16} />
        <span className="min-w-0 truncate font-medium">{subscription.label}</span>
        {note !== null && <span className="caption min-w-0 truncate text-muted-foreground">{note}</span>}
      </div>
      {subscription.auth.signedIn && windows.length === 0 && <p className="caption text-muted-foreground">No usage reported yet</p>}
      {subscription.auth.signedIn &&
        windows.map((window) => {
          const percent = Math.min(100, Math.round(effectiveUsagePercent([window], now) ?? 0));
          return (
            <div key={window.id} className="flex flex-col gap-1">
              <div className="flex min-w-0 items-center justify-between gap-2">
                <span className="min-w-0 truncate">{window.scope === null ? window.label : `${window.label} · ${window.scope}`}</span>
                <span className="shrink-0 tabular-nums">{percent}%</span>
              </div>
              <Progress variant="meter" warnAt={80} value={percent} />
              {window.resetsAt !== null && window.resetsAt > now && <span className="caption text-muted-foreground">{resetText(window.resetsAt)}</span>}
            </div>
          );
        })}
    </div>
  );
}
