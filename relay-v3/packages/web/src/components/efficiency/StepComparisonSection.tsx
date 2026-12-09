import type { RpcOutput } from '@relay-v3/contract';
import { Badge } from '../../ui/badge';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '../../ui/card';
import { costSourceLabel, dollars, percent, routeOf, span } from './format';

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
      <dt className="text-xs text-muted-foreground">{label}</dt>
      <dd className="text-sm tabular-nums">{children}</dd>
    </div>
  );
}

function RouteRow({ row }: { readonly row: Row }) {
  return (
    <li className="flex flex-col gap-3 py-3 first:pt-0 last:pb-0">
      <div className="flex flex-wrap items-center gap-2">
        <span className="min-w-0 truncate text-sm font-medium">{routeOf(row)}</span>
        <span className="text-xs text-muted-foreground tabular-nums">n = {row.dispatches}</span>
        {row.dispatches < LOW_SAMPLE_BELOW && <Badge variant="secondary" size="xs">Low sample</Badge>}
      </div>
      <dl className="grid grid-cols-2 gap-x-4 gap-y-3 sm:grid-cols-3 lg:grid-cols-6">
        <Figure label="First pass">{percent(row.firstPassRate)}</Figure>
        <Figure label="Repair">{percent(row.repairRate)}</Figure>
        <Figure label="Avg cost">{dollars(row.avgCostUsd)}</Figure>
        <div className="flex flex-col gap-0.5">
          <dt className="text-xs text-muted-foreground">Total cost</dt>
          <dd className="flex flex-wrap items-center gap-1.5 text-sm tabular-nums">
            {dollars(row.totalCostUsd)}
            <Badge variant="outline" size="xs">{costSourceLabel(row.costSource)}</Badge>
          </dd>
        </div>
        <Figure label="Avg active time">{span(row.avgActiveMs)}</Figure>
        <Figure label="Cache hit">{percent(row.cacheHitRate)}</Figure>
      </dl>
    </li>
  );
}

/** One card per workflow step comparing every model route that ran it, so the best route for the step reads at a glance. */
export function StepComparisonSection({ rows }: { readonly rows: readonly Row[] }) {
  const steps = byStep(rows);
  if (steps.length === 0) {
    return (
      <Card>
        <CardHeader>
          <CardTitle>Step model comparison</CardTitle>
          <CardDescription>No step has run in this window.</CardDescription>
        </CardHeader>
      </Card>
    );
  }
  return (
    <section aria-label="Step model comparison" className="grid gap-4 lg:grid-cols-2">
      {steps.map(([step, routes]) => (
        <Card key={step} className="min-w-0">
          <CardHeader>
            <CardTitle className="truncate">{step}</CardTitle>
            <CardDescription>{routes.length === 1 ? '1 route' : `${routes.length} routes`}</CardDescription>
          </CardHeader>
          <CardContent>
            <ul className="divide-y">
              {routes.map((row) => <RouteRow key={routeOf(row)} row={row} />)}
            </ul>
          </CardContent>
        </Card>
      ))}
    </section>
  );
}
