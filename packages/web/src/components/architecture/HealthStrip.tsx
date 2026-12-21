import { cn } from '../../ui/cn';
import { Icon } from '../relay/Icon';
import type { ArchitectureView } from './tone';

interface HealthStripProps {
  readonly view: ArchitectureView;
}

const SPARK_W = 84;
const SPARK_H = 28;
const SPARK_PAD_X = 4;
const SPARK_PAD_Y = 5;

function trendInfo(view: ArchitectureView): {
  readonly label: string;
  readonly tone: 'good' | 'warn' | 'flat';
  readonly points: readonly { readonly x: number; readonly y: number; readonly value: number }[];
  readonly summary: string;
} {
  const series = view.history.length >= 2
    ? view.history.map((point) => point.troubleCount)
    : [view.troubleCount];
  const current = series[series.length - 1] ?? view.troubleCount;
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
  const period = view.windowDays === 7 ? 'last week' : view.windowDays === 90 ? '90d ago' : 'last month';
  const label = series.length < 2
    ? 'First snapshot in window'
    : current < baseline
      ? `Down from ${baseline} ${period}`
      : current > baseline
        ? `Up from ${baseline} ${period}`
        : `Steady at ${current}`;
  const tone = series.length < 2 || current === baseline ? 'flat' : current < baseline ? 'good' : 'warn';
  const summary = `Trouble spots over ${view.windowDays} days: ${series.join(', ')}`;
  return { label, tone, points, summary };
}

function Sparkline({ points, tone, summary }: ReturnType<typeof trendInfo>) {
  if (points.length === 0) return null;
  const path = points.map((pt, idx) => `${idx === 0 ? 'M' : 'L'}${pt.x} ${pt.y}`).join(' ');
  const last = points[points.length - 1]!;
  const endFill = tone === 'good' ? 'var(--success)' : tone === 'warn' ? 'var(--warning)' : 'var(--muted-foreground)';
  const shownDots = points.length <= 5 ? points.slice(0, -1) : [points[0]!, points[Math.floor(points.length / 2)]!];
  return (
    <svg className="h-7 w-[84px] shrink-0" viewBox={`0 0 ${SPARK_W} ${SPARK_H}`} role="img" aria-label={summary}>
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

function StructureNote({ view }: HealthStripProps) {
  const doc = view.outdatedDocs[0];
  if (doc !== undefined) {
    return (
      <div className="mt-2.5 truncate text-xs text-muted-foreground">
        <span className="border-b border-hairline text-foreground">{doc.path}</span> needs a refresh
      </div>
    );
  }
  const cycle = view.cycles[0];
  if (cycle !== undefined && cycle.length > 0) {
    return (
      <div className="mt-2.5 truncate text-xs text-warning">
        {cycle.slice(0, 3).join(' ↔ ')}
      </div>
    );
  }
  return <div className="mt-2.5 text-xs text-muted-foreground">No circular imports or stale docs</div>;
}

/** 3-cell Architecture health summary strip: segmented health bar, trouble-spot sparkline, and structure/doc counts. */
export function HealthStrip({ view }: HealthStripProps) {
  const trend = trendInfo(view);
  const troubleUnit = view.troubleCount === 1 ? 'file slowing builds' : 'files slowing builds';
  const docUnit = view.outdatedDocCount === 1 ? 'outdated doc' : 'outdated docs';
  const barLabel = `${view.healthPct}% clean, ${view.watchPct}% worth a look, ${view.troublePct}% slowing builds`;
  return (
    <section
      aria-label="Health summary"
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

      <div className="min-w-0 border-t border-hairline px-5 py-4 md:border-t-0 md:border-l">
        <div className="relay-overline text-muted-foreground">Trouble spots</div>
        <div className="mt-1.5 flex items-baseline gap-2 whitespace-nowrap">
          <b className="text-[28px] leading-8 font-semibold tracking-[-0.02em] text-foreground">{view.troubleCount}</b>
          <span className="text-[13px] text-muted-foreground">{troubleUnit}</span>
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

      <div className="min-w-0 border-t border-hairline px-5 py-4 md:border-t-0 md:border-l">
        <div className="relay-overline text-muted-foreground">Structure &amp; docs</div>
        <div className="mt-1.5 flex gap-[22px]">
          <div className={cn(view.cycleCount > 0 && 'text-warning')}>
            <b className="block text-[28px] leading-8 font-semibold">{view.cycleCount}</b>
            <span className="text-[13px] text-muted-foreground">circular imports</span>
          </div>
          <div className={cn(view.outdatedDocCount > 0 && 'text-warning')}>
            <b className="block text-[28px] leading-8 font-semibold">{view.outdatedDocCount}</b>
            <span className="text-[13px] text-muted-foreground">{docUnit}</span>
          </div>
        </div>
        <StructureNote view={view} />
      </div>
    </section>
  );
}
