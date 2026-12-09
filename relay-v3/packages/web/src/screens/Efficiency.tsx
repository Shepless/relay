import type { RpcOutput } from '@relay-v3/contract';
import { useEffect, useState, type ReactNode } from 'react';
import { useTransport } from '../transport/react';
import { Badge, type BadgeVariant } from '../ui/badge';
import { ButtonGroup } from '../ui/button-group';
import { Card, CardDescription, CardHeader, CardTitle } from '../ui/card';
import { cn } from '../ui/cn';

type Report = RpcOutput<'efficiency.report'>;
type Ranking = Report['rows'][number];
type CheckStat = Report['checkStats'][number];
type Suggestion = NonNullable<Report['suggestions']>[number];
type Window = '1d' | '7d' | '30d';
type Loaded = { readonly status: 'loading' } | { readonly status: 'ready'; readonly report: Report } | { readonly status: 'failed'; readonly error: string };

const DAY_MS = 86_400_000;
const WINDOWS: readonly { readonly value: Window; readonly label: string }[] = [
  { value: '1d', label: '24 hours' },
  { value: '7d', label: '7 days' },
  { value: '30d', label: '30 days' },
];
const WINDOW_MS: Readonly<Record<Window, number>> = { '1d': DAY_MS, '7d': 7 * DAY_MS, '30d': 30 * DAY_MS };

/** Each advisor rule's title and how loud its card is: the bad-actor check rules warn, the route rules inform. */
const SUGGESTION: Readonly<Record<Suggestion['kind'], { readonly title: string; readonly variant: BadgeVariant }>> = {
  cache_bleed: { title: 'Cache bleed', variant: 'info' },
  over_provisioned: { title: 'Over-provisioned', variant: 'info' },
  false_economy: { title: 'False economy', variant: 'info' },
  bottleneck: { title: 'Bottleneck', variant: 'warning' },
  check_oversubscribed: { title: 'Check oversubscribed', variant: 'warning' },
  check_contention: { title: 'Lease contention', variant: 'warning' },
  check_flaky_timeouts: { title: 'Flaky timeouts', variant: 'destructive' },
  check_high_memory: { title: 'High memory', variant: 'warning' },
  check_slow: { title: 'Slow check', variant: 'warning' },
  merge_retest_overhead: { title: 'Merge retest overhead', variant: 'warning' },
  runner_abort_rate: { title: 'Runner aborts', variant: 'destructive' },
};

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));
const DASH = '—';
const percent = (rate: number | null): string => (rate === null ? DASH : `${Math.round(rate * 100)}%`);
const dollars = (usd: number): string => `$${usd < 1 ? usd.toFixed(3) : usd.toFixed(2)}`;
/** Milliseconds as the shortest readable span: `850 ms`, `12.3 s`, `4.5 min`. */
function span(ms: number | null): string {
  if (ms === null) return DASH;
  if (ms < 1_000) return `${Math.round(ms)} ms`;
  if (ms < 60_000) return `${(ms / 1_000).toFixed(1)} s`;
  return `${(ms / 60_000).toFixed(1)} min`;
}
const fixed = (value: number | null, digits = 1): string => (value === null ? DASH : value.toFixed(digits));
/** How much the host's load rose while the check ran: its peak over its average before; unknown when either is. */
function loadDelta(stat: CheckStat): string {
  if (stat.avgHostLoadBefore === null || stat.maxHostLoadPeak === null) return DASH;
  const delta = stat.maxHostLoadPeak - stat.avgHostLoadBefore;
  return `${delta >= 0 ? '+' : ''}${delta.toFixed(2)}`;
}
const routeOf = (row: Ranking): string => `${row.runner}/${row.model}${row.effort === null ? '' : `@${row.effort}`}${row.speed === null ? '' : `:${row.speed}`}`;

/**
 * Efficiency (`#/efficiency`): the project's `efficiency.report` over a chosen window, the same report the Lead's
 * tool reads: how each model ranks on each workflow step, how each check command ran and what it cost the host, and the
 * advisor's deterministic suggestions.
 */
export function Efficiency({ projectId }: { readonly projectId: string | null }) {
  if (projectId === null) {
    return (
      <div className="p-4 md:p-8">
        <Card>
          <CardHeader>
            <CardTitle>Efficiency</CardTitle>
            <CardDescription>Choose a project in the sidebar to see how its models and checks perform.</CardDescription>
          </CardHeader>
        </Card>
      </div>
    );
  }
  return <ProjectEfficiency key={projectId} projectId={projectId} />;
}

/** The report over the window, read again when the window changes; only the latest read's answer is shown. */
function useReport(projectId: string, window: Window): Loaded {
  const socket = useTransport();
  const [loaded, setLoaded] = useState<Loaded>({ status: 'loading' });
  useEffect(() => {
    let live = true;
    setLoaded({ status: 'loading' });
    const until = Date.now();
    socket.call('efficiency.report', { since: until - WINDOW_MS[window], until }, projectId).then(
      (report) => live && setLoaded({ status: 'ready', report }),
      (error: unknown) => live && setLoaded({ status: 'failed', error: messageOf(error) }),
    );
    return () => void (live = false);
  }, [socket, projectId, window]);
  return loaded;
}

function ProjectEfficiency({ projectId }: { readonly projectId: string }) {
  const [window, setWindow] = useState<Window>('30d');
  const loaded = useReport(projectId, window);
  return (
    <div className="mx-auto flex w-full max-w-5xl flex-col gap-4 px-3 py-4 md:p-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h1 className="text-lg font-semibold">Efficiency</h1>
        <ButtonGroup label="Window" options={WINDOWS} value={window} onChange={setWindow} />
      </div>
      {loaded.status === 'loading' && <Said>Reading the efficiency report…</Said>}
      {loaded.status === 'failed' && <Said alert>{`The efficiency report could not be read: ${loaded.error}`}</Said>}
      {loaded.status === 'ready' && <ReportView report={loaded.report} />}
    </div>
  );
}

function ReportView({ report }: { readonly report: Report }) {
  const suggestions = report.suggestions ?? [];
  if (report.rows.length === 0 && report.checkStats.length === 0 && suggestions.length === 0) {
    return <Said>Nothing ran in this window yet: rankings, check telemetry and recommendations appear once work does.</Said>;
  }
  return (
    <>
      <Recommendations suggestions={suggestions} />
      <Rankings rows={report.rows} />
      <Checks stats={report.checkStats} />
    </>
  );
}

function Said({ alert = false, children }: { readonly alert?: boolean; readonly children: ReactNode }) {
  return (
    <p role={alert ? 'alert' : 'status'} className={cn('py-4 text-sm', alert ? 'text-destructive' : 'text-muted-foreground')}>
      {children}
    </p>
  );
}

/** A titled card; its body or, with nothing to show, a line saying so. */
function Section({ title, empty, children }: { readonly title: string; readonly empty: string | null; readonly children: ReactNode }) {
  return (
    <Card role="region" aria-label={title} className="gap-0 overflow-hidden py-0">
      <h2 className="px-3.5 py-3.5 text-sm font-semibold sm:px-5">{title}</h2>
      {empty === null ? children : <p className="border-t px-3.5 py-3 text-sm text-muted-foreground sm:px-5">{empty}</p>}
    </Card>
  );
}

/** The advisor's suggestions as cards: the rule, what it is about, what to use instead, and why. */
function Recommendations({ suggestions }: { readonly suggestions: readonly Suggestion[] }) {
  return (
    <Section title="Recommendations" empty={suggestions.length === 0 ? 'No recommendations: nothing in this window stands out.' : null}>
      <ul className="grid gap-3 border-t p-3.5 sm:grid-cols-2 sm:p-5">
        {suggestions.map((suggestion, index) => <RecommendationCard key={`${suggestion.kind}-${index}`} suggestion={suggestion} />)}
      </ul>
    </Section>
  );
}

function RecommendationCard({ suggestion }: { readonly suggestion: Suggestion }) {
  const rule = SUGGESTION[suggestion.kind];
  const subject = suggestion.command ?? suggestion.route ?? ([suggestion.workflowSlug, suggestion.stepName].filter((part) => part !== null).join(' · ') || null);
  return (
    <li role="article" aria-label={rule.title} className="flex min-w-0 flex-col gap-1.5 rounded-md border p-3">
      <Badge variant={rule.variant}>{rule.title}</Badge>
      {subject !== null && <p className="truncate font-mono text-xs">{subject}</p>}
      <p className="text-sm">{suggestion.detail}</p>
      {suggestion.instead !== null && <p className="text-xs text-muted-foreground">Instead: <span className="font-mono">{suggestion.instead}</span></p>}
    </li>
  );
}

/** A plain table that scrolls sideways on a phone. */
function Table({ label, head, children }: { readonly label: string; readonly head: readonly string[]; readonly children: ReactNode }) {
  return (
    <div className="overflow-x-auto border-t">
      <table aria-label={label} className="w-full border-collapse text-left text-xs">
        <thead>
          <tr className="text-muted-foreground">
            {head.map((cell) => <th key={cell} scope="col" className="px-3 py-2 font-medium whitespace-nowrap first:pl-3.5 sm:first:pl-5">{cell}</th>)}
          </tr>
        </thead>
        <tbody className="font-mono tabular-nums">{children}</tbody>
      </table>
    </div>
  );
}

const Cell = ({ children }: { readonly children: ReactNode }) => <td className="border-t px-3 py-2 whitespace-nowrap first:pl-3.5 sm:first:pl-5">{children}</td>;

const RANKING_HEAD = ['Step', 'Route', 'Dispatches', 'First pass', 'Repairs', 'Avg cost', 'Total cost', 'Avg active', 'Cache hit'];

/** Each model on each step: model, command and merge steps alike, as the report orders them. */
function Rankings({ rows }: { readonly rows: readonly Ranking[] }) {
  return (
    <Section title="Step rankings" empty={rows.length === 0 ? 'No step dispatches in this window.' : null}>
      <Table label="Step rankings" head={RANKING_HEAD}>
        {rows.map((row) => (
          <tr key={`${row.workflowSlug}/${row.stepName}/${routeOf(row)}`}>
            <Cell>{`${row.workflowSlug} · ${row.stepName}`}</Cell>
            <Cell>{routeOf(row)}</Cell>
            <Cell>{row.dispatches}</Cell>
            <Cell>{percent(row.firstPassRate)}</Cell>
            <Cell>{percent(row.repairRate)}</Cell>
            <Cell>{dollars(row.avgCostUsd)}</Cell>
            <Cell>{dollars(row.totalCostUsd)}</Cell>
            <Cell>{span(row.avgActiveMs)}</Cell>
            <Cell>{percent(row.cacheHitRate)}</Cell>
          </tr>
        ))}
      </Table>
    </Section>
  );
}

const CHECK_HEAD = ['Command', 'Runs', 'Passed', 'Failed', 'Timed out', 'Duration', 'Max', 'Lease wait', 'CPU budget', 'Parallelism', 'Peak RSS', 'Peak procs', 'Load delta'];

/** Each check command's runs, outcomes and resource telemetry. */
function Checks({ stats }: { readonly stats: readonly CheckStat[] }) {
  return (
    <Section title="Check telemetry" empty={stats.length === 0 ? 'No check runs in this window.' : null}>
      <Table label="Check telemetry" head={CHECK_HEAD}>
        {stats.map((stat) => <CheckRow key={`${stat.command}/${stat.phase}`} stat={stat} />)}
      </Table>
    </Section>
  );
}

function CheckRow({ stat }: { readonly stat: CheckStat }) {
  return (
    <tr>
      <Cell>{stat.command}</Cell>
      <Cell>{stat.runs}</Cell>
      <Cell>{stat.passed}</Cell>
      <Cell>{stat.failed}</Cell>
      <Cell>{stat.timedOut}</Cell>
      <Cell>{span(stat.avgDurationMs)}</Cell>
      <Cell>{span(stat.maxDurationMs)}</Cell>
      <Cell>{span(stat.avgLeaseWaitMs)}</Cell>
      <Cell>{fixed(stat.avgCpuBudget)}</Cell>
      <Cell>{fixed(stat.cpuParallelism)}</Cell>
      <Cell>{stat.peakRssMb === null ? DASH : `${stat.peakRssMb} MB`}</Cell>
      <Cell>{stat.peakProcs ?? DASH}</Cell>
      <Cell>{loadDelta(stat)}</Cell>
    </tr>
  );
}
