import { cn } from '../../ui/cn';
import { Icon } from '../relay/Icon';
import { ago } from '../work-index';
import { isOpenFinding, type ArchitectureFinding, type ArchitectureView } from './tone';
import { rankFindings } from './WorthFixingList';

interface HealthStripProps {
  readonly view: ArchitectureView;
}

const SPARK_W = 96;
const SPARK_H = 28;
const SPARK_PAD_X = 4;
const SPARK_PAD_Y = 5;

/** One sentence: is anything wrong, and where to start. Never calls the code fine without an AI quality check. */
function verdictOf(view: ArchitectureView, open: readonly ArchitectureFinding[]): string {
  const [first] = rankFindings(open);
  const { total, listed } = foundCount(view);
  const incomplete = total > listed;
  if (!first) {
    if (incomplete) return 'Unlisted items may still need attention even though no open fixes are shown.';
    if (!view.review) return 'Code quality has not been checked yet: no AI quality review has run.';
    return view.truncated
      ? 'No open fixes appear in this partial map.'
      : 'The last check left no open issues. It reads the likeliest trouble places, so it cannot rule them all out.';
  }
  const trouble = open.filter((finding) => finding.severity === 'trouble').length;
  const atLeast = incomplete ? 'At least ' : '';
  if (trouble > 0) return `${atLeast}${trouble} ${trouble === 1 ? 'trouble spot needs' : 'trouble spots need'} attention, starting with ${first.subject}.`;
  return `${atLeast}${open.length} ${open.length === 1 ? 'thing is' : 'things are'} worth a look, starting with ${first.subject}.`;
}

/** The latest finding count of each distinct commit, oldest first; the same count measured the same way at every point. */
function countsByCommit(history: ArchitectureView['history']): { readonly count: number; readonly scannedAt: number }[] {
  const byCommit = new Map<string, { readonly count: number; readonly scannedAt: number }>();
  for (const point of history) {
    if (point.commitSha === null || point.findingCount === undefined) continue;
    byCommit.delete(point.commitSha);
    byCommit.set(point.commitSha, { count: point.findingCount, scannedAt: point.scannedAt });
  }
  return [...byCommit.values()];
}

/** Everything the latest scan found, "Keep as-is" items and ones too many to send included: the count its history also
 *  keeps, which leaves out "May be fixed" ones. */
function foundCount(view: ArchitectureView): { readonly total: number; readonly listed: number; readonly comparable: boolean } {
  const latest = view.history.at(-1);
  const listed = view.findings.filter((finding) => finding.status !== 'may_be_fixed').length;
  if (latest?.findingCount === undefined || latest.findingCount < listed) return { total: listed, listed, comparable: false };
  return { total: latest.findingCount, listed, comparable: latest.commitSha !== null };
}

function trendInfo(history: ArchitectureView['history']) {
  const series = countsByCommit(history);
  if (series.length < 2) return null;
  const values = series.map((point) => point.count);
  const change = values[values.length - 1]! - values[0]!;
  const since = ago(series[0]!.scannedAt);
  const label = change === 0 ? `No change since ${since}` : `${Math.abs(change)} ${change < 0 ? 'fewer' : 'more'} than ${since}`;
  const tone: 'good' | 'warn' | 'flat' = change === 0 ? 'flat' : change < 0 ? 'good' : 'warn';
  return { label, tone, values };
}

function Sparkline({ values, tone }: NonNullable<ReturnType<typeof trendInfo>>) {
  const max = Math.max(...values);
  const span = max - Math.min(...values);
  const points = values.map((value, idx) => ({
    x: Number((SPARK_PAD_X + (idx / (values.length - 1)) * (SPARK_W - SPARK_PAD_X * 2)).toFixed(1)),
    y: span === 0 ? SPARK_H / 2 : Number((SPARK_PAD_Y + ((max - value) / span) * (SPARK_H - SPARK_PAD_Y * 2)).toFixed(1)),
  }));
  const path = points.map((pt, idx) => `${idx === 0 ? 'M' : 'L'}${pt.x} ${pt.y}`).join(' ');
  const last = points[points.length - 1]!;
  const endFill = tone === 'good' ? 'var(--success)' : tone === 'warn' ? 'var(--warning)' : 'var(--muted-foreground)';
  const shownDots = points.length <= 5 ? points.slice(0, -1) : [points[0]!, points[Math.floor(points.length / 2)]!];
  return (
    <svg className="h-7 w-24 shrink-0" viewBox={`0 0 ${SPARK_W} ${SPARK_H}`} role="img" aria-label={`Worth fixing over recent changes: ${values.join(', ')}`}>
      <path d={path} fill="none" stroke="var(--muted-foreground)" strokeOpacity={0.55} strokeWidth={1.75} strokeLinecap="round" strokeLinejoin="round" />
      {shownDots.map((pt, idx) => (
        <circle key={idx} cx={pt.x} cy={pt.y} r={2.5} fill="var(--muted-foreground)" />
      ))}
      <circle cx={last.x} cy={last.y} r={3.5} fill={endFill} />
    </svg>
  );
}

const LegendItem = ({ color, text }: { readonly color: string; readonly text: string }) => (
  <span className="inline-flex items-center gap-1.5">
    <i aria-hidden="true" className={cn('size-[7px] rounded-[2px]', color)} />
    {text}
  </span>
);

/** What has and has not been looked at. */
function CoverageCell({ view }: HealthStripProps) {
  return (
    <div data-coverage className="min-w-0 px-5 py-4">
      <div className="relay-overline text-muted-foreground">What was checked</div>
      <div className="mt-1.5 flex items-baseline gap-2 whitespace-nowrap">
        <b className="text-[28px] leading-8 font-semibold tracking-[-0.02em] text-foreground">{view.fileCount.toLocaleString('en-US')}</b>
        <span className="text-[13px] text-muted-foreground">{view.fileCount === 1 ? 'file scanned' : 'files scanned'}</span>
      </div>
      <div className="mt-2 text-xs text-foreground">
        {view.review ? `AI quality check ${ago(view.review.reviewedAt)}` : 'Run Update map for an AI quality review'}
      </div>
      <div className="mt-1 text-xs text-muted-foreground">
        {view.review
          ? 'The AI reads the likeliest trouble places, not every file.'
          : 'So far only import loops and outdated docs have been checked.'}
      </div>
      {view.cycleCount > 0 && (
        <div className="mt-2 text-xs text-muted-foreground">
          <LegendItem color="bg-warning" text={`${view.cycleCount} circular ${view.cycleCount === 1 ? 'import' : 'imports'}`} />
        </div>
      )}
    </div>
  );
}

/** How many conventions were judged good, and what the rest were judged. */
function verdictsOf(view: HealthStripProps['view']) {
  const patterns = view.patterns ?? [];
  const summary = view.patternSummary;
  const total = summary?.totalCount ?? patterns.length;
  const good = summary?.goodCount ?? patterns.filter((p) => p.status === 'good').length;
  const mixed = summary?.mixedCount ?? patterns.filter((p) => p.status === 'mixed').length;
  const rethink = total - good - mixed;
  const flagged = [rethink > 0 && `${rethink} worth rethinking`, mixed > 0 && `${mixed} mixed`].filter(Boolean).join(' · ');
  return { total, good, flagged };
}

function ConventionsCell({ view }: HealthStripProps) {
  const { total, good, flagged } = verdictsOf(view);
  return (
    <div className="min-w-0 border-t border-hairline px-5 py-4 md:border-t-0 md:border-l">
      <div className="relay-overline text-muted-foreground">Conventions</div>
      <div className="mt-1.5 flex items-baseline gap-2 whitespace-nowrap">
        <b className="text-[28px] leading-8 font-semibold tracking-[-0.02em] text-foreground">{good} of {total}</b>
        <span className="text-[13px] text-muted-foreground">good</span>
      </div>
      <div
        className="mt-3.5 grid h-2 gap-[3px]"
        style={{ gridTemplateColumns: `repeat(${total}, minmax(0, 1fr))` }}
        role="img"
        aria-label={`${good} conventions good${flagged ? `, ${flagged}` : ''}`}
      >
        {Array.from({ length: total }, (_, idx) => (
          <i key={idx} className={cn('block rounded-[4px]', idx < good ? 'bg-success' : 'bg-warning')} />
        ))}
      </div>
      <div className="mt-2 text-xs text-muted-foreground">
        <LegendItem color={flagged ? 'bg-warning' : 'bg-success'} text={flagged || 'All good'} />
      </div>
    </div>
  );
}

function findingBreakdown(open: number, kept: number, unlisted: number, gone: number): string[] {
  const openText = unlisted > 0 && open === 0 ? 'No open items shown' : `${open} open`;
  return [openText, kept > 0 && `${kept} kept as-is`, unlisted > 0 && `${unlisted} not listed`, gone > 0 && `${gone} may be fixed`]
    .filter((part) => typeof part === 'string');
}

function WorthFixingCell({ view, open }: HealthStripProps & { readonly open: number }) {
  // The number and its trend count the same things; what is still open is said separately.
  const { total, listed, comparable } = foundCount(view);
  const trend = comparable ? trendInfo(view.history) : null;
  const split = findingBreakdown(open, listed - open, total - listed, view.findings.length - listed);
  return (
    <div data-worth-fixing className="min-w-0 border-t border-hairline px-5 py-4 md:border-t-0 md:border-l">
      <div className="relay-overline text-muted-foreground">Worth fixing</div>
      <div className="mt-1.5 flex items-baseline gap-2 whitespace-nowrap">
        <b className="text-[28px] leading-8 font-semibold tracking-[-0.02em] text-foreground">{total}</b>
        <span className="text-[13px] text-muted-foreground">{total === 1 ? 'item' : 'items'} found</span>
      </div>
      {split.length > 1 && <div className="mt-1 text-xs text-muted-foreground">{split.join(' · ')}</div>}
      {trend && (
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
      )}
    </div>
  );
}

/** The verdict sentence over the summary; the Conventions cell appears once the AI review has found some. */
export function HealthStrip({ view }: HealthStripProps) {
  const open = view.findings.filter(isOpenFinding);
  const hasConventions = (view.patterns ?? []).length > 0;
  return (
    <section aria-label="Summary" className="overflow-hidden rounded-[var(--radius-lg)] border border-edge bg-card tabular-nums">
      <p data-verdict className="m-0 border-b border-hairline px-5 py-4 text-[15px] leading-[22px] font-semibold tracking-[-0.015em] text-foreground wrap-anywhere">
        {verdictOf(view, open)}
      </p>
      <div className={cn('grid grid-cols-1', hasConventions ? 'md:grid-cols-[1.15fr_1fr_1fr]' : 'md:grid-cols-[1.15fr_1fr]')}>
        <CoverageCell view={view} />
        {hasConventions && <ConventionsCell view={view} />}
        <WorthFixingCell view={view} open={open.length} />
      </div>
    </section>
  );
}
