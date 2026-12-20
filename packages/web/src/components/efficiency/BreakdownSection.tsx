import type { ChartSpec, RpcOutput } from '@relay-v3/contract';
import { cn } from '../../ui/cn';
import { ChartPanel } from '../ChartBlock';
import { Icon, type IconName } from '../relay/Icon';
import { FlatGroup, FlatList, FlatListRow } from '../relay/Panel';
import { CostSourceBadge, costText } from './CostSourceBadge';
import { ReportNote } from './ReportNote';

type Report = RpcOutput<'efficiency.report'>;
type Spend = Report['spend'];
type SpendCategory = Spend['categories'][number]['category'];
type TimeSplit = Report['timeSplit'];

const PHASE: Readonly<Record<Spend['phases'][number]['phase'], string>> = {
  build: 'Build', review: 'Review', repair: 'Repair', test: 'Tests', merge: 'Merge',
  playbook: 'Playbooks', release: 'Release', worker: 'Workers', lead_chat: 'Lead chat',
};
const CATEGORY: Readonly<Record<SpendCategory, { readonly label: string; readonly icon: IconName }>> = {
  delivery: { label: 'Delivery', icon: 'wrench' },
  playbook: { label: 'Playbooks', icon: 'workflow' },
  release: { label: 'Release', icon: 'rocket' },
  worker: { label: 'Workers', icon: 'bot' },
  lead_chat: { label: 'Lead chat', icon: 'messages-square' },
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
  if (phases.length === 0) return <FlatGroup label="Spend by phase" className="max-md:-mx-4"><ReportNote>No spend in this window yet.</ReportNote></FlatGroup>;
  const spec: ChartSpec = {
    type: 'hbar', title: 'Spend by phase', unit: 'USD', x: phases.map((row) => PHASE[row.phase]),
    series: [
      { name: 'Reported', values: phases.map((row) => round2(row.reportedCostUsd)) },
      { name: 'Estimated', values: phases.map((row) => round2(row.estimatedCostUsd)) },
    ],
  };
  return <ChartPanel spec={spec} />;
}

const plural = (count: number, one: string, many: string): string => `${count} ${count === 1 ? one : many}`;

/** Spend per kind of work, each row naming where its figure came from. */
function SpendByKind({ spend }: { readonly spend: Spend }) {
  return (
    <FlatGroup label="Spend by work kind" count={spend.categories.length} className="max-md:-mx-4">
      <FlatList aria-label="Spend by work kind">
        {spend.categories.map((row) => {
          const { label, icon } = CATEGORY[row.category];
          const volume = row.dispatches > 0 ? plural(row.dispatches, 'dispatch', 'dispatches') : plural(row.turns, 'turn', 'turns');
          const share = spend.totalCostUsd > 0 && row.costSource !== 'unknown'
            ? `${Math.round((row.costUsd / spend.totalCostUsd) * 100)}% of spend`
            : null;
          return (
            <FlatListRow key={row.category} className="before:left-15 md:before:left-14">
              <div className="flex min-h-14 min-w-0 items-center gap-3 px-4 py-2 md:min-h-11 md:px-3 md:py-1.5">
                <span className="grid size-8 shrink-0 place-items-center rounded-md border border-edge bg-secondary text-muted-foreground">
                  <Icon name={icon} />
                </span>
                <span className="flex min-w-0 flex-1 flex-col">
                  <span className="truncate text-[13px] leading-[18px] font-medium">{label}</span>
                  <span className="truncate text-xs leading-[18px] text-muted-foreground tabular-nums">{share === null ? volume : `${volume} · ${share}`}</span>
                </span>
                <span className="flex shrink-0 items-center gap-1.5 tabular-nums">
                  <span className={cn('text-[13px] leading-[18px]', row.costSource === 'unknown' ? 'text-muted-foreground' : 'font-medium text-foreground')}>
                    {costText(row.costUsd, row.costSource)}
                  </span>
                  <CostSourceBadge source={row.costSource} />
                </span>
              </div>
            </FlatListRow>
          );
        })}
      </FlatList>
    </FlatGroup>
  );
}

/** Where delivery time went: model time, initial checks apart from merge retests, and the waits for a lease, the queue and holds. */
function TimeChart({ timeSplit }: { readonly timeSplit: TimeSplit }) {
  const parts = TIME_PARTS.map((part) => ({ label: part.label, ms: timeSplit[part.key] }));
  const peak = Math.max(...parts.map((part) => part.ms));
  if (peak === 0) return <FlatGroup label="Delivery time split" className="max-md:-mx-4"><ReportNote>No delivery time recorded in this window yet.</ReportNote></FlatGroup>;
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
