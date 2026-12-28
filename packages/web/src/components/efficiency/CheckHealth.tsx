import type { RpcOutput } from '@relay-v3/contract';
import { useEffect, useState, type ReactNode } from 'react';
import { useTransport } from '../../transport/react';
import { CheckCommand } from './CheckTelemetry';
import { clockSpan } from './format';
import { ago } from '../work-index';

type Health = RpcOutput<'efficiency.report'>['checkHealth'];

function Line({ label, subject, figure }: { readonly label: string; readonly subject: ReactNode; readonly figure: string }) {
  return (
    <li className="flex flex-col gap-0.5 border-b border-edge py-2.5 sm:flex-row sm:items-baseline sm:gap-4">
      <span className="shrink-0 text-xs text-muted-foreground sm:w-32">{label}</span>
      <span className="min-w-0 flex-1 wrap-anywhere text-[12.5px] text-foreground">{subject}</span>
      <span className="shrink-0 text-[12.5px] text-foreground sm:text-right">{figure}</span>
    </li>
  );
}

/** Machine names for the ids in `machines`; one read, only when a machine is listed. An id with no name found shows as a plain label. */
function useMachineNames(ids: readonly string[]): ReadonlyMap<string, string> {
  const socket = useTransport();
  const [names, setNames] = useState<ReadonlyMap<string, string>>(new Map());
  const wanted = ids.length > 0;
  useEffect(() => {
    if (!wanted) return;
    let live = true;
    void socket.call('global.workers', { op: 'list' }).then(
      (state) => { if (live) setNames(new Map(state.workers.map((worker) => [worker.id, worker.name]))); },
      () => undefined,
    );
    return () => { live = false; };
  }, [socket, wanted]);
  return names;
}

/** Check Health beside the check timings: figures only, the same ones Lead reads from `efficiency_report`. */
export function CheckHealth({ health }: { readonly health: Health }) {
  const { waits, slowdowns, flakes } = health;
  const machines = health.machines ?? [];
  const names = useMachineNames(machines.map((machine) => machine.workerId));
  return (
    <section aria-label="Check health" className="pt-8 tabular-nums">
      <h3 className="m-0 mb-2 text-base leading-tight font-semibold text-foreground">Check health</h3>
      {waits.length + slowdowns.length + flakes.length + machines.length === 0 ? (
        <p role="status" className="caption m-0 py-3 text-muted-foreground">No waiting, slowdown or flaky test found in recent checks.</p>
      ) : (
        <ul className="m-0 list-none p-0">
          {waits.map((item) => (
            <Line
              key={`wait ${item.cwd} ${item.command}`}
              label="Mostly waiting"
              subject={<CheckCommand cwd={item.cwd} command={item.command} />}
              figure={`${item.cpuParallelism.toFixed(1)} of ${item.avgCpuBudget.toFixed(1)} processors · ${clockSpan(item.avgDurationMs)} avg`}
            />
          ))}
          {slowdowns.map((item) => (
            <Line
              key={`slow ${item.cwd} ${item.command}`}
              label="Slower"
              subject={<CheckCommand cwd={item.cwd} command={item.command} />}
              figure={`${clockSpan(item.baselineMs)} → ${clockSpan(item.recentMs)}`}
            />
          ))}
          {flakes.map((item) => (
            <Line
              key={item.file}
              label="Flaky this week"
              subject={<span className="font-mono">{item.file}</span>}
              figure={`${item.slices} slices, passed with nothing changed`}
            />
          ))}
          {machines.map((item) => (
            <Line
              key={`machine ${item.workerId}`}
              label="Fails checks that pass on another computer"
              subject={names.get(item.workerId) ?? 'A worker computer that is no longer listed'}
              figure={`${item.slices} ${item.slices === 1 ? 'slice' : 'slices'} affected · last ${ago(item.lastSeenAt)}`}
            />
          ))}
        </ul>
      )}
    </section>
  );
}
