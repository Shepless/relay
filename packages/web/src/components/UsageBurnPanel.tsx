import type { ChartSpec, RpcOutput } from '@relay-v3/contract';
import { Fragment, useEffect, useState, type ReactNode } from 'react';
import { messageOf } from '../transport/error';
import { useLastReady, useTransport, useView } from '../transport/react';
import { BELOW_MD, useMediaQuery } from '../ui/use-media-query';
import { ChartPanel } from './ChartBlock';
import { percent } from './efficiency/format';
import { KPI_GRID, KpiCell } from './efficiency/KpiStrip';
import { compactTokens, promptTokens } from './format-tokens';
import { Monogram } from './relay/Badge';
import { BrandIcon } from './relay/BrandIcon';
import { brandOfProvider } from './relay/brands';
import { Button } from './relay/Button';
import { Skeleton } from './relay/Extras';
import type { IconName } from './relay/Icon';
import { EmptyState, FlatGroup, FlatList, FlatListRow, IconTile } from './relay/Panel';
import { SegmentedControl } from './relay/SegmentedControl';
import { formatModelName } from './relay/StepRunner';

type UsageSummary = RpcOutput<'global.usage.summary'>;
type Counters = Pick<UsageSummary['totals'], 'inputTokens' | 'cacheReadTokens' | 'cacheWriteTokens' | 'outputTokens' | 'partialTurns' | 'turns' | 'cacheHitRate'>;
type Days = UsageSummary['days'];

export const USAGE_RANGES: readonly { readonly value: string; readonly label: string }[] = [
  { value: '7', label: '7d' },
  { value: '30', label: '30d' },
  { value: '90', label: '90d' },
];
const ROLE: Readonly<Record<UsageSummary['byRole'][number]['role'], { readonly label: string; readonly icon: IconName }>> = {
  lead: { label: 'Lead chat', icon: 'message-square' },
  delivery: { label: 'Delivery', icon: 'wrench' },
  playbook: { label: 'Playbooks', icon: 'scroll-text' },
  other: { label: 'Other', icon: 'ellipsis' },
};
const KPI_LABELS = ['Total tokens', 'Cache hit', 'Output', 'Est. API value'] as const;
const SPLIT_LEGEND = [
  { key: 'cached', label: 'Cached', token: 'var(--series-1)' },
  { key: 'uncached', label: 'Uncached', token: 'var(--series-2)' },
  { key: 'output', label: 'Output', token: 'var(--series-3)' },
] as const;

const ROW_DIVIDER = 'before:right-4 before:left-13 hover:bg-transparent focus-within:bg-transparent md:before:right-3 md:before:left-12';
const SUBROW_DIVIDER = 'before:hidden hover:bg-transparent focus-within:bg-transparent';
const UTC_DAY = new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'short', timeZone: 'UTC' });

const totalOf = (c: Counters): number => promptTokens(c) + c.outputTokens;
const formatUsd = (usd: number): string => `$${usd.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
/** The ledger prices an unlisted model at 0, so tokens with no dollars mean no price, never free. */
const unpriced = (c: Counters & { readonly costUsd: number }): boolean => c.costUsd === 0 && totalOf(c) > 0;
export const apiValue = (c: Counters & { readonly costUsd: number }): string => (unpriced(c) ? 'No price' : formatUsd(c.costUsd));
/** What a total leaves out when only some of its models have a price; null when nothing is missing or all of it is. */
export const unpricedNote = (summary: UsageSummary): string | null =>
  !unpriced(summary.totals) && summary.bySubscription.some((s) => s.byModel.some(unpriced)) ? 'Excludes models with no price' : null;
const formatUtcDay = (dayUtc: string): string => {
  const time = Date.parse(`${dayUtc}T00:00:00Z`);
  return Number.isNaN(time) ? dayUtc : UTC_DAY.format(time);
};

/** The host-wide burn for `days` UTC days, read from the host's ledger (no project engine wakes); null while loading, a message when it failed. */
export function useUsageSummary(days: Days): { readonly summary: UsageSummary | null; readonly error: string | null; readonly retry: () => void } {
  const socket = useTransport();
  const [state, setState] = useState<{ readonly days: Days; readonly summary: UsageSummary | null; readonly error: string | null }>({ days, summary: null, error: null });
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let live = true;
    socket.call('global.usage.summary', { days }).then(
      (summary) => live && setState({ days, summary, error: null }),
      (failure: unknown) => live && setState({ days, summary: null, error: messageOf(failure) }),
    );
    return () => {
      live = false;
    };
  }, [socket, days, attempt]);
  // an answer for another range is not this range's
  const current = state.days === days ? state : { summary: null, error: null };
  return { ...current, retry: () => { setState({ days, summary: null, error: null }); setAttempt((n) => n + 1); } };
}

export const parseDays = (value: string): Days => (value === '7' ? 7 : value === '90' ? 90 : 30);

function dailyChart(summary: UsageSummary): ChartSpec {
  const labelOf = new Map(summary.bySubscription.map((s) => [s.subscriptionId, s.label]));
  const ids = [...new Set(summary.daily.flatMap((day) => day.bySubscription.map((s) => s.subscriptionId)))];
  return {
    type: 'stacked-bar',
    title: 'Daily token burn',
    unit: 'tokens',
    x: summary.daily.map((day) => day.dayUtc.slice(5)),
    series: ids.map((id) => ({
      name: labelOf.get(id) ?? id,
      values: summary.daily.map((day) => {
        const found = day.bySubscription.find((s) => s.subscriptionId === id);
        return found === undefined ? 0 : promptTokens(found) + found.outputTokens;
      }),
    })),
  };
}

/** A row's cached / uncached / output split as one proportional bar in the series tokens. */
function SplitBar({ counters }: { readonly counters: Counters }) {
  const total = totalOf(counters);
  if (total === 0) return null;
  const parts = [
    { key: 'cached', label: 'cached', value: counters.cacheReadTokens, token: 'var(--series-1)' },
    { key: 'uncached', label: 'uncached', value: counters.inputTokens + counters.cacheWriteTokens, token: 'var(--series-2)' },
    { key: 'output', label: 'output', value: counters.outputTokens, token: 'var(--series-3)' },
  ];
  const label = parts.map((part) => `${Math.round((part.value / total) * 100)}% ${part.label}`).join(', ');
  return (
    <div role="img" aria-label={label} className="flex h-1.5 w-full overflow-hidden rounded-[3px] bg-track">
      {parts.map((part) => <span key={part.key} data-part={part.key} style={{ width: `${(part.value / total) * 100}%`, backgroundColor: part.token }} />)}
    </div>
  );
}

function SplitLegend() {
  return (
    <span className="flex flex-wrap items-center justify-end gap-x-3 gap-y-0.5 text-[11px] leading-4 font-normal text-muted-foreground">
      {SPLIT_LEGEND.map((item) => (
        <span key={item.key} className="inline-flex items-center gap-1.5 whitespace-nowrap">
          <span className="size-2 shrink-0 rounded-[2px]" style={{ backgroundColor: item.token }} aria-hidden="true" />
          {item.label}
        </span>
      ))}
    </span>
  );
}

function UsageFigures({ counters, sub = false }: { readonly counters: Counters; readonly sub?: boolean }) {
  return (
    <>
      <span className={sub ? 'w-14 shrink-0 text-right text-xs tabular-nums text-muted-foreground md:w-16' : 'w-14 shrink-0 text-right text-[13px] tabular-nums md:w-16'}>
        {compactTokens(totalOf(counters))}
      </span>
      <span className="w-18 shrink-0 text-right text-xs whitespace-nowrap tabular-nums text-muted-foreground md:w-20">
        {percent(counters.cacheHitRate)} cached
      </span>
    </>
  );
}

function UsageRow({ leading, label, counters }: { readonly leading: ReactNode; readonly label: string; readonly counters: Counters }) {
  return (
    <FlatListRow className={ROW_DIVIDER}>
      <div className="flex min-h-12 min-w-0 items-center gap-3 px-4 py-2.5 md:px-3">
        <span className="grid w-6 shrink-0 place-items-center">{leading}</span>
        <div className="flex min-w-0 flex-1 flex-col gap-1.5">
          <span className="flex min-w-0 items-baseline gap-1.5">
            <span className="min-w-0 truncate text-[13px] leading-[18px] font-medium">{label}</span>
            {counters.partialTurns > 0 && <span className="shrink-0 text-xs font-normal text-muted-foreground">· approx.</span>}
          </span>
          <SplitBar counters={counters} />
        </div>
        <UsageFigures counters={counters} />
      </div>
    </FlatListRow>
  );
}

function ModelSubRow({ model }: { readonly model: UsageSummary['bySubscription'][number]['byModel'][number] }) {
  const raw = model.model;
  const label = raw === null ? 'Unknown model' : formatModelName(raw);
  return (
    <FlatListRow className={SUBROW_DIVIDER}>
      <div className="flex min-w-0 items-center gap-3 pt-0.5 pr-4 pb-2 pl-13 md:pr-3 md:pl-12">
        <span className="flex min-w-0 flex-1 items-baseline gap-1.5">
          <span className="min-w-0 truncate text-xs leading-[18px] text-muted-foreground" title={raw ?? undefined}>{label}</span>
          {unpriced(model) && <span className="shrink-0 text-xs text-muted-foreground">· No price</span>}
          {model.partialTurns > 0 && <span className="shrink-0 text-xs text-muted-foreground">· approx.</span>}
        </span>
        <UsageFigures counters={model} sub />
      </div>
    </FlatListRow>
  );
}

function Breakdown({ summary }: { readonly summary: UsageSummary }) {
  // the ledger names projects; their icons come from the host's projects view, the initial until it arrives
  const projects = useLastReady(useView({ name: 'projects' }))?.projects;
  const iconUrls = new Map(projects?.map((project) => [project.projectId, project.iconUrl]));
  return (
    <>
      <FlatGroup label="By subscription" actions={<SplitLegend />} className="max-md:-mx-4">
        <FlatList aria-label="By subscription">
          {summary.bySubscription.map((subscription) => (
            <Fragment key={subscription.subscriptionId}>
              <UsageRow
                leading={<BrandIcon name={brandOfProvider(subscription.providerKey)} size={14} tile />}
                label={subscription.label}
                counters={subscription}
              />
              {subscription.byModel.map((model) => <ModelSubRow key={model.model ?? ''} model={model} />)}
            </Fragment>
          ))}
        </FlatList>
      </FlatGroup>
      <FlatGroup label="By project" className="max-md:-mx-4">
        <FlatList aria-label="By project">
          {summary.byProject.map((project) => (
            <UsageRow
              key={project.projectId}
              leading={<Monogram name={project.projectName} iconUrl={iconUrls.get(project.projectId)} />}
              label={project.projectName}
              counters={project}
            />
          ))}
        </FlatList>
      </FlatGroup>
      <FlatGroup label="By role" className="max-md:-mx-4">
        <FlatList aria-label="By role">
          {summary.byRole.map((row) => (
            <UsageRow
              key={row.role}
              leading={<IconTile icon={ROLE[row.role].icon} size="sm" />}
              label={ROLE[row.role].label}
              counters={row}
            />
          ))}
        </FlatList>
      </FlatGroup>
    </>
  );
}

function KpiTotals({ summary }: { readonly summary: UsageSummary }) {
  const { totals } = summary;
  const total = totalOf(totals);
  const turnsLabel = `${totals.turns.toLocaleString('en-US')} ${totals.turns === 1 ? 'turn' : 'turns'}`;
  const cacheSub = totals.partialTurns > 0 ? 'approx.' : 'Prompt tokens from cache';
  const outputSub = total > 0 ? `${((totals.outputTokens / total) * 100).toFixed(1)}% of tokens` : '—';
  return (
    <section aria-label="Totals" className={KPI_GRID}>
      <KpiCell label={KPI_LABELS[0]} value={compactTokens(total)} sub={turnsLabel} />
      <KpiCell label={KPI_LABELS[1]} value={percent(totals.cacheHitRate)} sub={cacheSub} />
      <KpiCell label={KPI_LABELS[2]} value={compactTokens(totals.outputTokens)} sub={outputSub} />
      <KpiCell label={KPI_LABELS[3]} value={apiValue(totals)} sub={unpricedNote(summary) ?? 'At API list prices, not Plan quota'} />
    </section>
  );
}

function UsageSkeleton() {
  return (
    <div aria-label="Loading usage" aria-busy="true" className="flex flex-col gap-4">
      <div className={KPI_GRID}>
        {KPI_LABELS.map((label) => (
          <KpiCell key={label} label={label} value={<Skeleton className="h-6.5 w-20 md:h-7" />} sub={<Skeleton className="h-4 w-28 max-w-full" />} />
        ))}
      </div>
      <div className="flex flex-col gap-3 rounded-lg border border-edge bg-card p-4">
        <Skeleton className="h-3.5 w-32" />
        <Skeleton className="h-44 w-full" />
      </div>
      <FlatGroup label="By subscription" className="max-md:-mx-4">
        <FlatList>
          {[0, 1].map((index) => (
            <FlatListRow key={index} className={ROW_DIVIDER}>
              <div className="flex min-h-12 min-w-0 items-center gap-3 px-4 py-2.5 md:px-3">
                <Skeleton className="size-6 rounded-sm" />
                <div className="flex min-w-0 flex-1 flex-col gap-1.5">
                  <Skeleton className="h-3.5 w-2/5" />
                  <Skeleton className="h-1.5 w-full" />
                </div>
                <Skeleton className="h-3.5 w-14" />
                <Skeleton className="h-3 w-18" />
              </div>
            </FlatListRow>
          ))}
        </FlatList>
      </FlatGroup>
    </div>
  );
}

function Loaded({ summary }: { readonly summary: UsageSummary }) {
  return (
    <>
      <KpiTotals summary={summary} />
      <ChartPanel spec={dailyChart(summary)} />
      <Breakdown summary={summary} />
    </>
  );
}

/** System Settings → Accounts & Connections → Usage & burn: how many tokens the host spent, on what, with honest cache figures. */
export function UsageBurnPanel() {
  const [days, setDays] = useState<Days>(30);
  const phone = useMediaQuery(BELOW_MD);
  const { summary, error, retry } = useUsageSummary(days);
  const windowLabel = summary === null ? null : `${formatUtcDay(summary.sinceDayUtc)} – ${formatUtcDay(summary.untilDayUtc)} · UTC`;
  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-wrap items-center gap-2.5">
        <SegmentedControl size="sm" block={phone} aria-label="Range" items={USAGE_RANGES} value={String(days)} onValueChange={(value) => setDays(parseDays(value))} />
        {windowLabel !== null && <span className="caption tabular-nums text-muted-foreground">{windowLabel}</span>}
      </div>
      {error !== null && (
        <EmptyState
          tone="error"
          icon="circle-alert"
          title="Couldn’t read usage"
          description={error}
          action={<Button icon="refresh-cw" onClick={retry}>Retry</Button>}
        />
      )}
      {error === null && summary === null && <UsageSkeleton />}
      {summary !== null && summary.totals.turns === 0 && (
        <EmptyState
          role="status"
          size="panel"
          icon="key-round"
          title={`No usage in the last ${days} days`}
          description="Tokens appear here after the first finished turn in this window."
          action={days === 7 ? <Button onClick={() => setDays(30)}>Show 30 days</Button> : undefined}
        />
      )}
      {summary !== null && summary.totals.turns > 0 && <Loaded summary={summary} />}
    </div>
  );
}
