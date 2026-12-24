import type { RpcOutput } from '@relay-v3/contract';
import type { ReactNode } from 'react';
import { cn } from '../../ui/cn';
import { Skeleton } from '../relay/Extras';
import { CostSourceBadge, costText } from './CostSourceBadge';
import { EditorialMiniBar, type BarSegment } from './EditorialBarRow';
import { clockSpan, compactHours, dollars, percent } from './format';

type Report = RpcOutput<'efficiency.report'>;
type Release = Report['releases'][number];
type KpiReport = Pick<Report, 'releases' | 'spend' | 'cacheByModel'> & Partial<Pick<Report, 'timeSplit' | 'rows'>>;

/** The mean of `value` over the releases that have one, each weighted by the slices behind it (`weightOf`); null when none does. */
function weightedMean(releases: readonly Release[], value: (release: Release) => number | null, weightOf: (release: Release) => number): number | null {
  let total = 0;
  let weight = 0;
  for (const release of releases) {
    const v = value(release);
    const w = weightOf(release);
    if (v === null || w === 0) continue;
    total += v * w;
    weight += w;
  }
  return weight === 0 ? null : total / weight;
}

/** Nearest-rank percentile over measured values; null when empty. */
function percentileOf(values: readonly (number | null)[], p: number): number | null {
  const sorted = values.filter((v): v is number => v !== null).sort((a, b) => a - b);
  if (sorted.length === 0) return null;
  if (p === 0.5 && sorted.length % 2 === 0) {
    const mid = sorted.length / 2;
    return ((sorted[mid - 1] ?? 0) + (sorted[mid] ?? 0)) / 2;
  }
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * p) - 1));
  return sorted[index] ?? null;
}

/** Prompt-cache hit rate over every model that reported its cache, weighted by the prompt tokens behind each. */
function cacheHitRate(models: Report['cacheByModel']): number | null {
  let hits = 0;
  let prompt = 0;
  for (const model of models) {
    if (model.cacheHitRate === null) continue;
    const tokens = model.inputTokens + model.cacheReadTokens + model.cacheWriteTokens;
    hits += model.cacheHitRate * tokens;
    prompt += tokens;
  }
  return prompt === 0 ? null : hits / prompt;
}

const CATEGORY_LABEL: Readonly<Record<Report['spend']['categories'][number]['category'], string>> = {
  delivery: 'Delivery',
  lead_chat: 'Lead Chat',
  playbook: 'Playbooks',
  release: 'Release',
  worker: 'Workers',
};

const LABELS = ['Total spend', 'Median slice time', 'First-pass rate', 'Rework & wait tax'] as const;
// Preserved for `UsageBurnPanel` (System Settings → Subscriptions → Usage & burn).
export const KPI_GRID = 'grid shrink-0 grid-cols-2 gap-px overflow-hidden rounded-lg border border-edge bg-hairline tabular-nums md:grid-cols-4';

export function KpiCell({ label, value, sub }: { readonly label: string; readonly value: ReactNode; readonly sub: ReactNode }) {
  return (
    <div className="flex min-h-28 min-w-0 flex-col gap-0.5 bg-card p-3 md:min-h-26 md:px-4 md:py-3.5">
      <span className="text-xs leading-[18px] text-muted-foreground">{label}</span>
      <span className="wrap-anywhere text-lg leading-[26px] font-semibold tracking-[-0.025em] text-foreground tabular-nums md:text-[20px] md:leading-7">{value}</span>
      <span className="caption flex flex-wrap items-center gap-x-1.5 gap-y-1 text-xs leading-[18px] text-muted-foreground tabular-nums">{sub}</span>
    </div>
  );
}

/** Frameless editorial KPI grid (`2×2` on `<768px`, `4-col` on desktop) with subtle vertical edge dividers. */
const EDITORIAL_GRID = 'grid shrink-0 grid-cols-2 gap-y-6 py-4 tabular-nums md:grid-cols-4 md:py-6';

export function EditorialKpi({ index, label, value, tail, sub, bar, className }: {
  readonly index: number;
  readonly label: string;
  readonly value: ReactNode;
  readonly tail?: ReactNode;
  readonly sub: ReactNode;
  readonly bar?: readonly BarSegment[];
  readonly className?: string;
}) {
  return (
    <div
      className={cn(
        'flex min-w-0 flex-col justify-between px-4 first:pl-0 md:px-6 md:first:pl-0',
        index % 2 === 0 ? 'border-l-0 pl-0' : 'border-l border-edge',
        index >= 2 && 'md:border-l md:border-edge md:pl-6',
        className,
      )}
    >
      <div>
        <div className="font-mono text-[11px] leading-[1.3] font-medium tracking-[0.06em] text-muted-foreground uppercase">{label}</div>
        <div className="my-1.5 text-2xl leading-[1.15] font-semibold tracking-[-0.02em] text-foreground tabular-nums md:text-[28px]">
          {value}
          {tail !== undefined && (
            <span className="ml-1.5 text-[15px] font-medium tracking-normal text-muted-foreground">{tail}</span>
          )}
        </div>
        <div className="caption flex flex-wrap items-center gap-x-1.5 gap-y-0.5 text-[12.5px] leading-[1.55] text-muted-foreground">{sub}</div>
      </div>
      {bar !== undefined && <EditorialMiniBar segments={bar} />}
    </div>
  );
}

function spendKpi(spend: Report['spend']) {
  const ordered = ['delivery', 'lead_chat', 'playbook', 'release', 'worker'] as const;
  const top = ordered
    .map((key) => spend.categories.find((cat) => cat.category === key))
    .filter((cat): cat is Report['spend']['categories'][number] => cat !== undefined && (cat.costUsd > 0 || cat.dispatches > 0 || cat.turns > 0))
    .slice(0, 3);
  const total = spend.totalCostUsd > 0 ? spend.totalCostUsd : 1;
  const opacities = [1, 0.55, 0.3] as const;
  return {
    value: costText(spend.totalCostUsd, spend.costSource),
    sub: (
      <>
        {top.map((cat, idx) => (
          <span key={cat.category} className="inline-flex items-center gap-1 whitespace-nowrap">
            {idx > 0 && <span aria-hidden="true">·</span>}
            {CATEGORY_LABEL[cat.category]}{' '}
            <strong className="font-medium text-foreground">{costText(cat.costUsd, cat.costSource)}</strong>
          </span>
        ))}
        <CostSourceBadge source={spend.costSource} />
        {spend.uncostedTurns > 0 && <span>{`${spend.uncostedTurns} turns without cost data`}</span>}
      </>
    ),
    bar: top.map((cat, idx) => ({ pct: (cat.costUsd / total) * 100, opacity: opacities[idx] ?? 0.3 })),
  };
}

function timeSplitStats(timeSplit: Report['timeSplit'] | undefined) {
  if (!timeSplit) return { totalTimeMs: 0, workingPct: 0, waitingPct: 0, waitTaxMs: 0 };
  const workingMs = timeSplit.llmActiveMs + timeSplit.initialCheckMs;
  const waitTaxMs = timeSplit.mergeRetestMs + timeSplit.checkLeaseWaitMs + timeSplit.queueWaitMs + timeSplit.holdWaitMs;
  const waitingMs = timeSplit.llmWaitMs + timeSplit.baselineCheckMs + waitTaxMs;
  const totalTimeMs = workingMs + waitingMs;
  const workingPct = totalTimeMs > 0 ? Math.round((workingMs / totalTimeMs) * 100) : 0;
  return { totalTimeMs, workingPct, waitingPct: totalTimeMs > 0 ? 100 - workingPct : 0, waitTaxMs };
}

function timeKpi(releases: readonly Release[], timeSplit: Report['timeSplit'] | undefined) {
  const median = percentileOf(releases.map((r) => r.medianDeliveryMs), 0.5)
    ?? weightedMean(releases, (r) => r.avgDeliveryMs, (r) => r.measuredSliceCount);
  const p90 = releases.length >= 2 ? percentileOf(releases.map((r) => r.medianDeliveryMs ?? r.avgDeliveryMs), 0.9) : null;
  const { totalTimeMs, workingPct, waitingPct } = timeSplitStats(timeSplit);
  return {
    value: clockSpan(median),
    tail: p90 !== null ? `p90 ${clockSpan(p90)}` : undefined,
    sub: totalTimeMs > 0 ? (
      <>
        <span><strong className="font-medium text-foreground">{workingPct}%</strong> working</span>
        <span aria-hidden="true">·</span>
        <span><strong className="font-medium text-foreground">{waitingPct}%</strong> waiting</span>
      </>
    ) : 'No delivery time recorded',
    bar: totalTimeMs > 0 ? [{ pct: workingPct }, { pct: waitingPct, hatched: true }] : [],
  };
}

function firstPassKpi(releases: readonly Release[], rows: readonly Report['rows'][number][], cacheByModel: Report['cacheByModel']) {
  const initialSteps = rows.filter((row) => row.stepType !== 'repair');
  const firstAttempts = initialSteps.reduce((sum, r) => sum + r.firstAttemptCount, 0);
  const totalFirstPass = initialSteps.reduce((sum, r) => sum + r.firstPassCount, 0);
  const releaseRate = weightedMean(releases, (r) => r.firstPassRate, (r) => r.sliceCount);
  const rate = releaseRate ?? (firstAttempts > 0 ? totalFirstPass / firstAttempts : null);
  const cacheHit = cacheHitRate(cacheByModel);
  const countText = releaseRate === null && firstAttempts > 0
    ? `${totalFirstPass} of ${firstAttempts} first attempts passed`
    : 'Slices that passed first time';
  return {
    value: percent(rate),
    sub: (
      <>
        <span>{countText}</span>
        {cacheHit !== null && (
          <>
            <span aria-hidden="true">·</span>
            <span>cache hit <strong className="font-medium text-foreground">{percent(cacheHit)}</strong></span>
          </>
        )}
      </>
    ),
    bar: rate !== null ? [{ pct: rate * 100 }] : [],
  };
}

function reworkTaxKpi(spend: Report['spend'], rows: readonly Report['rows'][number][], timeSplit: Report['timeSplit'] | undefined) {
  const repairPhase = spend.phases.find((p) => p.phase === 'repair');
  const routeReworkUsd = rows.reduce((sum, r) => sum + r.reworkCostUsd, 0);
  const routeReworkMs = rows.reduce((sum, r) => sum + r.reworkActiveMs, 0);
  const reworkUsd = routeReworkUsd > 0 ? routeReworkUsd : (repairPhase?.costUsd ?? 0);
  const reworkActiveMs = routeReworkMs > 0 ? routeReworkMs : (repairPhase?.activeMs ?? 0);
  const { totalTimeMs, waitTaxMs } = timeSplitStats(timeSplit);
  const taxTimeMs = reworkActiveMs + waitTaxMs;
  const spendTaxPct = spend.totalCostUsd > 0 ? Math.round((reworkUsd / spend.totalCostUsd) * 100) : 0;
  const timeDenominator = totalTimeMs + reworkActiveMs;
  const timeTaxPct = timeDenominator > 0 ? Math.round((taxTimeMs / timeDenominator) * 100) : 0;
  return {
    value: dollars(reworkUsd),
    tail: taxTimeMs > 0 ? `· ${compactHours(taxTimeMs)}` : undefined,
    sub: (
      <>
        <span><strong className="font-medium text-foreground">{spendTaxPct}%</strong> of spend</span>
        <span aria-hidden="true">·</span>
        <span><strong className="font-medium text-foreground">{timeTaxPct}%</strong> of slice time in repairs, retests &amp; waits</span>
      </>
    ),
    bar: spendTaxPct > 0 ? [{ pct: spendTaxPct, hatched: true }] : [],
  };
}

/** Efficiency v2 frameless 4-KPI headline strip: Spend, Median slice time, First-pass rate, and Rework & wait tax. */
export function KpiStrip({ report }: { readonly report: KpiReport }) {
  const rows = report.rows ?? [];
  const kpis = [
    spendKpi(report.spend),
    timeKpi(report.releases, report.timeSplit),
    firstPassKpi(report.releases, rows, report.cacheByModel),
    reworkTaxKpi(report.spend, rows, report.timeSplit),
  ];
  return (
    <div className={EDITORIAL_GRID}>
      {kpis.map((kpi, index) => (
        <EditorialKpi key={LABELS[index]} index={index} label={LABELS[index]!} {...kpi} />
      ))}
    </div>
  );
}

/** The strip's outline while the report is read: same frameless 2×2 / 4-column editorial rhythm. */
export function KpiStripSkeleton() {
  return (
    <div className={EDITORIAL_GRID}>
      {LABELS.map((label, index) => (
        <EditorialKpi
          key={label}
          index={index}
          label={label}
          value={<Skeleton className="h-7 w-24 md:h-8" />}
          sub={<Skeleton className="h-4 w-36 max-w-full" />}
          bar={[]}
        />
      ))}
    </div>
  );
}
