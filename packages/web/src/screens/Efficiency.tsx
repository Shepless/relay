import type { RpcOutput, SliceId } from '@relay-v3/contract';
import { useCallback, useEffect, useState } from 'react';
import { BreakdownSection } from '../components/efficiency/BreakdownSection';
import { CheckTelemetry } from '../components/efficiency/CheckTelemetry';
import { DiagnosticsSection } from '../components/efficiency/DiagnosticsSection';
import { KpiStrip, KpiStripSkeleton } from '../components/efficiency/KpiStrip';
import { Recommendations } from '../components/efficiency/Recommendations';
import { ReleaseDrilldownSheet } from '../components/efficiency/ReleaseDrilldownSheet';
import { ReleaseTrendsSection } from '../components/efficiency/ReleaseTrendsSection';
import { ReportNote } from '../components/efficiency/ReportNote';
import { SliceWaterfallSheet } from '../components/efficiency/SliceWaterfallSheet';
import { StepComparisonSection } from '../components/efficiency/StepComparisonSection';
import { Button, ButtonGroup, IconButton } from '../components/relay/Button';
import { Skeleton } from '../components/relay/Extras';
import { EmptyState, Panel } from '../components/relay/Panel';
import { SegmentedControl } from '../components/relay/SegmentedControl';
import { PageHeader } from '../components/relay/Shell';
import { Tabs } from '../components/relay/Tabs';
import { Page } from '../components/relay/Templates';
import { messageOf } from '../transport/error';
import { useTransport } from '../transport/react';
import { BELOW_MD, useMediaQuery } from '../ui/use-media-query';

type Report = RpcOutput<'efficiency.report'>;
type Window = '1d' | '7d' | '30d' | '90d';
type Tab = 'releases' | 'spend' | 'quality';
type Loaded =
  | { readonly status: 'loading' }
  | { readonly status: 'ready'; readonly report: Report; readonly window: Window }
  | { readonly status: 'failed'; readonly error: string };

const DAY_MS = 86_400_000;
const WINDOWS: readonly { readonly value: Window; readonly label: string }[] = [
  { value: '1d', label: '24 hours' },
  { value: '7d', label: '7 days' },
  { value: '30d', label: '30 days' },
  { value: '90d', label: '90 days' },
];
const TABS: readonly { readonly value: Tab; readonly label: string }[] = [
  { value: 'releases', label: 'Releases' },
  { value: 'spend', label: 'Spend & Time' },
  { value: 'quality', label: 'Quality & Models' },
];
const WINDOW_DAYS: Readonly<Record<Window, number>> = { '1d': 1, '7d': 7, '30d': 30, '90d': 90 };

/** The option a header control's string names; nothing for one the control does not offer. */
const choose = <T extends string>(options: readonly { readonly value: T }[], set: (value: T) => void) => (next: string) => {
  const found = options.find((option) => option.value === next);
  if (found !== undefined) set(found.value);
};

/**
 * Efficiency (`#/efficiency`): the project's `efficiency.report` over a chosen window, the same report the Lead's
 * tool reads: releases and what they cost, where spend and time went, failure and cache diagnostics, how each model
 * ranks on each workflow step, how each check ran, and the advisor's deterministic suggestions. Pull-based: read on
 * open, on a window change and on Refresh, never on a timer.
 */
export function Efficiency({ projectId }: { readonly projectId: string }) {
  return <ProjectEfficiency key={projectId} projectId={projectId} />;
}

/**
 * The report over the window, read again when the window changes or `reload` is called; only the latest read's answer
 * is shown. Every read, a reload included, goes back to `loading` (drawn as an outline), so no read shows older figures.
 */
function useReport(projectId: string, window: Window) {
  const socket = useTransport();
  const [attempt, setAttempt] = useState(0);
  const [loaded, setLoaded] = useState<Loaded>({ status: 'loading' });
  useEffect(() => {
    let live = true;
    setLoaded({ status: 'loading' });
    const until = Date.now();
    socket.call('efficiency.report', { since: until - WINDOW_DAYS[window] * DAY_MS, until }, projectId).then(
      (report) => live && setLoaded({ status: 'ready', report, window }),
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
  const [tab, setTab] = useState<Tab>('releases');
  const phone = useMediaQuery(BELOW_MD);
  const tabs = <Tabs variant={phone ? 'equal' : 'bar'} items={TABS} value={tab} onValueChange={choose(TABS, setTab)} />;
  const range = <SegmentedControl size={phone ? 'touch' : 'sm'} aria-label="Window" items={WINDOWS} value={window} onValueChange={choose(WINDOWS, setWindow)} />;
  const refresh = <IconButton icon="refresh-cw" label="Refresh" variant="outline" size={phone ? 'touch' : 'md'} disabled={loaded.status === 'loading'} onClick={reload} />;
  return (
    <>
      {phone ? (
        <>
          <PageHeader title="Efficiency" actions={refresh} />
          {tabs}
        </>
      ) : <PageHeader title="Efficiency" tabs={tabs} actions={<ButtonGroup>{range}{refresh}</ButtonGroup>} />}
      <Page gap={4}>
        {phone && range}
        {/* Reserve the cost badge and wrapped uncosted-turn note even while the period loads. */}
        {loaded.status !== 'failed' && (
          <section aria-label="Key metrics" aria-busy={loaded.status === 'loading'}
            className="shrink-0 @container @max-3xl:[&>.grid]:grid-cols-2 [&_.caption]:min-h-16 @4xl:[&_.caption]:min-h-12 [&_.shimmer]:max-w-full">
            {loaded.status === 'loading' ? <KpiStripSkeleton /> : <KpiStrip report={loaded.report} />}
          </section>
        )}
        {loaded.status === 'loading' && <Loading />}
        {loaded.status === 'failed' && <Panel tone="failed"><ReportNote onRetry={reload}>{`The efficiency report could not be read: ${loaded.error}`}</ReportNote></Panel>}
        {loaded.status === 'ready' && <ReportView projectId={projectId} report={loaded.report} tab={tab} window={window} onShowLonger={() => setWindow('30d')} />}
      </Page>
    </>
  );
}

const PANEL_STACK = 'flex flex-col gap-4 tabular-nums [&_[data-slot=panel]]:border-0';

/** The screen's outline while the report is read: the panels below the figures. */
function Loading() {
  return (
    <div aria-busy="true" className={PANEL_STACK}>
      <span role="status" className="sr-only">Reading the efficiency report…</span>
      {[0, 1].map((index) => (
        <Panel key={index} title={<Skeleton className="h-4 w-40" />}>
          <div className="p-4"><Skeleton className="h-60 w-full" /></div>
        </Panel>
      ))}
    </div>
  );
}

// Uncosted turns (unpriced models, Lead chat), cache stats and recorded wait time are all real activity, so each counts.
const isEmpty = (report: Report): boolean => {
  const { spend } = report;
  return [
    report.rows.length,
    report.checkStats.length,
    report.releases.length,
    report.failures.length,
    report.verdicts.length,
    report.cacheByModel.length,
    (report.suggestions ?? []).length,
    spend.totalCostUsd,
    spend.uncostedTurns,
    spend.categories.length,
    spend.phases.length,
    ...Object.values(report.timeSplit),
  ].every((value) => value === 0);
};

/** Where the drill-down stands: a release's slices, then (from it) one slice's waterfall; closing either returns to the overview. */
interface Drill {
  readonly releaseId: string | null;
  readonly sliceId: SliceId | null;
}
const CLOSED: Drill = { releaseId: null, sliceId: null };

function ReportView({ projectId, report, tab, window, onShowLonger }: {
  readonly projectId: string;
  readonly report: Report;
  readonly tab: Tab;
  readonly window: Window;
  readonly onShowLonger: () => void;
}) {
  const [drill, setDrill] = useState<Drill>(CLOSED);
  if (isEmpty(report)) {
    return (
      <EmptyState
        role="status"
        size="page"
        icon="gauge"
        title="Nothing ran in this window yet"
        description="Releases, spend, step comparisons and check telemetry appear once work does."
        action={window !== '30d' && window !== '90d' ? <Button onClick={onShowLonger}>Show 30 days</Button> : undefined}
      />
    );
  }
  return (
    <>
      <div role="tabpanel" aria-label={TABS.find((option) => option.value === tab)?.label} className={PANEL_STACK}>
        {tab === 'releases' && <ReleaseTrendsSection report={report} onSelectRelease={(releaseId) => setDrill({ releaseId, sliceId: null })} />}
        {tab === 'spend' && (
          <>
            <BreakdownSection spend={report.spend} timeSplit={report.timeSplit} />
            <CheckTelemetry stats={report.checkStats} />
          </>
        )}
        {tab === 'quality' && (
          <>
            <DiagnosticsSection failures={report.failures} verdicts={report.verdicts} cacheByModel={report.cacheByModel} />
            <StepComparisonSection rows={report.rows} />
            <Recommendations suggestions={report.suggestions ?? []} projectId={projectId} />
          </>
        )}
      </div>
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
    </>
  );
}
