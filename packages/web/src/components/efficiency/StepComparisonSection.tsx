import type { RpcOutput } from '@relay-v3/contract';
import { cn } from '../../ui/cn';
import { FlatGroup, FlatList, FlatListRow } from '../relay/Panel';
import { ModelBadge } from '../relay/StepRunner';
import { CostSourceBadge, costText } from './CostSourceBadge';
import { percent, routeOf, span } from './format';

type Row = RpcOutput<'efficiency.report'>['rows'][number];

/** Fewer dispatches than this is too little to rank a route on. */
const LOW_SAMPLE_BELOW = 3;

const CMP_GRID = 'grid-cols-3 md:grid-cols-[minmax(0,2.6fr)_repeat(6,minmax(0,1fr))]';
const STAT_LABELS = ['First pass', 'Repair', 'Avg cost', 'Total', 'Avg time', 'Cache'] as const;
const CMP_ROW_DIVIDER = 'before:right-4 before:left-4 hover:bg-transparent focus-within:bg-transparent md:before:right-3 md:before:left-3';

/** Rows grouped by `workflowSlug · stepName`, in the order each step first appears. */
function byStep(rows: readonly Row[]): readonly (readonly [string, readonly Row[]])[] {
  const steps = new Map<string, Row[]>();
  for (const row of rows) {
    const key = `${row.workflowSlug} · ${row.stepName}`;
    const group = steps.get(key);
    if (group) group.push(row);
    else steps.set(key, [row]);
  }
  return [...steps];
}

function Figure({ label, children }: { readonly label: string; readonly children: string }) {
  return (
    <div className="min-w-0 text-left md:text-right">
      <dt className="text-[11px] leading-4 text-muted-foreground md:sr-only">{label}</dt>
      <dd className="m-0 text-[13px] leading-[18px] tabular-nums">{children}</dd>
    </div>
  );
}

function RouteRow({ row }: { readonly row: Row }) {
  const showCostBadge = row.costSource === 'estimated' || row.costSource === 'mixed';
  const sampleNote = `n = ${row.dispatches}${row.dispatches < LOW_SAMPLE_BELOW ? ' · Low sample' : ''}`;
  return (
    <FlatListRow className={CMP_ROW_DIVIDER}>
      <dl className={cn('m-0 grid min-w-0 items-center gap-x-3 gap-y-2 px-4 py-2.5 md:gap-3 md:px-3 md:py-2', CMP_GRID)}>
        <div className="col-span-full flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5 md:col-span-1 md:flex-nowrap">
          <ModelBadge
            model={row.model}
            runner={row.runner}
            effort={row.effort ?? undefined}
            size={16}
            className="flex min-w-0 items-center gap-2 text-[13px] leading-[18px] font-medium"
          />
          {row.speed !== null && (
            <span className="shrink-0 text-[13px] leading-[18px] font-medium text-muted-foreground">· {row.speed}</span>
          )}
          <span className="caption shrink-0 text-muted-foreground">{sampleNote}</span>
        </div>
        <Figure label="First pass">{percent(row.firstPassRate)}</Figure>
        <Figure label="Repair">{percent(row.repairRate)}</Figure>
        <Figure label="Avg cost">{costText(row.avgCostUsd, row.costSource)}</Figure>
        <div className="min-w-0 text-left md:text-right">
          <dt className="text-[11px] leading-4 text-muted-foreground md:sr-only">Total</dt>
          <dd className="m-0 flex flex-wrap items-center gap-1.5 text-[13px] leading-[18px] tabular-nums md:justify-end">
            <span>{costText(row.totalCostUsd, row.costSource)}</span>
            {showCostBadge && <CostSourceBadge source={row.costSource} />}
          </dd>
        </div>
        <Figure label="Avg time">{span(row.avgActiveMs)}</Figure>
        <Figure label="Cache">{percent(row.cacheHitRate)}</Figure>
      </dl>
    </FlatListRow>
  );
}

/** One flat group per workflow step comparing every model route that ran it, so the best route for the step reads at a glance. */
export function StepComparisonSection({ rows }: { readonly rows: readonly Row[] }) {
  const steps = byStep(rows);
  if (steps.length === 0) {
    return (
      <FlatGroup label="Step model comparison" className="max-md:-mx-4">
        <p role="status" className="caption m-0 px-4 py-2.5 text-muted-foreground md:px-0">No step has run in this window.</p>
      </FlatGroup>
    );
  }
  return (
    <>
      {steps.map(([step, routes]) => (
        <FlatGroup key={step} label={step} count={routes.length === 1 ? '1 route' : `${routes.length} routes`} className="max-md:-mx-4">
          <div aria-hidden="true" className={cn('hidden h-7 items-center gap-3 md:grid md:px-0', CMP_GRID)}>
            <span className="truncate relay-overline text-muted-foreground">Route</span>
            {STAT_LABELS.map((label) => (
              <span key={label} className="truncate text-right relay-overline text-muted-foreground">{label}</span>
            ))}
          </div>
          <FlatList aria-label={step}>
            {routes.map((row) => <RouteRow key={routeOf(row)} row={row} />)}
          </FlatList>
        </FlatGroup>
      ))}
    </>
  );
}
