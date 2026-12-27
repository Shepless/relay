import { ownerLabel, type RpcOutput } from '@relay-v3/contract';
import { useMemo, useState, type ReactNode } from 'react';
import { cn } from '../../ui/cn';
import { Icon } from '../relay/Icon';
import { EditorialBar, EditorialBarHeader, hatchStyle, niceAxisMax, type BarSegment } from './EditorialBarRow';
import { clockSpan, DASH } from './format';

type CheckStat = RpcOutput<'efficiency.report'>['checkStats'][number];

const CHECKS_GRID = 'sm:grid-cols-[minmax(0,230px)_minmax(120px,1fr)_56px_68px_118px_72px_74px_18px]';
const fixed = (value: number | null): string => (value === null ? DASH : value.toFixed(1));
const formatRam = (mb: number | null): string => {
  if (mb === null) return DASH;
  return mb >= 1000 ? `${(mb / 1024).toFixed(1)} GB` : `${mb} MB`;
};

/** A check command in monospace, led by a muted `folder/` when it ran outside the repository root. */
export function CheckCommand({ cwd, command }: { readonly cwd?: string | undefined; readonly command: string }) {
  return (
    <span className="font-mono">
      {cwd === undefined || cwd === '.' ? null : <span className="text-muted-foreground">{cwd}/</span>}
      {command}
    </span>
  );
}

interface ConsolidatedCheck {
  readonly key: string;
  readonly cwd: string | undefined;
  readonly command: string;
  readonly runs: number;
  readonly passed: number;
  readonly failed: number;
  readonly timedOut: number;
  readonly didNotRun: number;
  readonly initialRuns: number;
  readonly mergeRetestRuns: number;
  readonly baselineRuns: number;
  readonly initialDurationMs: number;
  readonly mergeRetestDurationMs: number;
  readonly totalDurationMs: number;
  readonly avgDurationMs: number;
  readonly maxDurationMs: number;
  readonly measuredRuns: number;
  readonly avgLeaseWaitMs: number | null;
  readonly maxLeaseWaitMs: number | null;
  readonly avgCpuBudget: number | null;
  readonly cpuMs: number | null;
  readonly cpuParallelism: number | null;
  readonly peakRssMb: number | null;
  readonly peakProcs: number | null;
}

const maxOf = (a: number | null, b: number | null): number | null => {
  if (a === null) return b;
  if (b === null) return a;
  return Math.max(a, b);
};

function weightedAvg(pairs: readonly (readonly [number | null, number])[]): number | null {
  let sum = 0;
  let weight = 0;
  for (const [value, w] of pairs) {
    if (value === null || w <= 0) continue;
    sum += value * w;
    weight += w;
  }
  return weight > 0 ? sum / weight : null;
}

function mergeGroup(key: string, list: readonly CheckStat[]): ConsolidatedCheck {
  const first = list[0]!;
  const sum = (pick: (row: CheckStat) => number) => list.reduce((acc, row) => acc + pick(row), 0);
  const weightOf = (row: CheckStat) => (row.measuredRuns > 0 ? row.measuredRuns : row.runs);
  const runs = sum((r) => r.runs);
  const passed = sum((r) => r.passed);
  const failed = sum((r) => r.failed);
  const timedOut = sum((r) => r.timedOut);
  const didNotRun = sum((r) => r.didNotRun);
  const totalDurationMs = sum((r) => r.totalDurationMs);
  const measuredRuns = sum((r) => r.measuredRuns);
  const maxDurationMs = Math.max(0, ...list.map((r) => r.maxDurationMs));
  const byPhase = (phase: CheckStat['phase']) => list.filter((r) => r.phase === phase);
  const initial = byPhase('initial');
  const retest = byPhase('merge_retest');
  const baseline = byPhase('baseline');
  const cpuValues = list.map((r) => r.cpuMs).filter((v): v is number => v !== null);
  const cpuMs = cpuValues.length > 0 ? cpuValues.reduce((acc, v) => acc + v, 0) : null;
  const ran = passed + failed + timedOut;
  const avgDurationMs = ran > 0 ? totalDurationMs / ran : runs > 0 ? totalDurationMs / runs : 0;
  const cpuParallelism = cpuMs !== null && totalDurationMs > 0
    ? cpuMs / totalDurationMs
    : weightedAvg(list.map((r) => [r.cpuParallelism, weightOf(r)] as const));
  return {
    key,
    cwd: first.cwd,
    command: first.command,
    runs,
    passed,
    failed,
    timedOut,
    didNotRun,
    initialRuns: initial.reduce((acc, r) => acc + r.runs, 0),
    mergeRetestRuns: retest.reduce((acc, r) => acc + r.runs, 0),
    baselineRuns: baseline.reduce((acc, r) => acc + r.runs, 0),
    initialDurationMs: [...initial, ...baseline].reduce((acc, r) => acc + r.totalDurationMs, 0),
    mergeRetestDurationMs: retest.reduce((acc, r) => acc + r.totalDurationMs, 0),
    totalDurationMs,
    avgDurationMs,
    maxDurationMs,
    measuredRuns,
    avgLeaseWaitMs: weightedAvg(list.map((r) => [r.avgLeaseWaitMs, weightOf(r)] as const)),
    maxLeaseWaitMs: list.reduce<number | null>((acc, r) => maxOf(acc, r.maxLeaseWaitMs), null),
    avgCpuBudget: weightedAvg(list.map((r) => [r.avgCpuBudget, weightOf(r)] as const)),
    cpuMs,
    cpuParallelism,
    peakRssMb: list.reduce<number | null>((acc, r) => maxOf(acc, r.peakRssMb), null),
    peakProcs: list.reduce<number | null>((acc, r) => maxOf(acc, r.peakProcs), null),
  };
}

function consolidateCheckStats(stats: readonly CheckStat[]): ConsolidatedCheck[] {
  const groups = new Map<string, CheckStat[]>();
  for (const stat of stats) {
    const key = `${stat.cwd ?? '.'}\0${stat.command}`;
    const list = groups.get(key) ?? [];
    list.push(stat);
    groups.set(key, list);
  }
  return [...groups.entries()]
    .map(([key, list]) => mergeGroup(key, list))
    .sort((a, b) => b.totalDurationMs - a.totalDurationMs || a.command.localeCompare(b.command));
}

function subtitleOf(item: ConsolidatedCheck): string {
  const parts: string[] = [];
  if (item.initialRuns > 0) parts.push(`${ownerLabel('checkPhase', 'initial')}: ${item.initialRuns}`);
  if (item.mergeRetestRuns > 0) parts.push(`${ownerLabel('checkPhase', 'merge_retest')}: ${item.mergeRetestRuns}`);
  if (item.baselineRuns > 0) parts.push(`${ownerLabel('checkPhase', 'baseline')}: ${item.baselineRuns}`);
  if (item.timedOut > 0) parts.push(`${ownerLabel('checkOutcome', 'timed_out')}: ${item.timedOut}`);
  return parts.join(' · ');
}

function failPctText(item: ConsolidatedCheck): string {
  const ran = item.passed + item.failed + item.timedOut;
  if (ran <= 0) return DASH;
  return `${Math.round(((item.failed + item.timedOut) / ran) * 100)}% fail`;
}

function DetailFact({ label, value }: { readonly label: string; readonly value: ReactNode }) {
  return (
    <div className="min-w-0">
      <dt className="text-xs leading-[18px] text-muted-foreground">{label}</dt>
      <dd className="m-0 wrap-anywhere text-[13px] leading-[18px] text-foreground tabular-nums">{value}</dd>
    </div>
  );
}

function CheckDetail({ item }: { readonly item: ConsolidatedCheck }) {
  const outcomes = `${item.passed} passed · ${item.failed} failed · ${item.timedOut} ran out of time`;
  const runsIn = item.cwd === undefined || item.cwd === '.' ? './' : `${item.cwd}/`;
  return (
    <dl className="m-0 mb-2 grid grid-cols-2 gap-x-4 gap-y-2 rounded-md bg-composer px-3.5 py-3 sm:grid-cols-5">
      <DetailFact label="Processors allowed" value={item.avgCpuBudget === null ? DASH : `${fixed(item.avgCpuBudget)} cores`} />
      <DetailFact label="Processors used" value={fixed(item.cpuParallelism)} />
      <DetailFact label="Peak processes" value={item.peakProcs ?? DASH} />
      <DetailFact label="Ran out of time" value={`${item.timedOut} of ${item.runs}`} />
      <DetailFact label="Runs in" value={<span className="font-mono">{runsIn}</span>} />
      <DetailFact label="Outcomes" value={outcomes} />
      <DetailFact label="Longest wait" value={clockSpan(item.maxLeaseWaitMs)} />
    </dl>
  );
}

function CheckRow({ item, axisMax, expanded, onToggle }: {
  readonly item: ConsolidatedCheck;
  readonly axisMax: number;
  readonly expanded: boolean;
  readonly onToggle: () => void;
}) {
  const segments: BarSegment[] = [];
  if (item.initialDurationMs > 0) segments.push({ pct: (item.initialDurationMs / axisMax) * 100 });
  if (item.mergeRetestDurationMs > 0) segments.push({ pct: (item.mergeRetestDurationMs / axisMax) * 100, hatched: true });
  const barLabel = [
    item.initialDurationMs > 0 ? `${clockSpan(item.initialDurationMs)} first runs and before changes` : null,
    item.mergeRetestDurationMs > 0 ? `${clockSpan(item.mergeRetestDurationMs)} re-runs before merging` : null,
  ].filter(Boolean).join(', ') || 'No duration recorded';

  const cmdLabel = item.cwd === undefined || item.cwd === '.' ? item.command : `${item.cwd}/${item.command}`;
  const failLabel = failPctText(item);
  const avgMax = `${clockSpan(item.avgDurationMs)} / ${clockSpan(item.maxDurationMs)}`;
  const wait = clockSpan(item.avgLeaseWaitMs);
  const ram = formatRam(item.peakRssMb);
  const spoken = `${cmdLabel} · ${item.runs} ${item.runs === 1 ? 'run' : 'runs'} · ${failLabel} · avg ${clockSpan(item.avgDurationMs)} max ${clockSpan(item.maxDurationMs)} · wait ${wait} · ${ram}`;

  return (
    <div role="row" className="border-b border-edge">
      <button
        type="button"
        aria-expanded={expanded}
        aria-label={spoken}
        onClick={onToggle}
        className={cn(
          'flex w-full min-w-0 cursor-pointer flex-wrap items-center gap-x-3.5 gap-y-1.5 py-3 text-left outline-none hover:bg-foreground/4 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-primary sm:grid sm:gap-x-4 sm:gap-y-2 sm:py-2.5',
          CHECKS_GRID,
        )}
      >
        <span className="flex min-w-0 flex-1 items-center sm:flex-initial">
          <span className="min-w-0 flex-1">
            <span className="block truncate text-[12.5px] leading-[18px] text-foreground">
              <CheckCommand cwd={item.cwd} command={item.command} />
            </span>
            <span className="block truncate text-xs leading-4 font-normal text-muted-foreground tabular-nums">{subtitleOf(item)}</span>
          </span>
        </span>
        <span className="order-2 basis-full min-w-0 sm:order-none sm:basis-auto">
          <EditorialBar segments={segments} label={barLabel} />
        </span>
        <span className="order-3 text-left text-[12.5px] whitespace-nowrap text-foreground tabular-nums sm:order-none sm:text-right sm:text-[13.5px]">
          <span className="mr-1 text-muted-foreground sm:hidden">Runs</span>
          {item.runs}
        </span>
        <span className={cn('order-1 text-sm font-semibold whitespace-nowrap tabular-nums sm:order-none sm:text-right sm:text-[13.5px]', item.failed + item.timedOut > 0 ? 'text-foreground' : 'text-muted-foreground')}>
          {failLabel}
        </span>
        <span className="order-3 text-left text-[12.5px] whitespace-nowrap text-foreground tabular-nums sm:order-none sm:text-right sm:text-[13.5px]">
          <span className="mr-1 text-muted-foreground sm:hidden">Avg/max</span>
          {avgMax}
        </span>
        <span className="order-3 text-left text-[12.5px] whitespace-nowrap text-foreground tabular-nums sm:order-none sm:text-right sm:text-[13.5px]">
          <span className="mr-1 text-muted-foreground sm:hidden">Wait</span>
          {wait}
        </span>
        <span className="order-3 text-left text-[12.5px] whitespace-nowrap text-muted-foreground tabular-nums sm:order-none sm:text-right sm:text-[13.5px]">
          <span className="mr-1 sm:hidden">Memory</span>
          {ram}
        </span>
        <Icon name="chevron-right" size={14} className={cn('order-1 shrink-0 justify-self-end text-muted-foreground transition-transform duration-150 sm:order-none', expanded && 'rotate-90')} />
      </button>
      {expanded && <CheckDetail item={item} />}
    </div>
  );
}

/**
 * Efficiency v2 **Check suite health**: merges `initial`, `merge_retest`, and `baseline` check stats into one
 * expandable editorial bar-row per `(cwd, command)` with fail `%`, avg/max duration, wait, and peak memory.
 */
export function CheckTelemetry({ stats }: { readonly stats: readonly CheckStat[] }) {
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(() => new Set());
  const rows = useMemo(() => consolidateCheckStats(stats), [stats]);
  const rawMax = rows.reduce((max, row) => Math.max(max, row.totalDurationMs), 0);
  const axisMax = niceAxisMax(rawMax > 0 ? rawMax : 1);
  const ticks = [0, 0.25, 0.5, 0.75, 1].map((f) => (f === 0 ? '0' : clockSpan(axisMax * f)));

  const toggle = (key: string) => {
    setExpanded((current) => {
      const next = new Set(current);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };

  return (
    <section aria-label="Check suite health" className="pt-8 tabular-nums">
      <div className="mb-2 flex flex-wrap items-end justify-between gap-x-5 gap-y-1">
        <h3 className="m-0 text-base leading-tight font-semibold text-foreground">Check suite health</h3>
        <span className="text-[12.5px] text-muted-foreground">One row per command · all of its runs together</span>
      </div>
      {rows.length === 0 ? (
        <p role="status" className="caption m-0 py-3 text-muted-foreground">No check runs in this window.</p>
      ) : (
        <>
          <div role="table" aria-label="Check commands">
            <EditorialBarHeader
              gridClass={CHECKS_GRID}
              subjectLabel="Command"
              ticks={ticks}
              columns={['Runs', 'Fail', 'Avg / max', 'Wait', 'Peak memory', '']}
            />
            {rows.map((item) => (
              <CheckRow
                key={item.key}
                item={item}
                axisMax={axisMax}
                expanded={expanded.has(item.key)}
                onToggle={() => toggle(item.key)}
              />
            ))}
          </div>
          <div className="mt-3 flex flex-wrap justify-between gap-x-6 gap-y-1.5 text-xs text-muted-foreground">
            <span className="inline-flex flex-wrap items-center gap-x-4 gap-y-1">
              <span className="inline-flex items-center gap-1.5 whitespace-nowrap">
                <span aria-hidden="true" className="inline-block h-2 w-3.5 rounded-[2px]" style={{ backgroundColor: 'color-mix(in srgb, var(--foreground) 58%, transparent)' }} />
                First runs &amp; before changes
              </span>
              <span className="inline-flex items-center gap-1.5 whitespace-nowrap">
                <span aria-hidden="true" className="inline-block h-2 w-3.5 rounded-[2px]" style={hatchStyle()} />
                Re-runs before merging
              </span>
            </span>
            <span>Fail counts failed + timed out over runs that ran</span>
          </div>
        </>
      )}
    </section>
  );
}
