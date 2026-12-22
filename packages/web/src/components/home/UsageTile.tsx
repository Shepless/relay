import type { RpcOutput } from '@relay-v3/contract';
import { useState } from 'react';
import { openSettings } from '../../layouts/nav';
import { percent } from '../efficiency/format';
import { Button } from '../relay/Button';
import { Skeleton } from '../relay/Extras';
import { EmptyState } from '../relay/Panel';
import { SegmentedControl } from '../relay/SegmentedControl';
import { formatUsd, parseDays, USAGE_RANGES, useUsageSummary } from '../UsageBurnPanel';
import { HomeTile, TileLink } from './HomeTile';

type UsageSummary = RpcOutput<'global.usage.summary'>;
type Days = UsageSummary['days'];

/** The split's fills in legend order: neutral shades for projects, the series tokens for subscriptions. */
const PROJECT_FILLS = ['bg-foreground/80', 'bg-foreground/50', 'bg-foreground/25'] as const;
const SUBSCRIPTION_FILLS = ['bg-series-1', 'bg-series-2', 'bg-series-3'] as const;

interface Share {
  readonly id: string;
  readonly label: string;
  readonly costUsd: number;
}

/** The biggest spenders first, one per fill; more than there are fills leaves the last as everyone else's. */
function topShares(shares: readonly Share[], slots: number): readonly Share[] {
  const sorted = [...shares].sort((a, b) => b.costUsd - a.costUsd);
  if (sorted.length <= slots) return sorted;
  const rest = sorted.slice(slots - 1).reduce((sum, each) => sum + each.costUsd, 0);
  return [...sorted.slice(0, slots - 1), { id: 'other', label: 'Other', costUsd: rest }];
}

function Split({ title, shares, fills }: { readonly title: string; readonly shares: readonly Share[]; readonly fills: readonly string[] }) {
  const shown = topShares(shares, fills.length);
  const total = shown.reduce((sum, each) => sum + each.costUsd, 0);
  const spoken = shown.map((each) => `${each.label} ${total > 0 ? Math.round((each.costUsd / total) * 100) : 0}%`).join(', ');
  return (
    <div>
      <h3 className="mb-1.5 text-xs leading-[18px] font-normal text-muted-foreground">{title}</h3>
      {total > 0 && (
        <div role="img" aria-label={spoken} className="flex h-1.5 gap-0.5">
          {shown.map((each, index) => <span key={each.id} className={`rounded-[2px] ${fills[index]}`} style={{ flex: each.costUsd }} />)}
        </div>
      )}
      <ul aria-label={title} className="mt-1.5 flex flex-wrap gap-x-3.5 gap-y-0.5 text-xs text-muted-foreground tabular-nums">
        {shown.map((each, index) => (
          <li key={each.id} className="inline-flex min-w-0 items-center gap-1.5 whitespace-nowrap">
            <span aria-hidden className={`size-2 shrink-0 rounded-[2px] ${fills[index]}`} />
            <span className="max-w-40 truncate">{each.label}</span>
            <b className="font-medium text-foreground">{formatUsd(each.costUsd)}</b>
          </li>
        ))}
      </ul>
    </div>
  );
}

function Figures({ totals }: { readonly totals: UsageSummary['totals'] }) {
  const figures = [
    ['Cost at API prices', formatUsd(totals.costUsd)],
    ['Turns', totals.turns.toLocaleString('en-US')],
    ['Cache hit', percent(totals.cacheHitRate)],
  ] as const;
  return (
    <dl className="m-0 mt-1 mb-4 grid grid-cols-[1.5fr_1fr_1fr] gap-2 tabular-nums md:gap-3">
      {figures.map(([label, value]) => (
        <div key={label} className="flex min-w-0 flex-col">
          <dt className="text-xs text-muted-foreground">{label}</dt>
          <dd className="m-0 truncate text-xl leading-7 font-semibold tracking-[-0.025em]">{value}</dd>
        </div>
      ))}
    </dl>
  );
}

function UsageSkeleton() {
  return (
    <div role="status" aria-busy="true" aria-label="Loading usage" className="flex flex-col gap-3 py-1">
      <Skeleton className="h-9 w-3/4" />
      <Skeleton className="h-1.5 w-full rounded-full" />
      <Skeleton className="h-3 w-2/3" />
      <Skeleton className="h-1.5 w-full rounded-full" />
    </div>
  );
}

function UsageBody({ days, onDays }: { readonly days: Days; readonly onDays: (days: Days) => void }) {
  const { summary, error, retry } = useUsageSummary(days);
  if (error !== null) {
    return <EmptyState tone="error" icon="circle-alert" title="Couldn’t read usage" description={error} action={<Button icon="refresh-cw" onClick={retry}>Retry</Button>} />;
  }
  if (summary === null) return <UsageSkeleton />;
  if (summary.totals.turns === 0) {
    return (
      <EmptyState
        role="status"
        title={`No usage in the last ${days} days`}
        description="Figures appear after the first finished turn."
        action={days === 7 ? <Button onClick={() => onDays(30)}>Show 30 days</Button> : undefined}
      />
    );
  }
  return (
    <>
      <Figures totals={summary.totals} />
      <div className="mt-auto flex flex-col gap-3">
        <Split title="By project" fills={PROJECT_FILLS} shares={summary.byProject.map((each) => ({ id: each.projectId, label: each.projectName, costUsd: each.costUsd }))} />
        <Split title="By subscription" fills={SUBSCRIPTION_FILLS} shares={summary.bySubscription.map((each) => ({ id: each.subscriptionId, label: each.label, costUsd: each.costUsd }))} />
      </div>
    </>
  );
}

/** What the host spent over the last 7, 30 or 90 days, from the host's ledger (no engine wakes). */
export function UsageTile({ className }: { readonly className?: string }) {
  const [days, setDays] = useState<Days>(7);
  return (
    <HomeTile
      title="Usage"
      className={className ?? ''}
      actions={
        <>
          <SegmentedControl size="sm" aria-label="Range" items={USAGE_RANGES} value={String(days)} onValueChange={(value) => setDays(parseDays(value))} />
          <TileLink onClick={() => openSettings('subscriptions', 'usage')}>Usage</TileLink>
        </>
      }
    >
      <UsageBody days={days} onDays={setDays} />
    </HomeTile>
  );
}
