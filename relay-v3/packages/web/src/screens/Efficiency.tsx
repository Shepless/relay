import type { RpcOutput, SliceId } from '@relay-v3/contract';
import { RefreshCw } from 'lucide-react';
import { useCallback, useEffect, useState, type ReactNode } from 'react';
import { BreakdownSection } from '../components/efficiency/BreakdownSection';
import { DiagnosticsSection } from '../components/efficiency/DiagnosticsSection';
import { DASH, checkRunPhaseLabel, span } from '../components/efficiency/format';
import { ReleaseDrilldownSheet } from '../components/efficiency/ReleaseDrilldownSheet';
import { ReleaseTrendsSection } from '../components/efficiency/ReleaseTrendsSection';
import { SliceWaterfallSheet } from '../components/efficiency/SliceWaterfallSheet';
import { StepComparisonSection } from '../components/efficiency/StepComparisonSection';
import { messageOf } from '../components/release-parts';
import { useTransport } from '../transport/react';
import { Badge, type BadgeVariant } from '../ui/badge';
import { Button } from '../ui/button';
import { ButtonGroup } from '../ui/button-group';
import { Card, CardDescription, CardHeader, CardTitle } from '../ui/card';
import { cn } from '../ui/cn';
import { RelayLoader } from '../ui/relay-logo';

type Report = RpcOutput<'efficiency.report'>;
type CheckStat = Report['checkStats'][number];
type Suggestion = NonNullable<Report['suggestions']>[number];
type Window = '1d' | '7d' | '30d' | '90d';
type Loaded =
  | { readonly status: 'loading' }
  | { readonly status: 'ready'; readonly report: Report; readonly window: Window; readonly refreshing: boolean }
  | { readonly status: 'failed'; readonly error: string };

const DAY_MS = 86_400_000;
const WINDOWS: readonly { readonly value: Window; readonly label: string }[] = [
  { value: '1d', label: '24 hours' },
  { value: '7d', label: '7 days' },
  { value: '30d', label: '30 days' },
  { value: '90d', label: '90 days' },
];
const WINDOW_DAYS: Readonly<Record<Window, number>> = { '1d': 1, '7d': 7, '30d': 30, '90d': 90 };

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

const fixed = (value: number | null): string => (value === null ? DASH : value.toFixed(1));

/**
 * Efficiency (`#/efficiency`): the project's `efficiency.report` over a chosen window, the same report the Lead's
 * tool reads: releases and what they cost, where spend and time went, failure and cache diagnostics, how each model
 * ranks on each workflow step, how each check ran, and the advisor's deterministic suggestions. Pull-based: read on
 * open, on a window change and on Refresh, never on a timer.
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

/**
 * The report over the window, read again when the window changes or `reload` is called; only the latest read's answer
 * is shown. A reload keeps the report on screen (`refreshing`); a new window never shows another window's figures.
 */
function useReport(projectId: string, window: Window) {
  const socket = useTransport();
  const [attempt, setAttempt] = useState(0);
  const [loaded, setLoaded] = useState<Loaded>({ status: 'loading' });
  useEffect(() => {
    let live = true;
    setLoaded((now) => (now.status === 'ready' && now.window === window ? { ...now, refreshing: true } : { status: 'loading' }));
    const until = Date.now();
    socket.call('efficiency.report', { since: until - WINDOW_DAYS[window] * DAY_MS, until }, projectId).then(
      (report) => live && setLoaded({ status: 'ready', report, window, refreshing: false }),
      (error: unknown) => live && setLoaded({ status: 'failed', error: messageOf(error) }),
    );
    return () => void (live = false);
  }, [socket, projectId, window, attempt]);
  const reload = useCallback(() => setAttempt((now) => now + 1), []);
  return { loaded: loaded.status === 'ready' && loaded.window !== window ? ({ status: 'loading' } as const) : loaded, reload };
}

function ProjectEfficiency({ projectId }: { readonly projectId: string }) {
  const [window, setWindow] = useState<Window>('30d');
  const { loaded, reload } = useReport(projectId, window);
  const busy = loaded.status === 'loading' || (loaded.status === 'ready' && loaded.refreshing);
  return (
    <div className="mx-auto flex w-full max-w-5xl flex-col gap-4 px-3 py-4 md:p-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h1 className="text-lg font-semibold">Efficiency</h1>
        <div className="flex flex-wrap items-center gap-2">
          <ButtonGroup label="Window" options={WINDOWS} value={window} onChange={setWindow} />
          <Button type="button" variant="outline" size="sm" disabled={busy} onClick={reload}>
            <RefreshCw aria-hidden className={cn(busy && 'animate-spin')} />Refresh
          </Button>
        </div>
      </div>
      {loaded.status === 'loading' && <Loading />}
      {loaded.status === 'failed' && (
        <Said alert>
          <span>{`The efficiency report could not be read: ${loaded.error}`}</span>
          <Button type="button" variant="outline" size="sm" onClick={reload}>Retry</Button>
        </Said>
      )}
      {loaded.status === 'ready' && <ReportView projectId={projectId} report={loaded.report} refreshing={loaded.refreshing} window={window} onShowLonger={() => setWindow('30d')} />}
    </div>
  );
}

function Loading() {
  return (
    <p role="status" className="flex items-center gap-2 py-4 text-sm text-muted-foreground">
      <RelayLoader className="size-4" />Reading the efficiency report…
    </p>
  );
}

function Said({ alert = false, children }: { readonly alert?: boolean; readonly children: ReactNode }) {
  return (
    <div role={alert ? 'alert' : 'status'} className={cn('flex flex-wrap items-center gap-3 py-4 text-sm', alert ? 'text-destructive' : 'text-muted-foreground')}>
      {children}
    </div>
  );
}

// Uncosted turns (unpriced models, Lead chat), cache stats and recorded wait time are all real activity, so each counts.
const isEmpty = (report: Report): boolean => {
  const { spend } = report;
  return report.rows.length === 0 && report.checkStats.length === 0 && report.releases.length === 0 && report.failures.length === 0
    && report.verdicts.length === 0 && report.cacheByModel.length === 0 && (report.suggestions ?? []).length === 0
    && spend.totalCostUsd === 0 && spend.uncostedTurns === 0 && spend.categories.length === 0 && spend.phases.length === 0
    && Object.values(report.timeSplit).every((ms) => ms === 0);
};

/** Where the drill-down stands: a release's slices, then (from it) one slice's waterfall; closing either returns to the overview. */
interface Drill {
  readonly releaseId: string | null;
  readonly sliceId: SliceId | null;
}
const CLOSED: Drill = { releaseId: null, sliceId: null };

function ReportView({ projectId, report, refreshing, window, onShowLonger }: {
  readonly projectId: string;
  readonly report: Report;
  readonly refreshing: boolean;
  readonly window: Window;
  readonly onShowLonger: () => void;
}) {
  const [drill, setDrill] = useState<Drill>(CLOSED);
  if (isEmpty(report)) {
    return (
      <Said>
        <span>Nothing ran in this window yet: releases, spend, step comparisons and check telemetry appear once work does.</span>
        {window !== '30d' && window !== '90d' && <Button type="button" variant="outline" size="sm" onClick={onShowLonger}>Show 30 days</Button>}
      </Said>
    );
  }
  return (
    <div aria-busy={refreshing} className={cn('flex flex-col gap-4 transition-opacity', refreshing && 'opacity-60')}>
      <ReleaseTrendsSection report={report} onSelectRelease={(releaseId) => setDrill({ releaseId, sliceId: null })} />
      <BreakdownSection spend={report.spend} timeSplit={report.timeSplit} />
      <DiagnosticsSection failures={report.failures} verdicts={report.verdicts} cacheByModel={report.cacheByModel} />
      <StepComparisonSection rows={report.rows} />
      <Checks stats={report.checkStats} />
      <Recommendations suggestions={report.suggestions ?? []} />
      <ReleaseDrilldownSheet
        projectId={projectId}
        releaseId={drill.sliceId === null ? drill.releaseId : null}
        onClose={() => setDrill(CLOSED)}
        onSelectSlice={(sliceId) => setDrill((now) => ({ ...now, sliceId }))}
      />
      <SliceWaterfallSheet
        projectId={projectId}
        sliceId={drill.sliceId}
        onBack={() => setDrill((now) => ({ ...now, sliceId: null }))}
        onClose={() => setDrill(CLOSED)}
      />
    </div>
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

const CHECK_HEAD = ['Command', 'Phase', 'Runs', 'Passed', 'Failed', 'Timed out', 'Duration', 'Max', 'Lease wait', 'CPU budget', 'Parallelism', 'Peak RSS', 'Peak procs'];
const Cell = ({ children }: { readonly children: ReactNode }) => <td className="border-t px-3 py-2 whitespace-nowrap first:pl-3.5 sm:first:pl-5">{children}</td>;

/** Each check command's runs, outcomes and resource telemetry, one row per phase: merge retests are told apart from initial runs and baselines. */
function Checks({ stats }: { readonly stats: readonly CheckStat[] }) {
  return (
    <Section title="Check telemetry" empty={stats.length === 0 ? 'No check runs in this window.' : null}>
      <div className="overflow-x-auto border-t">
        <table aria-label="Check telemetry" className="w-full border-collapse text-left text-xs">
          <thead>
            <tr className="text-muted-foreground">
              {CHECK_HEAD.map((cell) => <th key={cell} scope="col" className="px-3 py-2 font-medium whitespace-nowrap first:pl-3.5 sm:first:pl-5">{cell}</th>)}
            </tr>
          </thead>
          <tbody className="font-mono tabular-nums">{stats.map((stat) => <CheckRow key={`${stat.command}/${stat.phase}`} stat={stat} />)}</tbody>
        </table>
      </div>
    </Section>
  );
}

function CheckRow({ stat }: { readonly stat: CheckStat }) {
  return (
    <tr>
      <Cell>{stat.command}</Cell>
      <Cell><Badge variant="outline" size="xs" className="font-sans">{checkRunPhaseLabel(stat.phase)}</Badge></Cell>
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
    </tr>
  );
}
