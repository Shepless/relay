import type { RpcOutput } from '@relay-v3/contract';
import { useMemo, useState } from 'react';
import { followLink, settingsOverlayHref, useLocation } from '../../layouts/nav';
import { Skeleton } from '../relay/Extras';
import { SegmentedControl } from '../relay/SegmentedControl';
import { costText } from './CostSourceBadge';
import { EditorialBar, EditorialBarHeader, EditorialBarRow, hatchStyle, niceAxisMax, type BarSegment } from './EditorialBarRow';
import { clockSpan, DASH, dollars } from './format';
import { EditorialKpi } from './KpiStrip';

type Report = RpcOutput<'efficiency.report'>;
type Spend = Report['spend'];
type PhaseRow = Spend['phases'][number];
type TimeSplit = Report['timeSplit'];
type Measure = 'time' | 'cost';

const MEASURE_ITEMS: readonly { readonly value: Measure; readonly label: string }[] = [
  { value: 'time', label: 'Time' },
  { value: 'cost', label: 'Cost' },
];
const PHASES_GRID = 'sm:grid-cols-[minmax(0,200px)_minmax(120px,1fr)_84px_84px_60px]';

const chooseMeasure = (next: string, set: (value: Measure) => void) => {
  if (next === 'time' || next === 'cost') set(next);
};

interface FusedPhaseItem {
  readonly key: string;
  readonly label: string;
  readonly subtitle?: string | undefined;
  readonly solidMs: number;
  readonly taxMs: number;
  readonly totalMs: number;
  readonly costUsd: number | null;
  readonly estimated: boolean;
  readonly taxCost: boolean;
}

const formatCost = (item: FusedPhaseItem): string => {
  if (item.costUsd === null) return DASH;
  const text = dollars(item.costUsd);
  return item.estimated ? `~${text}` : text;
};

const formatShare = (costUsd: number | null, totalCostUsd: number): string => {
  if (costUsd === null || totalCostUsd <= 0 || costUsd <= 0) return DASH;
  const pct = (costUsd / totalCostUsd) * 100;
  return pct < 1 ? '<1%' : `${Math.round(pct)}%`;
};

const formatTick = (value: number, measure: Measure): string => {
  if (value === 0) return measure === 'cost' ? '$0' : '0';
  if (measure === 'time') return clockSpan(value);
  return dollars(value).replace(/\.00$/, '');
};

function phaseEntry(byPhase: ReadonlyMap<PhaseRow['phase'], PhaseRow>, phase: PhaseRow['phase']) {
  const row = byPhase.get(phase);
  return {
    activeMs: row?.activeMs ?? 0,
    costUsd: row !== undefined && row.costSource !== 'unknown' ? row.costUsd : null,
    estimated: row !== undefined && (row.costSource === 'estimated' || row.costSource === 'mixed'),
    present: row !== undefined && (row.dispatches > 0 || row.costUsd > 0 || row.activeMs > 0),
  };
}

function leadChatFallback(spend: Spend, key: PhaseRow['phase']) {
  const cat = key === 'lead_chat' ? spend.categories.find((c) => c.category === 'lead_chat') : undefined;
  if (cat === undefined) return { present: false, activeMs: 0, costUsd: null, estimated: false };
  return {
    present: cat.turns > 0 || cat.costUsd > 0 || cat.activeMs > 0,
    activeMs: cat.activeMs,
    costUsd: cat.costSource === 'unknown' ? null : cat.costUsd,
    estimated: cat.costSource === 'estimated' || cat.costSource === 'mixed',
  };
}

function simplePhaseItem(
  spend: Spend,
  byPhase: ReadonlyMap<PhaseRow['phase'], PhaseRow>,
  key: PhaseRow['phase'],
  label: string,
  taxCost = false,
): FusedPhaseItem | null {
  const p = phaseEntry(byPhase, key);
  const fb = leadChatFallback(spend, key);
  if (!p.present && !fb.present) return null;
  const activeMs = p.activeMs > 0 ? p.activeMs : fb.activeMs;
  return {
    key,
    label,
    solidMs: taxCost ? 0 : activeMs,
    taxMs: taxCost ? activeMs : 0,
    totalMs: activeMs,
    costUsd: p.costUsd ?? fb.costUsd,
    estimated: p.estimated || fb.estimated,
    taxCost,
  };
}

function checksPhaseItem(byPhase: ReadonlyMap<PhaseRow['phase'], PhaseRow>, timeSplit: TimeSplit): FusedPhaseItem | null {
  const initialMs = timeSplit.initialCheckMs + timeSplit.baselineCheckMs;
  const retestMs = timeSplit.mergeRetestMs;
  const checksTotalMs = initialMs + retestMs;
  const testPhase = phaseEntry(byPhase, 'test');
  if (checksTotalMs <= 0 && !testPhase.present) return null;
  const parts = [
    timeSplit.initialCheckMs > 0 ? 'initial' : null,
    timeSplit.mergeRetestMs > 0 ? 'merge retest' : null,
    timeSplit.baselineCheckMs > 0 ? 'baseline' : null,
  ].filter((part): part is string => part !== null);
  return {
    key: 'checks',
    label: 'Checks',
    subtitle: parts.length > 0 ? parts.join(' · ') : undefined,
    solidMs: checksTotalMs > 0 ? initialMs : testPhase.activeMs,
    taxMs: retestMs,
    totalMs: checksTotalMs > 0 ? checksTotalMs : testPhase.activeMs,
    costUsd: testPhase.costUsd,
    estimated: testPhase.estimated,
    taxCost: false,
  };
}

function waitsPhaseItem(timeSplit: TimeSplit): FusedPhaseItem | null {
  const waitMs = timeSplit.checkLeaseWaitMs + timeSplit.queueWaitMs + timeSplit.holdWaitMs + timeSplit.llmWaitMs;
  if (waitMs <= 0) return null;
  const parts = [
    timeSplit.checkLeaseWaitMs > 0 ? 'lease' : null,
    timeSplit.queueWaitMs > 0 ? 'queue' : null,
    timeSplit.holdWaitMs > 0 ? 'hold' : null,
    timeSplit.llmWaitMs > 0 ? 'model wait' : null,
  ].filter((part): part is string => part !== null);
  return {
    key: 'waits',
    label: 'Lease, queue & hold waits',
    subtitle: parts.join(' · '),
    solidMs: 0,
    taxMs: waitMs,
    totalMs: waitMs,
    costUsd: null,
    estimated: false,
    taxCost: true,
  };
}

const SIMPLE_PHASES: readonly (readonly [PhaseRow['phase'], string, boolean?])[] = [
  ['build', 'Build'],
  ['lead_chat', 'Lead Chat'],
  ['repair', 'Repair', true],
  ['review', 'Review'],
  ['merge', 'Merge'],
  ['playbook', 'Playbooks'],
  ['release', 'Release'],
  ['worker', 'Workers'],
];

function buildPhaseRows(spend: Spend, timeSplit: TimeSplit): FusedPhaseItem[] {
  const byPhase = new Map(spend.phases.map((row) => [row.phase, row]));
  const items = SIMPLE_PHASES
    .map(([key, label, taxCost]) => simplePhaseItem(spend, byPhase, key, label, taxCost))
    .filter((item): item is FusedPhaseItem => item !== null);
  const checks = checksPhaseItem(byPhase, timeSplit);
  if (checks !== null) items.push(checks);
  const waits = waitsPhaseItem(timeSplit);
  if (waits !== null) items.push(waits);
  return items;
}

function segmentsOf(item: FusedPhaseItem, axisMax: number, measure: Measure): readonly BarSegment[] {
  if (axisMax <= 0) return [];
  if (measure === 'cost') {
    const cost = item.costUsd ?? 0;
    if (cost <= 0) return [];
    return [{ pct: (cost / axisMax) * 100, hatched: item.taxCost }];
  }
  const out: BarSegment[] = [];
  if (item.solidMs > 0) out.push({ pct: (item.solidMs / axisMax) * 100 });
  if (item.taxMs > 0) out.push({ pct: (item.taxMs / axisMax) * 100, hatched: true });
  return out;
}

function barLabelOf(item: FusedPhaseItem, measure: Measure): string {
  if (measure === 'cost') {
    return item.costUsd === null ? 'No cost recorded' : `${formatCost(item)}${item.taxCost ? ' rework' : ''}`;
  }
  const parts: string[] = [];
  if (item.solidMs > 0) parts.push(`${clockSpan(item.solidMs)} active`);
  if (item.taxMs > 0) parts.push(`${clockSpan(item.taxMs)} tax`);
  return parts.length > 0 ? parts.join(', ') : 'No time recorded';
}

type Parallelism = NonNullable<TimeSplit['parallelism']>;

/** Below this share of queue wait spent ready, slices are held back by each other rather than by the slot limit. */
const SLOT_BOUND_SHARE = 20;
const KPI_LABELS = ['Average at once', 'Peak at once', 'Queue wait'] as const;
const PARALLEL_GRID = 'grid grid-cols-2 gap-y-6 py-6 md:grid-cols-3';
/** The third figure takes its own row on phones. */
const kpiSpan = (index: number): string => (index === 2 ? 'col-span-2 md:col-span-1' : '');
const SLOT_FILL = 'color-mix(in srgb, var(--foreground) 24%, transparent)';

/**
 * The two waits as percentages summing to 100. A wait that happened never reads as 0%, nor the other as 100%: near the
 * ends the figure keeps one decimal, bounded to 0.1–99.9.
 */
function waitShares(depMs: number, readyMs: number): { readonly dep: number; readonly ready: number } {
  const total = depMs + readyMs;
  if (total <= 0) return { dep: 0, ready: 0 };
  const exact = (100 * depMs) / total;
  let dep = Math.round(exact);
  if (depMs > 0 && readyMs > 0 && (exact < 1 || exact > 99)) dep = Math.min(99.9, Math.max(0.1, Math.round(exact * 10) / 10));
  return { dep, ready: Math.round((100 - dep) * 10) / 10 };
}

function Diagnosis({ figures, readyShare }: { readonly figures: Parallelism; readonly readyShare: number }) {
  const location = useLocation();
  if (figures.depWaitMs + figures.readyWaitMs <= 0) return <>Slices never waited in the queue.</>;
  if (readyShare < SLOT_BOUND_SHARE) {
    return (
      <>
        Slices wait on each other, not on this host.{' '}
        <strong className="font-medium text-foreground">Wider milestones would help; more slots would not.</strong>
      </>
    );
  }
  return (
    <>
      {(figures.avgConcurrency ?? 0) >= 2 ? 'Slices often build side by side.' : 'Slices are often ready before a slot is.'}{' '}
      <strong className="font-medium text-foreground">{`About ${Math.round(readyShare)}% of the wait is for a free slot`}</strong>, which you can raise in{' '}
      <a className="text-foreground underline underline-offset-4" href={settingsOverlayHref(location, 'server', 'resources')} onClick={followLink}>Resources</a>.
    </>
  );
}

function WaitSplit({ figures, shares }: { readonly figures: Parallelism; readonly shares: ReturnType<typeof waitShares> }) {
  const both = figures.depWaitMs > 0 && figures.readyWaitMs > 0;
  // A sliver stays wide enough to see beside the other segment.
  const depWidth = both ? Math.min(98, Math.max(2, shares.dep)) : shares.dep;
  const rows = [
    { key: 'dep', title: 'Blocked by dependencies', note: 'Another slice had to merge first', ms: figures.depWaitMs, share: shares.dep, fill: undefined },
    { key: 'ready', title: 'Waiting for a build or test slot', note: 'Ready to go, but every slot was taken', ms: figures.readyWaitMs, share: shares.ready, fill: SLOT_FILL },
  ];
  return (
    <>
      <EditorialBar
        label={`Queue wait: ${shares.dep}% blocked by dependencies, ${shares.ready}% waiting for a build or test slot`}
        segments={[{ pct: depWidth }, { pct: 100 - depWidth, color: SLOT_FILL }]}
      />
      <ul className="m-0 mt-2 list-none p-0">
        {rows.map((row) => (
          <li key={row.key} className="grid grid-cols-[auto_minmax(0,1fr)_auto_auto] items-center gap-x-3 border-b border-edge py-2.5">
            <span aria-hidden="true" className="inline-block h-2 w-3.5 rounded-[2px]" style={{ backgroundColor: row.fill ?? 'color-mix(in srgb, var(--foreground) 58%, transparent)' }} />
            <span className="min-w-0">
              <span className="block text-[13px] leading-[18px] font-medium text-foreground">{row.title}</span>
              <span className="block text-xs leading-4 text-muted-foreground">{row.note}</span>
            </span>
            <span className="text-[13.5px] text-muted-foreground">{clockSpan(row.ms)}</span>
            <strong className="min-w-12 text-right text-[13.5px] font-semibold text-foreground">{`${row.share}%`}</strong>
          </li>
        ))}
      </ul>
    </>
  );
}

function ParallelismFigures({ figures }: { readonly figures: Parallelism }) {
  const shares = waitShares(figures.depWaitMs, figures.readyWaitMs);
  const solo = Math.round(figures.singleSlicePct ?? 0);
  const queueMs = figures.depWaitMs + figures.readyWaitMs;
  const kpis = [
    {
      value: `${(figures.avgConcurrency ?? 0).toFixed(1)}×`,
      sub: <span><strong className="font-medium text-foreground">{solo}%</strong> of build time had a single slice</span>,
      bar: [{ pct: solo, hatched: true }, { pct: 100 - solo }],
    },
    { value: figures.peakConcurrency, sub: 'Most slices building together' },
    { value: clockSpan(queueMs), sub: 'Added up over every slice' },
  ];
  return (
    <>
      <p className="mt-1 mb-0 text-[13.5px] text-muted-foreground"><Diagnosis figures={figures} readyShare={shares.ready} /></p>
      <div className={PARALLEL_GRID}>
        {kpis.map((kpi, index) => (
          <EditorialKpi key={KPI_LABELS[index]} index={index} label={KPI_LABELS[index]!} className={kpiSpan(index)} {...kpi} />
        ))}
      </div>
      {queueMs > 0 && <WaitSplit figures={figures} shares={shares} />}
    </>
  );
}

/** How many slices built at once in the window, and whether their queue wait was for each other or for a slot. */
function ParallelismSection({ figures }: { readonly figures: Parallelism }) {
  const built = figures.slicesBuilt;
  return (
    <section aria-label="Parallelism & queue wait" className="mt-7 border-t border-edge pt-7 tabular-nums">
      <div className="flex flex-wrap items-end justify-between gap-x-5 gap-y-1">
        <h2 className="m-0 text-[19px] leading-tight font-semibold tracking-[-0.01em] text-foreground">Parallelism &amp; queue wait</h2>
        {built > 0 && <span className="text-[12.5px] text-muted-foreground">{`${built} ${built === 1 ? 'slice' : 'slices'} built`}</span>}
      </div>
      {built > 0 ? <ParallelismFigures figures={figures} /> : (
        <p role="status" className="caption m-0 py-3 text-muted-foreground">No slices were built in this window.</p>
      )}
    </section>
  );
}

/** The parallelism section's outline while the report is read. */
export function ParallelismSkeleton() {
  return (
    <div aria-hidden="true" className="border-t border-edge pt-7">
      <Skeleton className="h-5 w-52" />
      <Skeleton className="mt-2 h-3.5 w-3/5" />
      <div className={PARALLEL_GRID}>
        {KPI_LABELS.map((label, index) => (
          <EditorialKpi
            key={label}
            index={index}
            label={label}
            className={kpiSpan(index)}
            value={<Skeleton className="h-7 w-20" />}
            sub={<Skeleton className="h-4 w-36 max-w-full" />}
          />
        ))}
      </div>
      <Skeleton className="h-3.5 w-full rounded-[3px]" />
    </div>
  );
}

/**
 * Efficiency v2 **Where time & money go** section: fused solid (forward work) + `////` hatched
 * (repair, merge retest & wait tax) editorial bar-table with a `Time | Cost` switcher.
 */
export function BreakdownSection({ spend, timeSplit }: { readonly spend: Spend; readonly timeSplit: TimeSplit }) {
  const [measure, setMeasure] = useState<Measure>('time');
  const rows = useMemo(() => {
    const built = buildPhaseRows(spend, timeSplit);
    return [...built].sort((a, b) => {
      if (measure === 'cost') return (b.costUsd ?? -1) - (a.costUsd ?? -1) || b.totalMs - a.totalMs || a.label.localeCompare(b.label);
      return b.totalMs - a.totalMs || (b.costUsd ?? -1) - (a.costUsd ?? -1) || a.label.localeCompare(b.label);
    });
  }, [spend, timeSplit, measure]);

  const rawMax = rows.reduce((max, item) => Math.max(max, measure === 'cost' ? (item.costUsd ?? 0) : item.totalMs), 0);
  const axisMax = niceAxisMax(rawMax > 0 ? rawMax : 1);
  const ticks = [0, 0.25, 0.5, 0.75, 1].map((f) => formatTick(axisMax * f, measure));

  return (
    <>
      <section aria-label="Where time & money go" className="border-t border-edge pt-7 tabular-nums">
        <div className="mb-1.5 flex flex-wrap items-end justify-between gap-x-5 gap-y-3">
          <h2 className="m-0 text-[19px] leading-tight font-semibold tracking-[-0.01em] text-foreground">Where time &amp; money go</h2>
          <SegmentedControl
            size="slim"
            pressedButtons
            aria-label="Measure"
            items={MEASURE_ITEMS}
            value={measure}
            onValueChange={(next) => chooseMeasure(next, setMeasure)}
          />
        </div>
        <p className="mt-0.5 mb-5 text-[13.5px] text-muted-foreground">
          Solid is work that moved a slice forward. <strong className="font-medium text-foreground">Hatched is the tax</strong>: repairs, merge retests and time spent waiting.
        </p>

        {rows.length === 0 ? (
          <p role="status" className="caption m-0 py-3 text-muted-foreground">No spend or delivery time recorded in this window yet.</p>
        ) : (
          <div role="table" aria-label="Work by phase">
            <EditorialBarHeader gridClass={PHASES_GRID} subjectLabel="Phase" ticks={ticks} columns={['Time', 'Cost', 'Share']} />
            {rows.map((item) => {
              const costDisplay = formatCost(item);
              const shareDisplay = formatShare(item.costUsd, spend.totalCostUsd);
              return (
                <EditorialBarRow
                  key={item.key}
                  gridClass={PHASES_GRID}
                  title={item.label}
                  subtitle={item.subtitle}
                  barSegments={segmentsOf(item, axisMax, measure)}
                  barLabel={barLabelOf(item, measure)}
                  cells={[
                    { value: item.totalMs > 0 ? clockSpan(item.totalMs) : DASH, emphasized: measure === 'time', lead: measure === 'time', dim: item.totalMs <= 0, mobileLabel: 'Time' },
                    { value: costDisplay, emphasized: measure === 'cost', lead: measure === 'cost', dim: item.costUsd === null, mobileLabel: 'Cost' },
                    { value: shareDisplay, dim: true, mobileLabel: 'Share' },
                  ]}
                />
              );
            })}
          </div>
        )}

        <div className="mt-3 flex flex-wrap justify-between gap-x-6 gap-y-1.5 text-xs text-muted-foreground">
          <span className="inline-flex flex-wrap items-center gap-x-4 gap-y-1">
            <span className="inline-flex items-center gap-1.5 whitespace-nowrap">
              <span aria-hidden="true" className="inline-block h-2 w-3.5 rounded-[2px]" style={{ backgroundColor: 'color-mix(in srgb, var(--foreground) 58%, transparent)' }} />
              Forward work
            </span>
            <span className="inline-flex items-center gap-1.5 whitespace-nowrap">
              <span aria-hidden="true" className="inline-block h-2 w-3.5 rounded-[2px]" style={hatchStyle()} />
              Repair, retest &amp; wait tax
            </span>
          </span>
          <span className="tabular-nums">
            {`Total ${costText(spend.totalCostUsd, spend.costSource)}`}
            {spend.uncostedTurns > 0 ? ` · ${spend.uncostedTurns} uncosted turns` : ''}
          </span>
        </div>
      </section>
      {timeSplit.parallelism !== undefined && <ParallelismSection figures={timeSplit.parallelism} />}
    </>
  );
}
