import { isId, type RpcOutput, type SliceId } from '@relay-v3/contract';
import { useCallback, useEffect, useState, type ReactNode } from 'react';
import { BreakdownSection } from '../components/efficiency/BreakdownSection';
import { CheckTelemetry } from '../components/efficiency/CheckTelemetry';
import { DiagnosticsSection } from '../components/efficiency/DiagnosticsSection';
import { KpiStrip, KpiStripSkeleton } from '../components/efficiency/KpiStrip';
import { Recommendations } from '../components/efficiency/Recommendations';
import { ReleaseDrilldownSheet } from '../components/efficiency/ReleaseDrilldownSheet';
import { ReleaseTrendsSection } from '../components/efficiency/ReleaseTrendsSection';
import { SliceWaterfallSheet } from '../components/efficiency/SliceWaterfallSheet';
import { StepComparisonSection } from '../components/efficiency/StepComparisonSection';
import { Button, ButtonGroup, IconButton } from '../components/relay/Button';
import { Skeleton } from '../components/relay/Extras';
import { EmptyState, FlatGroup, FlatList, FlatListRow } from '../components/relay/Panel';
import { SegmentedControl } from '../components/relay/SegmentedControl';
import { PageHeader } from '../components/relay/Shell';
import { Tabs } from '../components/relay/Tabs';
import { Page } from '../components/relay/Templates';
import { navigate, projectHref, useLocation } from '../layouts/nav';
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
  { value: '1d', label: '24h' },
  { value: '7d', label: '7d' },
  { value: '30d', label: '30d' },
  { value: '90d', label: '90d' },
];
const DESKTOP_TABS: readonly { readonly value: Tab; readonly label: string }[] = [
  { value: 'releases', label: 'Releases' },
  { value: 'spend', label: 'Spend & Time' },
  { value: 'quality', label: 'Quality & Models' },
];
const PHONE_TABS: readonly { readonly value: Tab; readonly label: string }[] = [
  { value: 'releases', label: 'Releases' },
  { value: 'spend', label: 'Spend' },
  { value: 'quality', label: 'Quality' },
];
const WINDOW_DAYS: Readonly<Record<Window, number>> = { '1d': 1, '7d': 7, '30d': 30, '90d': 90 };
const SECTION_STACK = 'flex flex-col gap-4 tabular-nums';

/** The option a header control's string names; nothing for one the control does not offer. */
const choose = <T extends string>(options: readonly { readonly value: T }[], set: (value: T) => void) => (next: string) => {
  const found = options.find((option) => option.value === next);
  if (found !== undefined) set(found.value);
};

/**
 * Efficiency (`#/efficiency`): the project's `efficiency.report` over a chosen window, with URL-backed `?release=<id>`
 * and `&slice=<id>` drill-downs rendered inline with `DetailHeader` on desktop and pushed `'←'` `DrillPage` views on
 * mobile without re-fetching `efficiency.report`. Pull-based: read on open, on a window change and on Refresh.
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

function useDrillParams() {
  const params = useLocation().params;
  const rawRelease = params.get('release');
  const releaseId = rawRelease !== null && rawRelease !== '' ? rawRelease : null;
  const rawSlice = params.get('slice');
  const sliceId: SliceId | null = rawSlice !== null && isId('slice', rawSlice) ? rawSlice : null;
  return { releaseId, sliceId };
}

function DrillView({ projectId, loaded, phone, releaseId, sliceId, refresh }: {
  readonly projectId: string;
  readonly loaded: Loaded;
  readonly phone: boolean;
  readonly releaseId: string | null;
  readonly sliceId: SliceId | null;
  readonly refresh: ReactNode;
}) {
  const releaseSummary = loaded.status === 'ready' && releaseId !== null
    ? loaded.report.releases.find((release) => release.releaseId === releaseId)
    : undefined;
  const releaseLabel = releaseSummary?.version ?? releaseSummary?.title ?? 'Release';
  const overviewHref = projectHref(projectId, 'efficiency');
  const releaseHref = releaseId !== null ? projectHref(projectId, 'efficiency', { release: releaseId }) : overviewHref;
  return (
    <>
      {!phone && <PageHeader title="Efficiency" actions={refresh} />}
      {sliceId !== null ? (
        <SliceWaterfallSheet
          projectId={projectId}
          sliceId={sliceId}
          backLabel={releaseLabel}
          backHref={releaseHref}
          phone={phone}
          onBack={() => navigate(releaseHref)}
        />
      ) : (
        <ReleaseDrilldownSheet
          projectId={projectId}
          releaseId={releaseId!}
          releaseSummary={releaseSummary}
          phone={phone}
          backHref={overviewHref}
          onBack={() => navigate(overviewHref)}
          onSelectSlice={(id) => navigate(projectHref(projectId, 'efficiency', { release: releaseId ?? undefined, slice: id }))}
        />
      )}
    </>
  );
}

function OverviewHeader({ phone, tab, onTab, window, onWindow, refresh }: {
  readonly phone: boolean;
  readonly tab: Tab;
  readonly onTab: (next: Tab) => void;
  readonly window: Window;
  readonly onWindow: (next: Window) => void;
  readonly refresh: ReactNode;
}) {
  const tabItems = phone ? PHONE_TABS : DESKTOP_TABS;
  const tabs = <Tabs variant={phone ? 'touch' : 'bar'} items={tabItems} value={tab} onValueChange={choose(tabItems, onTab)} />;
  const range = <SegmentedControl size="sm" block={phone} aria-label="Window" items={WINDOWS} value={window} onValueChange={choose(WINDOWS, onWindow)} />;
  if (phone) {
    return (
      <>
        <PageHeader title="Efficiency" actions={refresh} />
        <div className="flex shrink-0 flex-col gap-2 border-b border-hairline px-4 py-3 [&_[data-slot=tabs-list]]:flex [&_[data-slot=tabs-list]]:w-full [&_[role=tab]]:flex-1">
          {tabs}
          {range}
        </div>
      </>
    );
  }
  return <PageHeader title="Efficiency" tabs={tabs} actions={<ButtonGroup>{range}{refresh}</ButtonGroup>} />;
}

function ProjectEfficiency({ projectId }: { readonly projectId: string }) {
  const [window, setWindow] = useState<Window>('30d');
  const { loaded, reload } = useReport(projectId, window);
  const [tab, setTab] = useState<Tab>('releases');
  const phone = useMediaQuery(BELOW_MD);
  const { releaseId, sliceId } = useDrillParams();
  const refresh = <IconButton icon="refresh-cw" label="Refresh" variant="outline" size="md" disabled={loaded.status === 'loading'} onClick={reload} />;

  if (releaseId !== null || sliceId !== null) {
    return <DrillView projectId={projectId} loaded={loaded} phone={phone} releaseId={releaseId} sliceId={sliceId} refresh={refresh} />;
  }
  return (
    <>
      <OverviewHeader phone={phone} tab={tab} onTab={setTab} window={window} onWindow={setWindow} refresh={refresh} />
      <Page gap={4}>
        {/* Reserve the cost badge and wrapped uncosted-turn note even while the period loads. */}
        {loaded.status !== 'failed' && (
          <section
            aria-label="Key metrics"
            aria-busy={loaded.status === 'loading'}
            className="shrink-0 @container @max-3xl:[&>.grid]:grid-cols-2 [&_.caption]:min-h-16 @4xl:[&_.caption]:min-h-12"
          >
            {loaded.status === 'loading' ? <KpiStripSkeleton /> : <KpiStrip report={loaded.report} />}
          </section>
        )}
        {loaded.status === 'loading' && <Loading />}
        {loaded.status === 'failed' && (
          <EmptyState
            tone="error"
            icon="circle-alert"
            title="Couldn't read the efficiency report"
            description={loaded.error}
            action={<Button variant="primary" onClick={reload}>Try again</Button>}
          />
        )}
        {loaded.status === 'ready' && (
          <ReportView
            projectId={projectId}
            report={loaded.report}
            tab={tab}
            window={window}
            onShowLonger={() => setWindow('30d')}
            onSelectRelease={(id) => navigate(projectHref(projectId, 'efficiency', { release: id }))}
          />
        )}
      </Page>
    </>
  );
}

/** Layout-stable outline matching the chart card and FlatGroup rows while the report is read. */
function Loading() {
  return (
    <div aria-busy="true" className={SECTION_STACK}>
      <span role="status" className="sr-only">Reading the efficiency report…</span>
      <div className="flex flex-col gap-3 rounded-lg border border-edge bg-card p-4">
        <Skeleton className="h-3.5 w-32" />
        <Skeleton className="h-36 w-full md:h-44" />
      </div>
      <FlatGroup label="Releases" className="max-md:-mx-4">
        <FlatList>
          {[0, 1, 2].map((index) => (
            <FlatListRow key={index} className="before:left-15 md:before:left-14">
              <div className="flex min-h-14 items-center gap-3 px-4 py-2 md:min-h-11 md:px-3">
                <Skeleton className="size-8 shrink-0 rounded-md" />
                <div className="flex min-w-0 flex-1 flex-col gap-1.5">
                  <Skeleton className="h-3.5 w-3/5" />
                  <Skeleton className="h-2.5 w-2/5 md:hidden" />
                </div>
                <Skeleton className="hidden h-3 w-36 md:block" />
              </div>
            </FlatListRow>
          ))}
        </FlatList>
      </FlatGroup>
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

function ReportView({ projectId, report, tab, window, onShowLonger, onSelectRelease }: {
  readonly projectId: string;
  readonly report: Report;
  readonly tab: Tab;
  readonly window: Window;
  readonly onShowLonger: () => void;
  readonly onSelectRelease: (releaseId: string) => void;
}) {
  if (isEmpty(report)) {
    return (
      <EmptyState
        role="status"
        size="panel"
        icon="gauge"
        title="Nothing ran in this window yet"
        description="Releases, spend, step comparisons and check telemetry appear once work does."
        action={window !== '30d' && window !== '90d' ? <Button onClick={onShowLonger}>Show 30 days</Button> : undefined}
      />
    );
  }
  return (
    <div role="tabpanel" aria-label={DESKTOP_TABS.find((option) => option.value === tab)?.label} className={SECTION_STACK}>
      {tab === 'releases' && <ReleaseTrendsSection report={report} onSelectRelease={onSelectRelease} />}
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
  );
}
