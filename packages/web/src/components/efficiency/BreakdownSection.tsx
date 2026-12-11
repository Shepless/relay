import type { ChartSpec, RpcOutput } from '@relay-v3/contract';
import { ChartPanel } from '../ChartBlock';
import { Panel, PanelRow } from '../relay/Panel';
import { CostSourceBadge, costText } from './CostSourceBadge';
import { ReportNote } from './ReportNote';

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

/** Spend per delivery phase as one chart: reported dollars beside estimated. */
function SpendChart({ spend }: { readonly spend: Spend }) {
  const phases = spend.phases.filter((row) => row.dispatches > 0 || row.costUsd > 0);
  if (phases.length === 0) return <Panel title="Spend by phase"><ReportNote>No spend in this window yet.</ReportNote></Panel>;
  const spec: ChartSpec = {
    type: 'hbar', title: 'Spend by phase', unit: 'USD', x: phases.map((row) => PHASE[row.phase]),
    series: [
      { name: 'Reported', values: phases.map((row) => round2(row.reportedCostUsd)) },
      { name: 'Estimated', values: phases.map((row) => round2(row.estimatedCostUsd)) },
    ],
  };
  return <ChartPanel spec={spec} />;
}

/** Spend per kind of work, each row naming where its figure came from. */
function SpendByKind({ spend }: { readonly spend: Spend }) {
  return (
    <Panel title="Spend by kind of work" count={spend.categories.length}>
      {spend.categories.map((row) => (
        <PanelRow key={row.category}>
          <span className="label min-w-0 flex-1 truncate">{CATEGORY[row.category]}</span>
          <span className="flex shrink-0 items-center gap-1.5">
            <span className={row.costSource === 'unknown' ? 'small text-muted-foreground' : 'small tabular-nums'}>{costText(row.costUsd, row.costSource)}</span>
            <CostSourceBadge source={row.costSource} />
          </span>
        </PanelRow>
      ))}
    </Panel>
  );
}

/** Where delivery time went: model time, initial checks apart from merge retests, and the waits for a lease, the queue and holds. */
function TimeChart({ timeSplit }: { readonly timeSplit: TimeSplit }) {
  const parts = TIME_PARTS.map((part) => ({ label: part.label, ms: timeSplit[part.key] }));
  const peak = Math.max(...parts.map((part) => part.ms));
  if (peak === 0) return <Panel title="Delivery time split"><ReportNote>No delivery time recorded in this window yet.</ReportNote></Panel>;
  // seconds while the biggest part is under a minute, else minutes, so a short window does not round every bar to 0
  const [unit, per] = peak < 60_000 ? (['s', 1_000] as const) : (['min', 60_000] as const);
  const spec: ChartSpec = { type: 'hbar', title: 'Delivery time split', unit, x: parts.map((part) => part.label), series: [{ name: 'Time', values: parts.map((part) => round2(part.ms / per)) }] };
  return <ChartPanel spec={spec} />;
}

/** What the window cost and where its time went: the two charts side by side on desktop and stacked at 390px, then spend by kind of work. */
export function BreakdownSection({ spend, timeSplit }: { readonly spend: Spend; readonly timeSplit: TimeSplit }) {
  return (
    <>
      <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
        <SpendChart spend={spend} />
        <TimeChart timeSplit={timeSplit} />
      </div>
      {spend.categories.length > 0 && <SpendByKind spend={spend} />}
    </>
  );
}
