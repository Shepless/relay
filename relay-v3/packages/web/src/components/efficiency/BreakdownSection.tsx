import type { ChartSpec, RpcOutput } from '@relay-v3/contract';
import type { ReactNode } from 'react';
import { Card } from '../../ui/card';
import { Chart } from '../ChartBlock';
import { CostSourceBadge, costText } from './CostSourceBadge';

type Report = RpcOutput<'efficiency.report'>;
type Spend = Report['spend'];
type TimeSplit = Report['timeSplit'];

const PHASE: Readonly<Record<Spend['phases'][number]['phase'], string>> = {
  build: 'Build', review: 'Review', repair: 'Repair', test: 'Tests', merge: 'Merge',
  playbook: 'Playbooks', release: 'Release', worker: 'Workers', lead_chat: 'Lead chat',
};
const CATEGORY: Readonly<Record<Spend['categories'][number]['category'], string>> = {
  delivery: 'Delivery', playbook: 'Playbooks', release: 'Release', worker: 'Workers', lead_chat: 'Lead chat',
};
const TIME_PARTS: readonly { readonly key: keyof TimeSplit; readonly label: string }[] = [
  { key: 'llmActiveMs', label: 'Model working' },
  { key: 'initialCheckMs', label: 'Initial checks' },
  { key: 'mergeRetestMs', label: 'Merge retests' },
  { key: 'checkLeaseWaitMs', label: 'Waiting for lease' },
  { key: 'queueWaitMs', label: 'Queue wait' },
  { key: 'holdWaitMs', label: 'Hold wait' },
];
const round2 = (value: number): number => Math.round(value * 100) / 100;

function Panel({ title, empty, children }: { readonly title: string; readonly empty: string | null; readonly children: ReactNode }) {
  return (
    <Card role="region" aria-label={title} className="min-w-0 gap-0 overflow-hidden py-0">
      <h2 className="px-3.5 py-3 text-sm font-semibold sm:px-5">{title}</h2>
      {empty === null ? children : <p className="border-t px-3.5 py-3 text-sm text-muted-foreground sm:px-5">{empty}</p>}
    </Card>
  );
}

/** Spend per delivery phase and per kind of work as one chart (reported dollars beside estimated) and a list that names each kind's source. */
function SpendPanel({ spend }: { readonly spend: Spend }) {
  const phases = spend.phases.filter((row) => row.dispatches > 0 || row.costUsd > 0);
  const spec: ChartSpec = {
    type: 'hbar', title: 'Spend by phase', unit: 'USD', x: phases.map((row) => PHASE[row.phase]),
    series: [
      { name: 'Reported', values: phases.map((row) => round2(row.reportedCostUsd)) },
      { name: 'Estimated', values: phases.map((row) => round2(row.estimatedCostUsd)) },
    ],
  };
  return (
    <Panel title="Spend by category and phase" empty={phases.length === 0 ? 'No spend in this window yet.' : null}>
      <div className="border-t p-3 sm:px-5"><Chart spec={spec} /></div>
      <ul aria-label="Spend by kind of work" className="divide-y border-t">
        {spend.categories.map((row) => (
          <li key={row.category} className="flex items-center justify-between gap-3 px-3.5 py-2 text-sm sm:px-5">
            <span className="min-w-0 truncate">{CATEGORY[row.category]}</span>
            <span className="flex shrink-0 items-center gap-1.5">
              <span className={row.costSource === 'unknown' ? 'text-muted-foreground' : 'tabular-nums'}>{costText(row.costUsd, row.costSource)}</span>
              <CostSourceBadge source={row.costSource} />
            </span>
          </li>
        ))}
      </ul>
    </Panel>
  );
}

/** Where delivery time went: model time, initial checks apart from merge retests, and the waits for a lease, the queue and holds. */
function TimePanel({ timeSplit }: { readonly timeSplit: TimeSplit }) {
  const parts = TIME_PARTS.map((part) => ({ label: part.label, ms: timeSplit[part.key] }));
  const peak = Math.max(...parts.map((part) => part.ms));
  // seconds while the biggest part is under a minute, else minutes, so a short window does not round every bar to 0
  const [unit, per] = peak < 60_000 ? (['s', 1_000] as const) : (['min', 60_000] as const);
  const spec: ChartSpec = { type: 'hbar', title: 'Delivery time split', unit, x: parts.map((part) => part.label), series: [{ name: 'Time', values: parts.map((part) => round2(part.ms / per)) }] };
  return (
    <Panel title="Delivery time split" empty={peak === 0 ? 'No delivery time recorded in this window yet.' : null}>
      <div className="border-t p-3 sm:px-5"><Chart spec={spec} /></div>
    </Panel>
  );
}

/** What the window cost and where its time went, side by side on desktop and stacked at 390px. */
export function BreakdownSection({ spend, timeSplit }: { readonly spend: Spend; readonly timeSplit: TimeSplit }) {
  return (
    <section aria-label="Breakdown" className="grid gap-3 lg:grid-cols-2">
      <SpendPanel spend={spend} />
      <TimePanel timeSplit={timeSplit} />
    </section>
  );
}
