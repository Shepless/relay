import type { RpcOutput } from '@relay-v3/contract';
import { Badge } from '../relay/Badge';
import { Panel, PanelRow } from '../relay/Panel';
import { CostSourceBadge, costText } from './CostSourceBadge';
import { percent, routeOf, span } from './format';
import { ReportNote } from './ReportNote';

type Row = RpcOutput<'efficiency.report'>['rows'][number];

/** Fewer dispatches than this is too little to rank a route on. */
const LOW_SAMPLE_BELOW = 3;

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
    <div className="flex flex-col gap-0.5">
      <dt className="small text-muted-foreground">{label}</dt>
      <dd className="label m-0 tabular-nums">{children}</dd>
    </div>
  );
}

function RouteRow({ row }: { readonly row: Row }) {
  return (
    <PanelRow top className="flex-col items-stretch gap-3">
      <div className="flex flex-wrap items-center gap-2">
        <span className="label min-w-0 truncate">{routeOf(row)}</span>
        <span className="small tabular-nums text-muted-foreground">n = {row.dispatches}</span>
        {row.dispatches < LOW_SAMPLE_BELOW && <Badge>Low sample</Badge>}
      </div>
      <dl className="m-0 grid grid-cols-2 gap-x-4 gap-y-3 sm:grid-cols-3">
        <Figure label="First pass">{percent(row.firstPassRate)}</Figure>
        <Figure label="Repair">{percent(row.repairRate)}</Figure>
        <Figure label="Avg cost">{costText(row.avgCostUsd, row.costSource)}</Figure>
        <div className="flex flex-col gap-0.5">
          <dt className="small text-muted-foreground">Total cost</dt>
          <dd className="label m-0 flex flex-wrap items-center gap-1.5 tabular-nums">
            {costText(row.totalCostUsd, row.costSource)}
            <CostSourceBadge source={row.costSource} />
          </dd>
        </div>
        <Figure label="Avg active time">{span(row.avgActiveMs)}</Figure>
        <Figure label="Cache hit">{percent(row.cacheHitRate)}</Figure>
      </dl>
    </PanelRow>
  );
}

/** One panel per workflow step comparing every model route that ran it, so the best route for the step reads at a glance. */
export function StepComparisonSection({ rows }: { readonly rows: readonly Row[] }) {
  const steps = byStep(rows);
  if (steps.length === 0) return <Panel title="Step model comparison"><ReportNote>No step has run in this window.</ReportNote></Panel>;
  return (
    <>
      {steps.map(([step, routes]) => (
        <Panel key={step} title={step} count={routes.length === 1 ? '1 route' : `${routes.length} routes`}>
          {routes.map((row) => <RouteRow key={routeOf(row)} row={row} />)}
        </Panel>
      ))}
    </>
  );
}
