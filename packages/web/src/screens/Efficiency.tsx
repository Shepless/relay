import { isId, type RpcOutput, type SliceId } from '@relay-v3/contract';
import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { cn } from '../ui/cn';
import { BELOW_MD, useMediaQuery } from '../ui/use-media-query';
import { BreakdownSection, ParallelismSkeleton } from '../components/efficiency/BreakdownSection';
import { CheckHealth } from '../components/efficiency/CheckHealth';
import { CheckTelemetry } from '../components/efficiency/CheckTelemetry';
import { KpiStrip, KpiStripSkeleton } from '../components/efficiency/KpiStrip';
import { ModelFrontierSection } from '../components/efficiency/ModelFrontierSection';
import { Recommendations } from '../components/efficiency/Recommendations';
import { ReleaseDrilldownSheet } from '../components/efficiency/ReleaseDrilldownSheet';
import { ReleaseTrendsSection } from '../components/efficiency/ReleaseTrendsSection';
import { SliceWaterfallSheet } from '../components/efficiency/SliceWaterfallSheet';
import { Button, ButtonGroup, IconButton } from '../components/relay/Button';
import { Skeleton } from '../components/relay/Extras';
import { EmptyState } from '../components/relay/Panel';
import { SegmentedControl } from '../components/relay/SegmentedControl';
import { PageHeader } from '../components/relay/Shell';
import { Page } from '../components/relay/Templates';
import { navigate, projectHref, useLocation } from '../layouts/nav';
import { messageOf } from '../transport/error';
import { useTransport } from '../transport/react';

type Report = RpcOutput<'efficiency.report'>;
type Window = '1d' | '7d' | '30d' | '90d';
type SectionId = 'overview' | 'models' | 'time' | 'releases';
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
const SECTIONS: readonly { readonly id: SectionId; readonly desktop: string; readonly mobile: string }[] = [
  { id: 'overview', desktop: 'Overview', mobile: 'Overview' },
  { id: 'models', desktop: 'Models & quality', mobile: 'Models' },
  { id: 'time', desktop: 'Time & money', mobile: 'Spend' },
  { id: 'releases', desktop: 'Releases', mobile: 'Releases' },
];
const WINDOW_DAYS: Readonly<Record<Window, number>> = { '1d': 1, '7d': 7, '30d': 30, '90d': 90 };
const BELOW_SM = '(max-width: 639.98px)';
const anchorId = (id: SectionId): string => `eff-${id}`;

const choose = <T extends string>(options: readonly { readonly value: T }[], set: (value: T) => void) => (next: string) => {
  const found = options.find((option) => option.value === next);
  if (found !== undefined) set(found.value);
};

/**
 * Efficiency (`#/p/<id>/efficiency`): single scrolling frameless editorial analytics page with section jump links,
 * fused Time & money / Check suite health / Release efficiency bar-tables, and URL-backed `?release=&slice=` drill
 * (2-pane costliest-first slice rail + waterfall on desktop, pushed `'←'` `DrillPage` views on mobile).
 */
export function Efficiency({ projectId }: { readonly projectId: string }) {
  return <ProjectEfficiency key={projectId} projectId={projectId} />;
}

/**
 * Reads `efficiency.report` over the chosen window (again on window change or Refresh); only the latest answer is kept.
 * Every read resets to `loading` so stale figures are never shown.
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

  if (!phone && releaseId !== null) {
    return (
      <>
        <PageHeader title="Efficiency" actions={refresh} />
        <ReleaseDrilldownSheet
          projectId={projectId}
          releaseId={releaseId}
          releaseSummary={releaseSummary}
          selectedSliceId={sliceId}
          phone={false}
          backHref={overviewHref}
          onBack={() => navigate(overviewHref)}
          onSelectSlice={(id) => navigate(projectHref(projectId, 'efficiency', { release: releaseId, slice: id }))}
        />
      </>
    );
  }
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

function SectionJumpNav({ compact, active, onJump }: {
  readonly compact: boolean;
  readonly active: SectionId;
  readonly onJump: (id: SectionId) => void;
}) {
  return (
    <nav aria-label="Sections" className="flex shrink-0 items-center gap-3.5 overflow-x-auto border-b border-edge px-4 scrollbar-none sm:gap-5 md:px-6">
      {SECTIONS.map((section) => {
        const isCurrent = section.id === active;
        return (
          <button
            key={section.id}
            type="button"
            aria-current={isCurrent ? 'true' : undefined}
            onClick={() => onJump(section.id)}
            className={cn(
              'cursor-pointer whitespace-nowrap py-2.5 text-[13px] outline-none transition-colors focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-primary',
              isCurrent
                ? 'font-medium text-foreground shadow-[inset_0_-2px_0_var(--primary)]'
                : 'text-muted-foreground hover:text-foreground',
            )}
          >
            {compact ? section.mobile : section.desktop}
          </button>
        );
      })}
    </nav>
  );
}

function OverviewHeader({ phone, compact, window, onWindow, refresh, activeSection, onJump }: {
  readonly phone: boolean;
  readonly compact: boolean;
  readonly window: Window;
  readonly onWindow: (next: Window) => void;
  readonly refresh: ReactNode;
  readonly activeSection: SectionId;
  readonly onJump: (id: SectionId) => void;
}) {
  const range = <SegmentedControl size="sm" block={phone} aria-label="Window" items={WINDOWS} value={window} onValueChange={choose(WINDOWS, onWindow)} />;
  return (
    <>
      {phone ? (
        <>
          <PageHeader title="Efficiency" actions={refresh} />
          <div className="shrink-0 px-4 pt-2 pb-1">{range}</div>
        </>
      ) : (
        <PageHeader title="Efficiency" actions={<ButtonGroup>{range}{refresh}</ButtonGroup>} />
      )}
      <SectionJumpNav compact={compact} active={activeSection} onJump={onJump} />
    </>
  );
}

function ProjectEfficiency({ projectId }: { readonly projectId: string }) {
  const [window, setWindow] = useState<Window>('30d');
  const { loaded, reload } = useReport(projectId, window);
  const [activeSection, setActiveSection] = useState<SectionId>('overview');
  const phone = useMediaQuery(BELOW_MD);
  const compact = useMediaQuery(BELOW_SM);
  const { releaseId, sliceId } = useDrillParams();
  const scrollingRef = useRef(false);
  const refresh = <IconButton icon="refresh-cw" label="Refresh" variant="outline" size="md" disabled={loaded.status === 'loading'} onClick={reload} />;

  const handleJump = useCallback((id: SectionId) => {
    setActiveSection(id);
    scrollingRef.current = true;
    const target = document.getElementById(anchorId(id));
    if (target && typeof target.scrollIntoView === 'function') {
      target.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }
    globalThis.setTimeout(() => { scrollingRef.current = false; }, 400);
  }, []);

  useEffect(() => {
    if (loaded.status !== 'ready' || typeof IntersectionObserver === 'undefined') return;
    const nodes = SECTIONS.map((s) => document.getElementById(anchorId(s.id))).filter((el): el is HTMLElement => el !== null);
    if (nodes.length === 0) return;
    const observer = new IntersectionObserver(
      (entries) => {
        if (scrollingRef.current) return;
        const visible = entries.filter((e) => e.isIntersecting).sort((a, b) => a.boundingClientRect.top - b.boundingClientRect.top);
        const topId = visible[0]?.target.id.replace(/^eff-/, '') as SectionId | undefined;
        if (topId !== undefined && SECTIONS.some((s) => s.id === topId)) setActiveSection(topId);
      },
      { rootMargin: '-15% 0px -65% 0px', threshold: 0 },
    );
    for (const node of nodes) observer.observe(node);
    return () => observer.disconnect();
  }, [loaded]);

  if (releaseId !== null || sliceId !== null) {
    return <DrillView projectId={projectId} loaded={loaded} phone={phone} releaseId={releaseId} sliceId={sliceId} refresh={refresh} />;
  }

  const empty = loaded.status === 'ready' && isEmpty(loaded.report);

  return (
    <>
      <OverviewHeader
        phone={phone}
        compact={compact}
        window={window}
        onWindow={setWindow}
        refresh={refresh}
        activeSection={activeSection}
        onJump={handleJump}
      />
      <Page gap={6}>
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
        {empty && (
          <EmptyState
            role="status"
            size="panel"
            icon="gauge"
            title="Nothing ran in this window yet"
            description="Releases, spend, step comparisons and check telemetry appear once work does."
            action={window !== '30d' && window !== '90d' ? <Button onClick={() => setWindow('30d')}>Show 30 days</Button> : undefined}
          />
        )}
        {loaded.status === 'ready' && !empty && (
          <EditorialReport
            projectId={projectId}
            report={loaded.report}
            onSelectRelease={(id) => navigate(projectHref(projectId, 'efficiency', { release: id }))}
          />
        )}
      </Page>
    </>
  );
}

/** Frameless layout-stable shimmer matching the KPI strip and editorial bar-tables while loading. */
function Loading() {
  return (
    <div aria-busy="true" className="flex flex-col gap-6 tabular-nums">
      <span role="status" className="sr-only">Reading the efficiency report…</span>
      <section aria-label="Key metrics" aria-busy="true" className="shrink-0 border-b border-edge">
        <KpiStripSkeleton />
      </section>
      <div className="flex flex-col gap-3">
        <Skeleton className="h-5 w-48" />
        <Skeleton className="h-3.5 w-3/5" />
        {[0, 1, 2, 3].map((index) => (
          <div key={index} className="flex items-center gap-4 border-b border-edge py-3">
            <Skeleton className="h-3.5 w-36 shrink-0" />
            <Skeleton className="h-3.5 flex-1 rounded-[3px]" />
            <Skeleton className="h-3.5 w-14 shrink-0" />
          </div>
        ))}
      </div>
      <ParallelismSkeleton />
    </div>
  );
}

const isEmpty = (report: Report): boolean => {
  const { spend } = report;
  const { parallelism, ...times } = report.timeSplit;
  return [
    report.rows.length,
    report.checkStats.length,
    ...Object.values(report.checkHealth).map((found) => found?.length ?? 0),
    report.releases.length,
    report.failures.length,
    report.verdicts.length,
    report.cacheByModel.length,
    (report.suggestions ?? []).length,
    spend.totalCostUsd,
    spend.uncostedTurns,
    spend.categories.length,
    spend.phases.length,
    ...Object.values(times),
    parallelism?.slicesBuilt ?? 0,
  ].every((value) => value === 0);
};

function EditorialReport({ projectId, report, onSelectRelease }: {
  readonly projectId: string;
  readonly report: Report;
  readonly onSelectRelease: (releaseId: string) => void;
}) {
  return (
    <div className="flex flex-col gap-8 pb-8 tabular-nums">
      <div id={anchorId('overview')} className="flex scroll-mt-4 flex-col gap-6">
        <section aria-label="Key metrics" className="shrink-0 border-b border-edge">
          <KpiStrip report={report} />
        </section>
        <Recommendations suggestions={report.suggestions ?? []} projectId={projectId} />
      </div>

      <div id={anchorId('models')} className="scroll-mt-4">
        <ModelFrontierSection rows={report.rows} />
      </div>

      <div id={anchorId('time')} className="scroll-mt-4">
        <BreakdownSection spend={report.spend} timeSplit={report.timeSplit} />
        <CheckTelemetry stats={report.checkStats} />
        <CheckHealth health={report.checkHealth} />
      </div>

      <div id={anchorId('releases')} className="scroll-mt-4">
        <ReleaseTrendsSection report={report} onSelectRelease={onSelectRelease} />
      </div>
    </div>
  );
}
