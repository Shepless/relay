import { cn } from '../../ui/cn';
import { Icon } from '../relay/Icon';
import type { ArchitectureView } from './tone';

interface HealthStripProps {
  readonly view: ArchitectureView;
}

const SPARK_W = 96;
const SPARK_H = 28;
const SPARK_PAD_X = 4;
const SPARK_PAD_Y = 5;

function trendInfo(view: ArchitectureView, activeCount: number): {
  readonly label: string;
  readonly tone: 'good' | 'warn' | 'flat';
  readonly points: readonly { readonly x: number; readonly y: number; readonly value: number }[];
  readonly summary: string;
} {
  const series = view.history.length >= 2
    ? view.history.map((point) => point.troubleCount)
    : [activeCount];
  const current = series[series.length - 1] ?? activeCount;
  const baseline = series[0] ?? current;
  const min = Math.min(...series);
  const max = Math.max(...series);
  const span = Math.max(1, max - min);
  const points = series.map((value, idx) => {
    const x = series.length === 1
      ? SPARK_W / 2
      : SPARK_PAD_X + (idx / (series.length - 1)) * (SPARK_W - SPARK_PAD_X * 2);
    const y = max === min
      ? SPARK_H / 2
      : SPARK_PAD_Y + ((max - value) / span) * (SPARK_H - SPARK_PAD_Y * 2);
    return { x: Number(x.toFixed(1)), y: Number(y.toFixed(1)), value };
  });
  const label = series.length < 2
    ? 'First snapshot in window'
    : current < baseline
      ? `Down from ${baseline}`
      : current > baseline
        ? `Up from ${baseline}`
        : `Steady at ${current}`;
  const tone = series.length < 2 || current === baseline ? 'flat' : current < baseline ? 'good' : 'warn';
  const summary = `Worth fixing over ${view.windowDays} days: ${series.join(', ')}`;
  return { label, tone, points, summary };
}

function Sparkline({ points, tone, summary }: ReturnType<typeof trendInfo>) {
  if (points.length === 0) return null;
  const path = points.map((pt, idx) => `${idx === 0 ? 'M' : 'L'}${pt.x} ${pt.y}`).join(' ');
  const last = points[points.length - 1]!;
  const endFill = tone === 'good' ? 'var(--success)' : tone === 'warn' ? 'var(--warning)' : 'var(--muted-foreground)';
  const shownDots = points.length <= 5 ? points.slice(0, -1) : [points[0]!, points[Math.floor(points.length / 2)]!];
  return (
    <svg className="h-7 w-24 shrink-0" viewBox={`0 0 ${SPARK_W} ${SPARK_H}`} role="img" aria-label={summary}>
      {points.length >= 2 && (
        <path
          d={path}
          fill="none"
          stroke="var(--muted-foreground)"
          strokeOpacity={0.55}
          strokeWidth={1.75}
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      )}
      {shownDots.map((pt, idx) => (
        <circle key={idx} cx={pt.x} cy={pt.y} r={2.5} fill="var(--muted-foreground)" />
      ))}
      <circle cx={last.x} cy={last.y} r={3.5} fill={endFill} />
    </svg>
  );
}

function patternCounts(view: ArchitectureView): {
  readonly consistent: number;
  readonly total: number;
  readonly drifting: number;
} {
  if (view.patternSummary) {
    return {
      consistent: view.patternSummary.consistentCount,
      total: view.patternSummary.totalCount,
      drifting: view.patternSummary.driftingCount,
    };
  }
  const patterns = view.patterns ?? [];
  const consistent = patterns.filter((p) => p.status === 'consistent').length;
  const drifting = patterns.filter((p) => p.status === 'drifting').length;
  return { consistent, total: patterns.length, drifting };
}

function PatternsCell({ view }: HealthStripProps) {
  const patterns = patternCounts(view);
  const patternBarLabel = patterns.total > 0
    ? `${patterns.consistent} patterns consistent, ${patterns.drifting} drifting`
    : 'No patterns mapped yet';
  const patternNote = patterns.total === 0
    ? { text: 'No patterns mapped yet', color: 'bg-muted-foreground/50' }
    : patterns.drifting > 0
      ? { text: `${patterns.drifting} ${patterns.drifting === 1 ? 'pattern' : 'patterns'} drifting`, color: 'bg-warning' }
      : { text: 'All patterns consistent', color: 'bg-success' };
  const cycleNote = view.cycleCount > 0
    ? { text: `${view.cycleCount} circular ${view.cycleCount === 1 ? 'import' : 'imports'}`, color: 'bg-warning' }
    : { text: '0 circular imports', color: 'bg-success' };
  return (
    <div className="min-w-0 border-t border-hairline px-5 py-4 md:border-t-0 md:border-l">
      <div className="relay-overline text-muted-foreground">Patterns &amp; boundaries</div>
      <div className="mt-1.5 flex items-baseline gap-2 whitespace-nowrap">
        <b className="text-[28px] leading-8 font-semibold tracking-[-0.02em] text-foreground">
          {patterns.total > 0 ? `${patterns.consistent} of ${patterns.total}` : '—'}
        </b>
        <span className="text-[13px] text-muted-foreground">{patterns.total > 0 ? 'consistent' : 'not mapped'}</span>
      </div>
      {patterns.total > 0 ? (
        <div
          className="mt-3.5 grid h-2 gap-[3px]"
          style={{ gridTemplateColumns: `repeat(${patterns.total}, minmax(0, 1fr))` }}
          role="img"
          aria-label={patternBarLabel}
        >
          {Array.from({ length: patterns.consistent }, (_, idx) => (
            <i key={`c-${idx}`} className="block rounded-[4px] bg-success" />
          ))}
          {Array.from({ length: patterns.drifting }, (_, idx) => (
            <i key={`d-${idx}`} className="block rounded-[4px] bg-warning" />
          ))}
        </div>
      ) : (
        <div className="mt-3.5 h-2 rounded-[4px] bg-track" role="img" aria-label={patternBarLabel} />
      )}
      <div className="mt-2 flex flex-wrap gap-x-3.5 gap-y-1 text-xs text-muted-foreground">
        <span className="inline-flex items-center gap-1.5">
          <i aria-hidden="true" className={cn('size-[7px] rounded-[2px]', patternNote.color)} />
          {patternNote.text}
        </span>
        <span className="inline-flex items-center gap-1.5">
          <i aria-hidden="true" className={cn('size-[7px] rounded-[2px]', cycleNote.color)} />
          {cycleNote.text}
        </span>
      </div>
    </div>
  );
}

/** 3-cell Architecture v3 summary strip: Codebase health, Patterns & boundaries, and Worth fixing with sparkline. */
export function HealthStrip({ view }: HealthStripProps) {
  const activeCount = view.findings.filter((finding) => !finding.keptAsIs).length;
  const trend = trendInfo(view, activeCount);
  const itemUnit = activeCount === 1 ? 'item' : 'items';
  const barLabel = `${view.healthPct}% clean, ${view.watchPct}% worth a look, ${view.troublePct}% slowing builds`;
  return (
    <section
      aria-label="Summary"
      className="grid grid-cols-1 overflow-hidden rounded-[var(--radius-lg)] border border-edge bg-card tabular-nums md:grid-cols-[1.15fr_1fr_1fr]"
    >
      <div className="min-w-0 px-5 py-4">
        <div className="relay-overline text-muted-foreground">Codebase health</div>
        <div className="mt-1.5 flex items-baseline gap-2 whitespace-nowrap">
          <b className="text-[28px] leading-8 font-semibold tracking-[-0.02em] text-foreground">{view.healthPct}%</b>
          <span className="text-[13px] text-muted-foreground">clean</span>
        </div>
        <div className="mt-3.5 flex h-2 gap-[3px]" role="img" aria-label={barLabel}>
          {view.healthPct > 0 && <i className="block rounded-[4px] bg-success" style={{ flexGrow: view.healthPct }} />}
          {view.watchPct > 0 && <i className="block rounded-[4px] bg-warning" style={{ flexGrow: view.watchPct }} />}
          {view.troublePct > 0 && <i className="block rounded-[4px] bg-destructive" style={{ flexGrow: view.troublePct }} />}
        </div>
        <div className="mt-2 flex flex-wrap gap-x-3.5 gap-y-1 text-xs text-muted-foreground">
          <span className="inline-flex items-center gap-1.5">
            <i aria-hidden="true" className="size-[7px] rounded-[2px] bg-warning" />
            {view.watchPct}% worth a look
          </span>
          <span className="inline-flex items-center gap-1.5">
            <i aria-hidden="true" className="size-[7px] rounded-[2px] bg-destructive" />
            {view.troublePct}% slowing builds
          </span>
        </div>
      </div>

      <PatternsCell view={view} />

      <div className="min-w-0 border-t border-hairline px-5 py-4 md:border-t-0 md:border-l">
        <div className="relay-overline text-muted-foreground">Worth fixing</div>
        <div className="mt-1.5 flex items-baseline gap-2 whitespace-nowrap">
          <b className="text-[28px] leading-8 font-semibold tracking-[-0.02em] text-foreground">{activeCount}</b>
          <span className="text-[13px] text-muted-foreground">{itemUnit}</span>
        </div>
        <div className="mt-2.5 flex items-center justify-between gap-3">
          <div className={cn(
            'inline-flex items-center gap-1.5 text-xs whitespace-nowrap',
            trend.tone === 'good' ? 'text-success' : trend.tone === 'warn' ? 'text-warning' : 'text-muted-foreground',
          )}>
            {trend.tone === 'good' && <Icon name="trending-down" size={14} />}
            {trend.tone === 'warn' && <Icon name="triangle-alert" size={14} />}
            <span>{trend.label}</span>
          </div>
          <Sparkline {...trend} />
        </div>
      </div>
    </section>
  );
}
