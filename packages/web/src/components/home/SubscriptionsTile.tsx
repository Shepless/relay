import { effectiveUsagePercent, quotaWindowsFor, type QuotaWindow, type Subscription } from '@relay-v3/contract';
import { openSettings } from '../../layouts/nav';
import { cn } from '../../ui/cn';
import { formatQuotaWindow, resetNote } from '../format-tokens';
import { PlanBadge } from '../relay/Badge';
import { BrandIcon } from '../relay/BrandIcon';
import { brandOfProvider } from '../relay/brands';
import { Skeleton, TextLink } from '../relay/Extras';
import { Icon } from '../relay/Icon';
import { HomeTile, TileLink } from './HomeTile';

const openSubscriptions = () => openSettings('subscriptions');

interface SubscriptionsTileProps {
  readonly subscriptions: readonly Subscription[] | undefined;
  /** Why the list could not be read, while there is none to show. */
  readonly error: string | null;
  readonly className?: string;
}

export function SubscriptionsTile({ subscriptions, error, className }: SubscriptionsTileProps) {
  const now = Date.now();
  return (
    <HomeTile title="Subscriptions" count={subscriptions?.length} actions={<TileLink onClick={openSubscriptions}>Manage</TileLink>} className={className ?? ''}>
      {subscriptions === undefined ? (
        error === null ? <SubscriptionsSkeleton /> : (
          <div role="alert" className="flex items-center gap-2 text-xs text-destructive">
            <Icon name="circle-alert" size={14} />
            <span className="min-w-0 wrap-anywhere">{error}</span>
          </div>
        )
      ) : subscriptions.length === 0 ? (
        <span className="text-[13px] text-muted-foreground">No subscriptions configured</span>
      ) : (
        <ul aria-label="Subscriptions" className="flex flex-1 flex-col">
          {subscriptions.map((subscription) => <SubscriptionRow key={subscription.id} subscription={subscription} now={now} />)}
        </ul>
      )}
    </HomeTile>
  );
}

function SubscriptionsSkeleton() {
  return (
    <div role="status" aria-busy="true" aria-label="Loading subscription usage" className="flex items-center gap-3 py-2">
      <Skeleton className="size-9 rounded-md" />
      <div className="flex min-w-0 flex-1 flex-col gap-2">
        <Skeleton className="h-2.5 w-2/5" />
        <Skeleton className="h-1.5 w-full rounded-full" />
      </div>
    </div>
  );
}

const NOTE = 'col-span-full flex min-h-6 items-center gap-2 text-xs text-muted-foreground md:col-span-1 md:col-start-2';

function SubscriptionBody({ subscription, now }: { readonly subscription: Subscription; readonly now: number }) {
  const { label, auth, providerKey, quotaWindows } = subscription;
  if (!auth.signedIn) {
    return (
      <div className={NOTE}>
        <Icon name="key-round" size={14} />
        <span>Signed out.</span>
        <TextLink onClick={openSubscriptions}>Sign in</TextLink>
      </div>
    );
  }
  if (subscription.status === 'error') {
    return (
      <div className={NOTE}>
        <Icon name="circle-alert" size={14} className="text-destructive" />
        <span className="min-w-0 wrap-anywhere">{subscription.lastError ?? 'Couldn’t read usage. Relay will try again.'}</span>
      </div>
    );
  }
  const windows = quotaWindowsFor(providerKey, quotaWindows);
  if (windows.length === 0) return <div className={NOTE}>No usage reported yet</div>;
  return (
    <div className="col-span-full flex min-w-0 flex-col gap-1 md:col-span-1 md:col-start-2">
      {windows.map((window) => <QuotaRow key={window.id} subscriptionLabel={label} window={window} now={now} />)}
    </div>
  );
}

function SubscriptionRow({ subscription, now }: { readonly subscription: Subscription; readonly now: number }) {
  const { label, auth, providerKey } = subscription;
  return (
    <li className="grid flex-1 grid-cols-[2.25rem_minmax(0,1fr)] content-center items-center gap-x-3 gap-y-1.5 border-edge py-2.5 tabular-nums not-first:border-t">
      <BrandIcon name={brandOfProvider(providerKey)} size={18} tile />
      <div className="flex min-w-0 items-center gap-1.5">
        <span className="min-w-0 truncate text-[13px] leading-[18px] font-medium">{label}</span>
        {auth.signedIn && <PlanBadge plan={auth.account?.plan} />}
      </div>
      <SubscriptionBody subscription={subscription} now={now} />
    </li>
  );
}

type MeterTone = 'primary' | 'warning' | 'destructive';

const meterTone = (percent: number): MeterTone => (percent >= 95 ? 'destructive' : percent >= 80 ? 'warning' : 'primary');

const METER_FILL: Readonly<Record<MeterTone, string>> = { primary: 'bg-primary', warning: 'bg-warning', destructive: 'bg-destructive' };
const METER_TEXT: Readonly<Record<MeterTone, string>> = { primary: 'text-foreground', warning: 'text-warning', destructive: 'text-destructive' };

function QuotaRow({ subscriptionLabel, window, now }: { readonly subscriptionLabel: string; readonly window: QuotaWindow; readonly now: number }) {
  const name = window.scope === null ? window.label : `${window.label} · ${window.scope}`;
  const quota = formatQuotaWindow(window, effectiveUsagePercent([window], now) ?? 0, now);
  const reset = resetNote(window, now);
  const value = quota.percent === null ? null : Math.max(0, Math.min(100, Math.round(quota.percent)));
  const tone = value === null ? 'primary' : meterTone(value);
  return (
    <div className="flex min-w-0 flex-col">
      <div className="grid grid-cols-[minmax(0,6rem)_minmax(3rem,1fr)_auto_minmax(0,6rem)] md:grid-cols-[minmax(0,6rem)_minmax(3rem,1fr)_auto_8.25rem] items-center gap-2.5 text-xs leading-[18px] text-muted-foreground">
        <span className="truncate">{name}</span>
        {value === null ? <span aria-hidden /> : (
          <div role="meter" aria-label={`${subscriptionLabel} · ${name}`} aria-valuenow={value} aria-valuemin={0} aria-valuemax={100} data-tone={tone} className="h-1.5 overflow-hidden rounded-full bg-hairline">
            <div className={cn('h-full rounded-full', METER_FILL[tone])} style={{ width: `${value}%` }} />
          </div>
        )}
        <span className={cn('min-w-8 text-right text-[13px] font-semibold', METER_TEXT[tone])}>{quota.text}</span>
        <span className="text-right">{reset}</span>
      </div>
      {quota.detail !== null && <span className="text-xs leading-[18px] text-muted-foreground wrap-anywhere">{quota.detail}</span>}
    </div>
  );
}
