import { useMemo, useState } from 'react';
import { cn } from '../../ui/cn';
import { compactTokens } from '../format-tokens';
import { Icon } from '../relay/Icon';
import { SegmentedControl } from '../relay/SegmentedControl';
import { formatModelName } from '../relay/StepRunner';
import { costText } from './CostSourceBadge';
import { EditorialBarHeader, EditorialBarRow, hatchStyle, ModelGlyph, type ModelGlyphShape } from './EditorialBarRow';
import { clockSpan, dollars, percent } from './format';
import {
  buildFrontier,
  buildRoutesTable,
  computeFrontierDomain,
  LOW_SAMPLE_BELOW,
  STEP_ROLE_ITEMS,
  stepRoleCounts,
  type FrontierPoint,
  type RankingRow,
  type RouteBarItem,
  type RoutesCountMode,
  type RoutesMeasure,
  type StepRoleFilter,
} from './frontier';

const COUNT_ITEMS: readonly { readonly value: RoutesCountMode; readonly label: string }[] = [
  { value: 'first_pass', label: 'First pass' },
  { value: 'with_rework', label: 'With rework' },
];
const MEASURE_ITEMS: readonly { readonly value: RoutesMeasure; readonly label: string }[] = [
  { value: 'cost', label: 'Cost' },
  { value: 'time', label: 'Time' },
  { value: 'tokens', label: 'Tokens' },
];

const ROUTES_GRID = 'sm:grid-cols-[minmax(0,220px)_minmax(120px,1fr)_48px_64px_72px_82px_104px]';

const choose = <T extends string>(options: readonly { readonly value: T }[], set: (value: T) => void) => (next: string) => {
  const found = options.find((opt) => opt.value === next);
  if (found !== undefined) set(found.value);
};

function GlyphSvg({ shape, x, y, r, color }: {
  readonly shape: ModelGlyphShape;
  readonly x: number;
  readonly y: number;
  readonly r: number;
  readonly color: string;
}) {
  if (shape === 'square') {
    return <rect x={x - r} y={y - r} width={r * 2} height={r * 2} fill={color} />;
  }
  if (shape === 'diamond') {
    const d = r * 1.35;
    return <path d={`M${x} ${y - d}L${x + d} ${y}L${x} ${y + d}L${x - d} ${y}Z`} fill={color} />;
  }
  if (shape === 'triangle') {
    const d = r * 1.3;
    return <path d={`M${x} ${y - d}L${x + d} ${y + d * 0.8}L${x - d} ${y + d * 0.8}Z`} fill={color} />;
  }
  return <circle cx={x} cy={y} r={r * 1.1} fill={color} />;
}

interface PlotConfig {
  readonly width: number;
  readonly height: number;
  readonly left: number;
  readonly right: number;
  readonly top: number;
  readonly bottom: number;
  readonly r: number;
  readonly hollowR: number;
  readonly className: string;
  readonly tickClass: string;
  readonly labelClass: string;
}

const DESKTOP_PLOT: PlotConfig = {
  width: 720, height: 380, left: 52, right: 16, top: 14, bottom: 50, r: 6, hollowR: 4.8,
  className: 'hidden h-auto w-full sm:block',
  tickClass: 'text-[11px]',
  labelClass: 'text-[12.5px]',
};
const MOBILE_PLOT: PlotConfig = {
  width: 360, height: 300, left: 40, right: 12, top: 12, bottom: 44, r: 5, hollowR: 4,
  className: 'block h-auto w-full sm:hidden',
  tickClass: 'text-[10px]',
  labelClass: 'text-[11px]',
};

function FrontierSvg({ points, config }: { readonly points: readonly FrontierPoint[]; readonly config: PlotConfig }) {
  const domain = computeFrontierDomain(points);
  const plotW = config.width - config.left - config.right;
  const plotH = config.height - config.top - config.bottom;
  const toX = (cost: number) => config.left + Math.min(1, Math.max(0, cost / domain.maxCost)) * plotW;
  const toY = (rate: number) => config.top + (1 - Math.min(1, Math.max(0, (rate - domain.minRate) / (domain.maxRate - domain.minRate)))) * plotH;

  return (
    <svg
      viewBox={`0 0 ${config.width} ${config.height}`}
      role="img"
      aria-label="Cost vs. first-pass quality: each model moves from its first-pass dispatch (hollow) to its effective cost and pass rate after repairs (filled). Higher and farther left is better."
      preserveAspectRatio="xMidYMid meet"
      className={config.className}
    >
      <rect
        x={config.left}
        y={config.top}
        width={plotW}
        height={plotH}
        style={{ fill: 'color-mix(in srgb, var(--foreground) 2%, transparent)' }}
      />
      {domain.xTicks.map((tick, idx) => {
        const x = toX(tick);
        const anchor = idx === 0 && config.width < 400 ? 'start' : idx === domain.xTicks.length - 1 ? 'end' : 'middle';
        return (
          <g key={`x-${idx}`}>
            <line x1={x} y1={config.top} x2={x} y2={config.top + plotH} stroke="var(--hairline)" strokeOpacity={0.55} />
            <text x={x} y={config.top + plotH + 18} textAnchor={anchor} fill="var(--muted-foreground)" className={cn('font-mono tabular-nums', config.tickClass)}>
              {tick === 0 ? '$0' : dollars(tick)}
            </text>
          </g>
        );
      })}
      {domain.yTicks.map((tick, idx) => {
        const y = toY(tick);
        return (
          <g key={`y-${idx}`}>
            <line x1={config.left} y1={y} x2={config.left + plotW} y2={y} stroke="var(--hairline)" strokeOpacity={0.55} />
            <text x={config.left - 8} y={y + 4} textAnchor="end" fill="var(--muted-foreground)" className={cn('font-mono tabular-nums', config.tickClass)}>
              {`${Math.round(tick * 100)}%`}
            </text>
          </g>
        );
      })}
      <text
        x={config.left + plotW / 2}
        y={config.height - 4}
        textAnchor="middle"
        fill="var(--muted-foreground)"
        className={cn('font-mono', config.tickClass)}
      >
        Avg cost per slice · USD
      </text>
      {points.map((p) => {
        const x1 = toX(p.firstPassCostUsd);
        const y1 = toY(p.firstPassRate);
        const x2 = toX(p.effectiveCostUsd);
        const y2 = toY(p.finalPassRate);
        const nearRight = x2 > config.left + plotW * 0.78;
        const nearTop = y2 < config.top + 22;
        const labelX = nearRight ? x2 - config.r - 6 : x2;
        const labelY = nearTop ? y2 + config.r + 14 : y2 - config.r - 7;
        const anchor = nearRight ? 'end' : 'middle';
        return (
          <g key={p.key}>
            <line x1={x1} y1={y1} x2={x2} y2={y2} stroke={p.color} strokeWidth={1.75} strokeOpacity={0.9} />
            <circle cx={x1} cy={y1} r={config.hollowR} fill="var(--background)" stroke={p.color} strokeWidth={1.75} />
            <GlyphSvg shape={p.shape} x={x2} y={y2} r={config.r} color={p.color} />
            <text x={labelX} y={labelY} textAnchor={anchor} fill={p.color} className={cn('font-semibold', config.labelClass)}>
              {p.shortLabel}
            </text>
          </g>
        );
      })}
    </svg>
  );
}

function FrontierLeaderboard({ points, mean }: {
  readonly points: readonly FrontierPoint[];
  readonly mean: ReturnType<typeof buildFrontier>['mean'];
}) {
  return (
    <div>
      <ul aria-label="Model leaderboard" className="m-0 list-none p-0">
        <li aria-hidden="true" className="flex justify-between border-b border-edge pb-2 font-mono text-[11px] font-medium tracking-[0.06em] text-muted-foreground uppercase">
          <span>Model · 1st pass → effective</span>
          <span>Rework tax</span>
        </li>
        {points.map((p) => {
          const tilde = p.costSource === 'estimated' || p.costSource === 'mixed' ? '~' : '';
          const meta = [p.runner, p.effort].filter((part) => part !== null).join(' · ');
          return (
            <li key={p.key} className="border-b border-edge py-3">
              <div className="flex items-center justify-between gap-2.5">
                <span className="flex min-w-0 items-center gap-2.5 text-[15px] font-semibold text-foreground">
                  <ModelGlyph shape={p.shape} color={p.color} />
                  <span className="truncate">{formatModelName(p.model)}</span>
                  <span className="shrink-0 text-xs font-normal text-muted-foreground">{meta}</span>
                </span>
                <span className="shrink-0 font-mono text-[13px] font-medium whitespace-nowrap tabular-nums" style={{ color: p.color }}>
                  {p.reworkDeltaUsd > 0 ? `+${dollars(p.reworkDeltaUsd)}` : '—'}
                </span>
              </div>
              <div className="mt-1 flex items-center justify-between gap-2.5 font-mono text-[12.5px] text-muted-foreground tabular-nums">
                <span>
                  {`${tilde}${dollars(p.firstPassCostUsd)} → `}
                  <strong className="font-medium text-foreground">{`${tilde}${dollars(p.effectiveCostUsd)}`}</strong>
                </span>
                <span>
                  {`${percent(p.firstPassRate)} → `}
                  <strong className="font-medium text-foreground">{percent(p.finalPassRate)}</strong>
                </span>
              </div>
            </li>
          );
        })}
      </ul>
      {mean !== null && (
        <div className="flex flex-wrap justify-end gap-x-3 gap-y-1 pt-3 font-mono text-[12.5px] text-muted-foreground tabular-nums">
          <span>Delivery mean</span>
          <span>
            {`${dollars(mean.firstPassCostUsd)} → `}
            <strong className="font-semibold text-foreground">{dollars(mean.effectiveCostUsd)}</strong>
          </span>
          <span>
            {`${percent(mean.firstPassRate)} → `}
            <strong className="font-semibold text-foreground">{percent(mean.finalPassRate)}</strong>
          </span>
        </div>
      )}
    </div>
  );
}

function renderRouteRow(item: RouteBarItem, axisMax: number, mode: RoutesCountMode, measure: RoutesMeasure) {
  const { row } = item;
  const solidPct = (item.solidValue / axisMax) * 100;
  const reworkPct = (item.reworkValue / axisMax) * 100;
  const barLabel = measure === 'time'
    ? `${clockSpan(item.solidValue)} first pass${mode === 'with_rework' ? `, ${clockSpan(item.reworkValue)} rework` : ''}`
    : measure === 'tokens'
      ? `${compactTokens(item.solidValue)} first pass${mode === 'with_rework' ? `, ${compactTokens(item.reworkValue)} rework` : ''}`
      : `${dollars(item.solidValue)} first pass${mode === 'with_rework' ? `, ${dollars(item.reworkValue)} rework` : ''}`;
  const costVal = row.costSource === 'unknown'
    ? costText(null, row.costSource)
    : `${item.estimated ? '~' : ''}${dollars(row.totalCostUsd + (mode === 'with_rework' ? row.reworkCostUsd : 0))}`;
  const subParts = [row.stepName, row.runner, row.effort, row.speed].filter((part) => part !== null);
  return (
    <EditorialBarRow
      key={item.key}
      gridClass={ROUTES_GRID}
      leading={<ModelGlyph shape={item.shape} color={item.color} />}
      title={<span title={row.model}>{formatModelName(row.model)}</span>}
      subtitle={subParts.join(' · ')}
      barSegments={[
        { pct: solidPct, color: item.color },
        ...(mode === 'with_rework' && reworkPct > 0 ? [{ pct: reworkPct, color: item.color, hatched: true }] : []),
      ]}
      barLabel={barLabel}
      cells={[
        { value: row.dispatches, mobileLabel: 'Runs' },
        { value: percent(row.firstPassRate), mobileLabel: '1st' },
        { value: clockSpan(row.totalActiveMs + (mode === 'with_rework' ? row.reworkActiveMs : 0)), mobileLabel: 'Time' },
        { value: costVal, lead: true, emphasized: true },
        { value: `${compactTokens(item.totalTokens)} · ${percent(row.cacheHitRate)}`, mobileLabel: 'Tok', dim: true },
      ]}
    />
  );
}

function LowSampleToggle({ count, expanded, onToggle }: { readonly count: number; readonly expanded: boolean; readonly onToggle: () => void }) {
  if (count === 0) return null;
  const noun = count === 1 ? 'route' : 'routes';
  return (
    <button
      type="button"
      aria-expanded={expanded}
      onClick={onToggle}
      className="mt-2.5 inline-flex cursor-pointer items-center gap-1.5 rounded-md border-0 bg-transparent py-1 pr-2 text-[13px] text-muted-foreground hover:text-foreground focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary"
    >
      <Icon name={expanded ? 'chevron-up' : 'chevron-down'} size={14} />
      <span>
        {`${expanded ? 'Hide' : 'Show'} ${count} low-sample ${noun} `}
        <span className="text-muted-foreground">· fewer than {LOW_SAMPLE_BELOW} dispatches</span>
      </span>
    </button>
  );
}

function RoutesFooter({ totalDispatches, totalCostUsd }: { readonly totalDispatches: number; readonly totalCostUsd: number }) {
  return (
    <div className="mt-3 flex flex-wrap items-center justify-between gap-x-6 gap-y-1.5 text-xs text-muted-foreground">
      <span className="inline-flex flex-wrap items-center gap-x-4 gap-y-1">
        <span className="inline-flex items-center gap-1.5 whitespace-nowrap">
          <span aria-hidden="true" className="inline-block h-2 w-3.5 rounded-[2px]" style={{ backgroundColor: 'color-mix(in srgb, var(--foreground) 58%, transparent)' }} />
          First pass
        </span>
        <span className="inline-flex items-center gap-1.5 whitespace-nowrap">
          <span aria-hidden="true" className="inline-block h-2 w-3.5 rounded-[2px]" style={hatchStyle()} />
          Repair &amp; re-review
        </span>
      </span>
      <span>
        {`~ estimated from Relay's price list · ${totalDispatches} ${totalDispatches === 1 ? 'dispatch' : 'dispatches'} · ${dollars(totalCostUsd)}`}
      </span>
    </div>
  );
}

function FrontierPlotBlock({ frontier }: { readonly frontier: ReturnType<typeof buildFrontier> }) {
  if (frontier.points.length === 0) {
    return (
      <p role="status" className="caption m-0 py-3 text-muted-foreground">
        No priced routes with measured first-pass rates in this filter.
      </p>
    );
  }
  return (
    <div className="grid grid-cols-1 items-start gap-6 lg:grid-cols-[minmax(0,3fr)_minmax(0,2fr)] lg:gap-10">
      <div>
        <div className="mb-1.5 flex flex-wrap items-center justify-between gap-3">
          <span className="font-mono text-[11px] font-medium tracking-[0.06em] text-muted-foreground uppercase">Pass / approval rate</span>
          <span className="inline-flex items-center gap-1.5 text-xs whitespace-nowrap text-muted-foreground">
            <ModelGlyph shape="hollow" />
            First pass
            <span aria-hidden="true">→</span>
            <span aria-hidden="true" className="inline-block size-2.5 bg-foreground" />
            After repair
          </span>
        </div>
        <FrontierSvg points={frontier.points} config={DESKTOP_PLOT} />
        <FrontierSvg points={frontier.points} config={MOBILE_PLOT} />
      </div>
      <FrontierLeaderboard points={frontier.points} mean={frontier.mean} />
    </div>
  );
}

const defaultRole = (counts: Readonly<Record<StepRoleFilter, number>>): StepRoleFilter =>
  (counts.all > 0 ? 'all' : counts.thinking > 0 ? 'thinking' : 'all');

/**
 * Efficiency v2 `Cost vs. first-pass quality` frontier dumbbell plot, paired trajectory leaderboard,
 * step role filter pills, and fused solid + `////` hatched **Routes** bar-table with low-sample folding.
 */
export function ModelFrontierSection({ rows }: { readonly rows: readonly RankingRow[] }) {
  const counts = useMemo(() => stepRoleCounts(rows), [rows]);
  const [role, setRole] = useState<StepRoleFilter>(() => defaultRole(counts));
  const [countMode, setCountMode] = useState<RoutesCountMode>('with_rework');
  const [measure, setMeasure] = useState<RoutesMeasure>('cost');
  const [showLowSample, setShowLowSample] = useState(false);

  const effectiveRole: StepRoleFilter = counts[role] > 0 ? role : defaultRole(counts);
  const roleItems = useMemo(() => STEP_ROLE_ITEMS.map((item) => ({ ...item, disabled: counts[item.value] === 0 })), [counts]);
  const frontier = useMemo(() => buildFrontier(rows, effectiveRole), [rows, effectiveRole]);
  const table = useMemo(() => buildRoutesTable(rows, effectiveRole, countMode, measure), [rows, effectiveRole, countMode, measure]);

  if (rows.length === 0) {
    return (
      <section aria-label="Cost vs. first-pass quality" className="border-t border-edge pt-7 tabular-nums">
        <h2 className="m-0 text-[19px] leading-tight font-semibold tracking-[-0.01em] text-foreground">Cost vs. first-pass quality</h2>
        <p role="status" className="caption m-0 py-3 text-muted-foreground">No step has run in this window.</p>
      </section>
    );
  }

  const measureHeader = measure === 'time' ? 'Time' : measure === 'tokens' ? 'Tokens' : 'Est. USD';
  const visibleRows = showLowSample ? [...table.primary, ...table.lowSample] : table.primary;
  const emptyMsg = table.lowSample.length > 0
    ? `All ${table.lowSample.length} routes have fewer than ${LOW_SAMPLE_BELOW} dispatches.`
    : 'No routes match this filter.';

  return (
    <section aria-label="Cost vs. first-pass quality" className="border-t border-edge pt-7 tabular-nums">
      <div className="mb-1.5 flex flex-wrap items-end justify-between gap-x-5 gap-y-3">
        <h2 className="m-0 text-[19px] leading-tight font-semibold tracking-[-0.01em] text-foreground">Cost vs. first-pass quality</h2>
        <SegmentedControl size="slim" pressedButtons aria-label="Step role" items={roleItems} value={effectiveRole} onValueChange={choose(STEP_ROLE_ITEMS, setRole)} />
      </div>
      <p className="mt-0.5 mb-5 text-[13.5px] text-muted-foreground">
        Each model starts at its first dispatch and moves to what a slice really cost once repairs were paid for.{' '}
        <strong className="font-medium text-foreground">Higher and farther left is better.</strong>
      </p>

      <FrontierPlotBlock frontier={frontier} />

      <div className="mt-9 mb-2 flex flex-wrap items-end justify-between gap-3">
        <h3 className="m-0 text-base leading-tight font-semibold text-foreground">Routes</h3>
        <div className="flex flex-wrap items-center gap-2">
          <SegmentedControl size="slim" pressedButtons aria-label="Count" items={COUNT_ITEMS} value={countMode} onValueChange={choose(COUNT_ITEMS, setCountMode)} />
          <SegmentedControl size="slim" pressedButtons aria-label="Measure" items={MEASURE_ITEMS} value={measure} onValueChange={choose(MEASURE_ITEMS, setMeasure)} />
        </div>
      </div>

      <div role="table" aria-label="Routes by spend, first pass solid, rework hatched">
        <EditorialBarHeader gridClass={ROUTES_GRID} subjectLabel="Step · route" ticks={table.ticks} columns={['Runs', '1st pass', 'Time', measureHeader, 'Tokens · cache']} />
        {visibleRows.length === 0
          ? <p role="status" className="caption m-0 border-b border-edge py-3 text-muted-foreground">{emptyMsg}</p>
          : visibleRows.map((item) => renderRouteRow(item, table.axisMax, countMode, measure))}
      </div>

      <LowSampleToggle count={table.lowSample.length} expanded={showLowSample} onToggle={() => setShowLowSample((prev) => !prev)} />
      <RoutesFooter totalDispatches={table.totalDispatches} totalCostUsd={table.totalCostUsd} />
    </section>
  );
}
