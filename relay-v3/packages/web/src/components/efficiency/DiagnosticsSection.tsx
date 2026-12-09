import { FAILURE_KINDS, type RpcOutput, type StepFailureKind } from '@relay-v3/contract';
import { Badge } from '../../ui/badge';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '../../ui/card';
import { Progress } from '../../ui/progress';
import { dollars, failureKindLabel, percent, span, verdictLabel } from './format';

type Report = RpcOutput<'efficiency.report'>;

/** A retired `failure_kind` still sits in old rows, so it reads as its stored name instead of being dropped. */
const isCurrentKind = (kind: string): kind is StepFailureKind => (FAILURE_KINDS as readonly string[]).includes(kind);
const failureLabel = (kind: string): string => (isCurrentKind(kind) ? failureKindLabel(kind) : kind);

function Empty({ children }: { readonly children: string }) {
  return <p className="text-sm text-muted-foreground">{children}</p>;
}

/** One labelled figure row: a name on the left, its figures on the right, wrapping on a narrow screen. */
function Line({ label, figures, retired = false }: { readonly label: string; readonly figures: string; readonly retired?: boolean }) {
  return (
    <li className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
      <span className="flex min-w-0 items-center gap-2 text-sm">
        <span className="truncate">{label}</span>
        {retired && <Badge variant="outline" size="xs">Retired</Badge>}
      </span>
      <span className="text-xs text-muted-foreground tabular-nums">{figures}</span>
    </li>
  );
}

/** Why dispatches failed, how reviews ended, and how well each model's prompt cache worked, from one `efficiency.report`. */
export function DiagnosticsSection({ failures, verdicts, cacheByModel }: Pick<Report, 'failures' | 'verdicts' | 'cacheByModel'>) {
  return (
    <section aria-label="Diagnostics" className="grid gap-4 md:grid-cols-3">
      <Card className="min-w-0">
        <CardHeader>
          <CardTitle>Failure reasons</CardTitle>
          <CardDescription>Why steps failed, with the time and money they cost.</CardDescription>
        </CardHeader>
        <CardContent>
          {failures.length === 0 ? <Empty>No failures in this window.</Empty> : (
            <ul className="flex flex-col gap-3">
              {failures.map((failure) => (
                <Line
                  key={failure.failureKind}
                  label={failureLabel(failure.failureKind)}
                  retired={!isCurrentKind(failure.failureKind)}
                  figures={`${failure.count}× · ${span(failure.timeLostMs)} · ${dollars(failure.costLostUsd)}`}
                />
              ))}
            </ul>
          )}
        </CardContent>
      </Card>
      <Card className="min-w-0">
        <CardHeader>
          <CardTitle>Review verdicts</CardTitle>
          <CardDescription>How reviews ended, and what they took.</CardDescription>
        </CardHeader>
        <CardContent>
          {verdicts.length === 0 ? <Empty>No reviews in this window.</Empty> : (
            <ul className="flex flex-col gap-3">
              {verdicts.map((verdict) => (
                <Line key={verdict.verdict} label={verdictLabel(verdict.verdict)} figures={`${verdict.count}× · ${span(verdict.totalActiveMs)} · ${dollars(verdict.totalCostUsd)}`} />
              ))}
            </ul>
          )}
        </CardContent>
      </Card>
      <Card className="min-w-0">
        <CardHeader>
          <CardTitle>Prompt cache</CardTitle>
          <CardDescription>Share of input served from each model's cache.</CardDescription>
        </CardHeader>
        <CardContent>
          {cacheByModel.length === 0 ? <Empty>No model usage in this window.</Empty> : (
            <ul className="flex flex-col gap-3">
              {cacheByModel.map((stat) => {
                const name = `${stat.runner}/${stat.model}`;
                return (
                  <li key={name} className="flex flex-col gap-1.5">
                    <div className="flex items-baseline justify-between gap-4 text-sm">
                      <span className="min-w-0 truncate">{name}</span>
                      <span className="shrink-0 text-xs text-muted-foreground tabular-nums">{stat.cacheHitRate === null ? 'Not reported' : percent(stat.cacheHitRate)}</span>
                    </div>
                    {stat.cacheHitRate !== null && <Progress value={stat.cacheHitRate * 100} aria-label={`${name} cache hit rate`} />}
                  </li>
                );
              })}
            </ul>
          )}
        </CardContent>
      </Card>
    </section>
  );
}
