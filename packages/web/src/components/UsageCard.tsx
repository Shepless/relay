import { OwnerSurface } from './relay/OwnerSurface';
import { describeSurface } from '../transport/error';
import { effectiveUsagePercent, quotaWindowsFor, type Subscription, type RenderedSurface } from '@relay-v3/contract';
import { useState } from 'react';
import { useLastReady, useTransport, useView } from '../transport/react';
import { CardAction } from './BtwCard';
import { BlockFrame } from './CodeBlock';
import type { ThreadUsage } from './ContextMeter';
import { compactTokens, formatQuotaWindow, promptTokens, resetNote } from './format-tokens';
import { apiValue, unpricedNote, useUsageSummary } from './UsageBurnPanel';
import { BrandIcon } from './relay/BrandIcon';
import { brandOfProvider } from './relay/brands';
import { TextLink } from './relay/Extras';
import { Progress } from './relay/Form';
import { SegmentedControl } from './relay/SegmentedControl';
import { Icon } from './relay/Icon';

const SUBSCRIPTIONS = { name: 'subscriptions' } as const;

/**
 * Above the composer, from `/usage`: this thread's cumulative tokens per model (`threadUsage`, already merged with live
 * turns), each configured subscription's live quota windows from the host-wide `subscriptions` view, and a compact host
 * burn with a way to the full Usage & Burn tab. Refresh polls every tool's usage again; nothing is saved, it lives until dismissed.
 */
export function UsageCard({ threadUsage, onOpenUsage, onDismiss }: { readonly threadUsage?: ThreadUsage | undefined; readonly onOpenUsage: () => void; readonly onDismiss: () => void }) {
  const socket = useTransport();
  const subscriptions = useLastReady(useView(SUBSCRIPTIONS))?.subscriptions ?? null;
  const [refreshing, setRefreshing] = useState(false);
  const [failure, setFailure] = useState<RenderedSurface | null>(null);
  const refresh = () => {
    setRefreshing(true);
    setFailure(null);
    socket
      .call('global.subscriptions.change', { op: 'refreshUsage', force: true })
      .catch((error: unknown) => setFailure(describeSurface(error)))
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
      <BlockFrame
        title={
          <span className="flex min-w-0 items-center gap-2">
            <Icon name="gauge" className="text-primary" />
            <span className="code text-primary">/usage</span>
            <span className="caption min-w-0 truncate font-normal text-muted-foreground">Quota snapshot · not saved</span>
          </span>
        }
        actions={
          <span className="flex shrink-0 items-center gap-1">
            <CardAction icon="refresh-cw" label="Refresh usage" disabled={refreshing} onClick={refresh} />
            <CardAction icon="x" label="Dismiss (Esc)" onClick={onDismiss} />
          </span>
        }
      >
        <div className="flex min-w-0 items-start gap-3 px-4 py-3">
          <div className="small flex min-w-0 flex-1 flex-col gap-3">
            {failure !== null && <OwnerSurface variant="inline" prefix="Usage not refreshed" surface={failure} />}
            {threadUsage !== undefined && threadUsage.totalTurns > 0 && <ThisThread usage={threadUsage} />}
            <Heading>Plan quota</Heading>
            {subscriptions === null ? (
              <p className="text-muted-foreground">Loading…</p>
            ) : subscriptions.length === 0 ? (
              <p className="text-muted-foreground">No subscriptions configured</p>
            ) : (
              subscriptions.map((subscription) => <SubscriptionUsage key={subscription.id} subscription={subscription} now={now} />)
            )}
            <HostBurn onOpenUsage={onOpenUsage} />
          </div>
        </div>
      </BlockFrame>
    </section>
  );
}

const Heading = ({ children }: { readonly children: string }) => <h3 className="relay-overline m-0 text-muted-foreground">{children}</h3>;

/** Cumulative tokens of this chat per provider and model, with `approx.` when any turn reported no usage. */
function ThisThread({ usage }: { readonly usage: ThreadUsage }) {
  return (
    <div data-thread-usage className="flex min-w-0 flex-col gap-1">
      <Heading>This thread</Heading>
      <p className="m-0 tabular-nums">
        {compactTokens(promptTokens({ inputTokens: usage.totalInputTokens, cacheReadTokens: usage.totalCacheReadTokens, cacheWriteTokens: usage.totalCacheWriteTokens }))} in / {compactTokens(usage.totalOutputTokens)} out{usage.hasPartialTelemetry ? ' · approx.' : ''}
      </p>
      <ul className="caption m-0 flex list-none flex-col gap-0.5 p-0">
        {usage.byModel.map((entry) => (
          <li key={`${entry.runner}/${entry.model ?? ''}`} className="flex min-w-0 justify-between gap-3">
            <span className="min-w-0 truncate">{entry.model ?? entry.runner}</span>
            <span className="whitespace-nowrap tabular-nums text-muted-foreground">
              {compactTokens(promptTokens(entry))} in / {compactTokens(entry.outputTokens)} out{entry.partialTurns > 0 ? ' · approx.' : ''}
            </span>
          </li>
        ))}
      </ul>
    </div>
  );
}

const BURN_RANGES = [{ value: '7', label: '7d' }, { value: '30', label: '30d' }] as const;

/** The host's token burn over 7 or 30 days in one line, with a link to the full panel. */
function HostBurn({ onOpenUsage }: { readonly onOpenUsage: () => void }) {
  const [days, setDays] = useState<7 | 30>(7);
  const { summary, error } = useUsageSummary(days);
  const totals = summary?.totals;
  const hit = totals?.cacheHitRate ?? null;
  return (
    <div data-host-burn className="flex min-w-0 flex-col gap-1.5">
      <div className="flex items-center justify-between gap-2">
        <Heading>Host burn</Heading>
        <SegmentedControl size="sm" aria-label="Burn range" items={BURN_RANGES} value={String(days)} onValueChange={(value) => setDays(value === '7' ? 7 : 30)} />
      </div>
      {error !== null ? (
        <OwnerSurface variant="inline" prefix="Couldn’t read usage" surface={error} />
      ) : summary === null || totals === undefined ? (
        <p className="caption text-muted-foreground">Loading…</p>
      ) : (
        <p className="m-0 tabular-nums">
          {compactTokens(promptTokens(totals) + totals.outputTokens)} tokens · {hit === null ? 'no cache data' : `${Math.round(hit * 100)}% cached`}{totals.partialTurns > 0 ? ' · approx.' : ''}
          <span className="block">Est. API value · {apiValue(totals)}</span>
          {unpricedNote(summary) !== null && <span className="caption block text-muted-foreground">{unpricedNote(summary)}</span>}
        </p>
      )}
      <TextLink arrow onClick={onOpenUsage}>Usage &amp; Burn</TextLink>
    </div>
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
          const quota = formatQuotaWindow(window, effectiveUsagePercent([window], now) ?? 0, now);
          const reset = resetNote(window, now);
          return (
            <div key={window.id} className="flex flex-col gap-1">
              <div className="flex min-w-0 items-center justify-between gap-2">
                <span className="min-w-0 truncate">{window.scope === null ? window.label : `${window.label} · ${window.scope}`}</span>
                <span className="shrink-0 tabular-nums">{quota.text}</span>
              </div>
              {quota.percent !== null && <Progress variant="meter" warnAt={80} value={quota.percent} />}
              {quota.detail !== null && <span className="caption text-muted-foreground">{quota.detail}</span>}
              {reset !== null && <span className="caption text-muted-foreground">{reset}</span>}
            </div>
          );
        })}
    </div>
  );
}
