import type { ChartSpec, RpcOutput } from '@relay-v3/contract';
import { useEffect, useState } from 'react';
import { messageOf } from '../transport/error';
import { useTransport } from '../transport/react';
import { ChartPanel } from './ChartBlock';
import { ReportNote } from './efficiency/ReportNote';
import { compactTokens } from './format-tokens';
import { Badge } from './relay/Badge';
import { Skeleton, Stat, StatGrid } from './relay/Extras';
import { Panel, PanelRow } from './relay/Panel';
import { SegmentedControl } from './relay/SegmentedControl';

type UsageSummary = RpcOutput<'global.usage.summary'>;
type Counters = Pick<UsageSummary['totals'], 'inputTokens' | 'cacheReadTokens' | 'cacheWriteTokens' | 'outputTokens' | 'partialTurns' | 'turns' | 'cacheHitRate'>;
type Days = UsageSummary['days'];

const RANGES: readonly { readonly value: string; readonly label: string }[] = [
  { value: '7', label: '7d' },
  { value: '30', label: '30d' },
  { value: '90', label: '90d' },
];
const ROLE: Readonly<Record<UsageSummary['byRole'][number]['role'], string>> = { lead: 'Lead chat', delivery: 'Delivery', playbook: 'Playbooks', other: 'Other' };

const percent = (rate: number | null): string => (rate === null ? '—' : `${Math.round(rate * 100)}%`);
const totalOf = (c: Counters): number => c.inputTokens + c.cacheReadTokens + c.cacheWriteTokens + c.outputTokens;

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

const parseDays = (value: string): Days => (value === '7' ? 7 : value === '90' ? 90 : 30);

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
        return found === undefined ? 0 : found.inputTokens + found.outputTokens + found.cacheReadTokens;
      }),
    })),
  };
}

/** A row's cached / uncached / output split as one proportional bar in the series tokens. */
function SplitBar({ counters }: { readonly counters: Counters }) {
  const total = totalOf(counters);
  if (total === 0) return null;
  const parts = [
    { key: 'cached', value: counters.cacheReadTokens, token: 'var(--series-1)' },
    { key: 'uncached', value: counters.inputTokens + counters.cacheWriteTokens, token: 'var(--series-2)' },
    { key: 'output', value: counters.outputTokens, token: 'var(--series-3)' },
  ];
  return (
    <div className="flex h-1.5 w-full overflow-hidden rounded-sm bg-secondary" aria-hidden="true">
      {parts.map((part) => <span key={part.key} data-part={part.key} style={{ width: `${(part.value / total) * 100}%`, backgroundColor: part.token }} />)}
    </div>
  );
}

function UsageRow({ label, counters, detail }: { readonly label: string; readonly counters: Counters; readonly detail?: boolean }) {
  const approx = counters.partialTurns > 0;
  return (
    <PanelRow top>
      <div className="flex min-w-0 flex-1 flex-col gap-1.5">
        <div className="flex min-w-0 items-center justify-between gap-3">
          <span className={detail ? 'small min-w-0 truncate text-muted-foreground' : 'label min-w-0 truncate'}>{label}</span>
          <span className="flex shrink-0 items-center gap-2">
            {approx && <Badge variant="outline">approx.</Badge>}
            <span className="small tabular-nums">{compactTokens(totalOf(counters))}</span>
            <span className="caption w-16 text-right tabular-nums text-muted-foreground">{percent(counters.cacheHitRate)} cached</span>
          </span>
        </div>
        {!detail && <SplitBar counters={counters} />}
      </div>
    </PanelRow>
  );
}

function Breakdown({ summary }: { readonly summary: UsageSummary }) {
  return (
    <>
      <Panel title="By subscription" count={summary.bySubscription.length}>
        {summary.bySubscription.map((subscription) => (
          <div key={subscription.subscriptionId}>
            <UsageRow label={subscription.label} counters={subscription} />
            {subscription.byModel.map((model) => <UsageRow key={model.model ?? ''} label={model.model ?? 'Unknown model'} counters={model} detail />)}
          </div>
        ))}
      </Panel>
      <Panel title="By project" count={summary.byProject.length}>
        {summary.byProject.map((project) => <UsageRow key={project.projectId} label={project.projectName} counters={project} />)}
      </Panel>
      <Panel title="By role" count={summary.byRole.length}>
        {summary.byRole.map((row) => <UsageRow key={row.role} label={ROLE[row.role]} counters={row} />)}
      </Panel>
    </>
  );
}

function Loaded({ summary }: { readonly summary: UsageSummary }) {
  const { totals } = summary;
  return (
    <>
      <StatGrid framed>
        <Stat label="Total tokens" value={compactTokens(totalOf(totals))} sub={`${totals.turns} turns`} />
        <Stat label="Cache hit" value={percent(totals.cacheHitRate)} sub={totals.partialTurns > 0 ? 'approx.' : undefined} />
        <Stat label="Output" value={compactTokens(totals.outputTokens)} />
        <Stat label="Cost" value={`$${totals.costUsd.toFixed(2)}`} />
      </StatGrid>
      <ChartPanel spec={dailyChart(summary)} />
      <Breakdown summary={summary} />
    </>
  );
}

/** System Settings → AI Tools → Usage & Burn: how many tokens the host spent, on what, with honest cache figures. */
export function UsageBurnPanel() {
  const [days, setDays] = useState<Days>(30);
  const { summary, error, retry } = useUsageSummary(days);
  return (
    <div className="flex flex-col gap-4 md:gap-6">
      <SegmentedControl aria-label="Range" items={RANGES} value={String(days)} onValueChange={(value) => setDays(parseDays(value))} />
      {error !== null && <ReportNote onRetry={retry}>{error}</ReportNote>}
      {error === null && summary === null && <div aria-label="Loading usage" aria-busy="true" className="flex flex-col gap-3"><Skeleton className="h-20 w-full" /><Skeleton className="h-60 w-full" /></div>}
      {summary !== null && summary.totals.turns === 0 && <ReportNote>No usage recorded in this window yet.</ReportNote>}
      {summary !== null && summary.totals.turns > 0 && <Loaded summary={summary} />}
    </div>
  );
}
