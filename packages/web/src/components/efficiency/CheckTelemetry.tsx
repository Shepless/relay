import type { RpcOutput } from '@relay-v3/contract';
import { useState, type ReactNode } from 'react';
import { cn } from '../../ui/cn';
import { Badge } from '../relay/Badge';
import { Icon } from '../relay/Icon';
import { FlatGroup, FlatList, FlatListRow } from '../relay/Panel';
import { DASH, checkRunPhaseLabel, span } from './format';
import { ReportNote } from './ReportNote';

type CheckStat = RpcOutput<'efficiency.report'>['checkStats'][number];

const HEADERS = ['Command', 'Runs', 'Duration', 'Lease wait', 'CPU', 'Peak RAM'] as const;
const DESKTOP_GRID = 'md:grid-cols-[minmax(0,2.2fr)_minmax(0,1.3fr)_minmax(0,1fr)_minmax(0,0.8fr)_minmax(0,1fr)_minmax(0,0.9fr)_1.75rem]';
const fixed = (value: number | null): string => (value === null ? DASH : value.toFixed(1));
const rowKeyOf = (stat: CheckStat): string => `${stat.cwd ?? '.'}/${stat.command}/${stat.phase}`;

/** A check command in monospace, led by a muted `folder/` when it ran outside the repository root. */
export function CheckCommand({ cwd, command }: { readonly cwd?: string | undefined; readonly command: string }) {
  return (
    <span className="font-mono">
      {cwd === undefined || cwd === '.' ? null : <span className="text-muted-foreground">{cwd}/</span>}
      {command}
    </span>
  );
}

function CommandBadges({ stat }: { readonly stat: CheckStat }) {
  return (
    <>
      <Badge variant="outline">{checkRunPhaseLabel(stat.phase)}</Badge>
      {stat.failed > 0 && <Badge variant="outline" className="border-destructive/40 text-destructive">{`${stat.failed} failed`}</Badge>}
    </>
  );
}

function DesktopCell({ primary, sub }: { readonly primary: ReactNode; readonly sub: ReactNode }) {
  return (
    <span className="flex min-w-0 flex-col text-[13px] leading-[18px] text-foreground tabular-nums">
      <span className="truncate">{primary}</span>
      <span className="truncate text-xs leading-[18px] text-muted-foreground">{sub}</span>
    </span>
  );
}

function DetailFact({ label, value }: { readonly label: string; readonly value: ReactNode }) {
  return (
    <div className="min-w-0">
      <dt className="text-xs leading-[18px] text-muted-foreground">{label}</dt>
      <dd className="m-0 wrap-anywhere text-[13px] leading-[18px] text-foreground tabular-nums">{value}</dd>
    </div>
  );
}

function CheckDetail({ stat }: { readonly stat: CheckStat }) {
  return (
    <dl className="mx-4 mt-0 mb-2 grid grid-cols-2 gap-x-4 gap-y-2 rounded-md bg-composer px-3 py-3 md:mx-3 md:grid-cols-5 md:px-4">
      <DetailFact label="CPU budget" value={stat.avgCpuBudget === null ? DASH : `${fixed(stat.avgCpuBudget)} cores`} />
      <DetailFact label="Parallelism" value={fixed(stat.cpuParallelism)} />
      <DetailFact label="Peak procs" value={stat.peakProcs ?? DASH} />
      <DetailFact label="Timed out" value={`${stat.timedOut} of ${stat.runs}`} />
      <DetailFact label="Runs in" value={<span className="font-mono">{stat.cwd === undefined || stat.cwd === '.' ? './' : `${stat.cwd}/`}</span>} />
    </dl>
  );
}

/** The row's accessible name: its cells are a visual table without column semantics, so it is spoken once from one line. */
function spokenRowOf(stat: CheckStat, summary: string): string {
  const command = stat.cwd === undefined || stat.cwd === '.' ? stat.command : `${stat.cwd}/${stat.command}`;
  const failed = stat.failed > 0 ? ` · ${stat.failed} failed` : '';
  return `${command} · ${checkRunPhaseLabel(stat.phase)}${failed} · ${summary}`;
}

function CheckRow({ stat, expanded, onToggle }: { readonly stat: CheckStat; readonly expanded: boolean; readonly onToggle: () => void }) {
  const peakRam = stat.peakRssMb === null ? DASH : `${stat.peakRssMb} MB`;
  const runsWord = stat.runs === 1 ? 'run' : 'runs';
  const summary = `${stat.runs} ${runsWord} · avg ${span(stat.avgDurationMs)} (max ${span(stat.maxDurationMs)}) · wait ${span(stat.avgLeaseWaitMs)} · ${peakRam}`;
  return (
    <FlatListRow className="before:left-4 md:before:right-3 md:before:left-3">
      <button
        type="button"
        aria-expanded={expanded}
        aria-label={spokenRowOf(stat, summary)}
        onClick={onToggle}
        className={cn(
          'touch-row grid w-full min-w-0 cursor-pointer grid-cols-[minmax(0,1fr)_auto] items-center gap-3 px-4 py-2 text-left outline-none focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-primary max-md:active:bg-foreground/12 md:min-h-12 md:rounded-md md:px-3',
          DESKTOP_GRID,
        )}
      >
        <span className="hidden md:contents">
          <span className="flex min-w-0 items-center gap-2 text-[13px] leading-[18px]">
            <span className="min-w-0 truncate"><CheckCommand cwd={stat.cwd} command={stat.command} /></span>
            <CommandBadges stat={stat} />
          </span>
          <DesktopCell
            primary={stat.runs}
            sub={
              <>
                <span className={stat.passed > 0 ? 'text-success' : undefined}>{`${stat.passed} pass`}</span>
                {' · '}
                <span className={stat.failed > 0 ? 'text-destructive' : undefined}>{`${stat.failed} fail`}</span>
                {' · '}
                <span className={stat.timedOut > 0 ? 'text-warning' : undefined}>{`${stat.timedOut} timeout`}</span>
              </>
            }
          />
          <DesktopCell primary={span(stat.avgDurationMs)} sub={`max ${span(stat.maxDurationMs)}`} />
          <DesktopCell primary={span(stat.avgLeaseWaitMs)} sub="avg" />
          <DesktopCell
            primary={stat.avgCpuBudget === null ? DASH : `${fixed(stat.avgCpuBudget)} cpu`}
            sub={stat.cpuParallelism === null ? `${DASH} parallel` : `×${fixed(stat.cpuParallelism)} parallel`}
          />
          <DesktopCell primary={peakRam} sub={stat.peakProcs === null ? `${DASH} procs` : `${stat.peakProcs} procs`} />
        </span>
        <span className="flex min-w-0 flex-col md:hidden">
          <span className="flex min-w-0 items-center gap-2 text-[13px] leading-[18px]">
            <span className="min-w-0 truncate"><CheckCommand cwd={stat.cwd} command={stat.command} /></span>
            <CommandBadges stat={stat} />
          </span>
          <span className="truncate text-xs leading-[18px] text-muted-foreground tabular-nums">{summary}</span>
        </span>
        <Icon name="chevron-right" className={cn('justify-self-end text-muted-foreground transition-transform duration-150', expanded && 'rotate-90')} />
      </button>
      {expanded && <CheckDetail stat={stat} />}
    </FlatListRow>
  );
}

/** Each check command's runs, outcomes and resource telemetry, one row per phase: merge retests are told apart from initial runs and baselines. */
export function CheckTelemetry({ stats }: { readonly stats: readonly CheckStat[] }) {
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(() => new Set());
  const toggle = (key: string) => {
    setExpanded((current) => {
      const next = new Set(current);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };
  return (
    <FlatGroup label="Check telemetry" count={stats.length} className="max-md:-mx-4">
      {stats.length === 0 ? <ReportNote>No check runs in this window.</ReportNote> : (
        <>
          <div aria-hidden="true" className={cn('hidden h-7 items-center gap-3 md:-mx-3 md:grid md:px-3', DESKTOP_GRID)}>
            {HEADERS.map((label) => (
              <span key={label} className="truncate relay-overline text-muted-foreground">{label}</span>
            ))}
            <span />
          </div>
          <FlatList aria-label="Check telemetry">
            {stats.map((stat) => {
              const key = rowKeyOf(stat);
              return <CheckRow key={key} stat={stat} expanded={expanded.has(key)} onToggle={() => toggle(key)} />;
            })}
          </FlatList>
        </>
      )}
    </FlatGroup>
  );
}
