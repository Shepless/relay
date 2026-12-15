import type { RpcOutput } from '@relay-v3/contract';
import type { ReactNode } from 'react';
import { Badge } from '../relay/Badge';
import { Panel } from '../relay/Panel';
import { DASH, checkRunPhaseLabel, span } from './format';
import { ReportNote } from './ReportNote';

type CheckStat = RpcOutput<'efficiency.report'>['checkStats'][number];

const CHECK_HEAD = ['Command', 'Phase', 'Runs', 'Passed', 'Failed', 'Timed out', 'Duration', 'Max', 'Lease wait', 'CPU budget', 'Parallelism', 'Peak RSS', 'Peak procs'];
const Cell = ({ children }: { readonly children: ReactNode }) => <td className="px-3 py-2 whitespace-nowrap first:pl-4">{children}</td>;
const fixed = (value: number | null): string => (value === null ? DASH : value.toFixed(1));

/** A check command in monospace, led by a muted `folder/` when it ran outside the repository root. */
export function CheckCommand({ cwd, command }: { readonly cwd?: string | undefined; readonly command: string }) {
  return (
    <span className="font-mono">
      {cwd === undefined || cwd === '.' ? null : <span className="text-muted-foreground">{cwd}/</span>}
      {command}
    </span>
  );
}

function CheckRow({ stat }: { readonly stat: CheckStat }) {
  return (
    <tr className="border-t border-border">
      <Cell><CheckCommand cwd={stat.cwd} command={stat.command} /></Cell>
      <Cell><Badge variant="outline">{checkRunPhaseLabel(stat.phase)}</Badge></Cell>
      <Cell>{stat.runs}</Cell>
      <Cell>{stat.passed}</Cell>
      <Cell>{stat.failed}</Cell>
      <Cell>{stat.timedOut}</Cell>
      <Cell>{span(stat.avgDurationMs)}</Cell>
      <Cell>{span(stat.maxDurationMs)}</Cell>
      <Cell>{span(stat.avgLeaseWaitMs)}</Cell>
      <Cell>{fixed(stat.avgCpuBudget)}</Cell>
      <Cell>{fixed(stat.cpuParallelism)}</Cell>
      <Cell>{stat.peakRssMb === null ? DASH : `${stat.peakRssMb} MB`}</Cell>
      <Cell>{stat.peakProcs ?? DASH}</Cell>
    </tr>
  );
}

/** Each check command's runs, outcomes and resource telemetry, one row per phase: merge retests are told apart from initial runs and baselines. */
export function CheckTelemetry({ stats }: { readonly stats: readonly CheckStat[] }) {
  return (
    <Panel title="Check telemetry" count={stats.length}>
      {stats.length === 0 ? <ReportNote>No check runs in this window.</ReportNote> : (
        <div className="overflow-x-auto">
          <table aria-label="Check telemetry" className="w-full border-collapse text-left text-xs">
            <thead>
              <tr className="text-muted-foreground">
                {CHECK_HEAD.map((cell) => <th key={cell} scope="col" className="px-3 py-2 font-medium whitespace-nowrap first:pl-4">{cell}</th>)}
              </tr>
            </thead>
            <tbody className="tabular-nums">{stats.map((stat) => <CheckRow key={`${stat.cwd ?? '.'}/${stat.command}/${stat.phase}`} stat={stat} />)}</tbody>
          </table>
        </div>
      )}
    </Panel>
  );
}
