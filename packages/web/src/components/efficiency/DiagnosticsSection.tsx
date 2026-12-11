import type { RpcOutput } from '@relay-v3/contract';
import { Badge } from '../relay/Badge';
import { Panel, PanelRow } from '../relay/Panel';
import { Progress } from '../../ui/progress';
import { dollars, failureLabel, isCurrentFailureKind, percent, span, verdictLabel } from './format';
import { ReportNote } from './ReportNote';

type Report = RpcOutput<'efficiency.report'>;

/** One labelled figure row: a name on the left, its figures on the right, wrapping on a narrow screen. */
function Line({ label, figures, retired = false }: { readonly label: string; readonly figures: string; readonly retired?: boolean }) {
  return (
    <PanelRow className="flex-wrap justify-between gap-y-1">
      <span className="flex min-w-0 items-center gap-2">
        <span className="label truncate">{label}</span>
        {retired && <Badge variant="outline">Retired</Badge>}
      </span>
      <span className="small tabular-nums text-muted-foreground">{figures}</span>
    </PanelRow>
  );
}

/** Why dispatches failed, how reviews ended, and how well each model's prompt cache worked, from one `efficiency.report`. */
export function DiagnosticsSection({ failures, verdicts, cacheByModel }: Pick<Report, 'failures' | 'verdicts' | 'cacheByModel'>) {
  return (
    <>
      <Panel title="Failure reasons" count={failures.length}>
        {failures.length === 0 ? <ReportNote>No failures in this window.</ReportNote> : failures.map((failure) => (
          <Line
            key={failure.failureKind}
            label={failureLabel(failure.failureKind)}
            retired={!isCurrentFailureKind(failure.failureKind)}
            figures={`${failure.count}× · ${span(failure.timeLostMs)} · ${dollars(failure.costLostUsd)}`}
          />
        ))}
      </Panel>
      <Panel title="Review verdicts" count={verdicts.length}>
        {verdicts.length === 0 ? <ReportNote>No reviews in this window.</ReportNote> : verdicts.map((verdict) => (
          <Line key={verdict.verdict} label={verdictLabel(verdict.verdict)} figures={`${verdict.count}× · ${span(verdict.totalActiveMs)} · ${dollars(verdict.totalCostUsd)}`} />
        ))}
      </Panel>
      <Panel title="Prompt cache" count={cacheByModel.length}>
        {cacheByModel.length === 0 ? <ReportNote>No model usage in this window.</ReportNote> : cacheByModel.map((stat) => {
          const name = `${stat.runner}/${stat.model}`;
          return (
            <PanelRow key={name} className="flex-col items-stretch gap-1.5">
              <div className="flex items-baseline justify-between gap-4">
                <span className="label min-w-0 truncate">{name}</span>
                <span className="small shrink-0 tabular-nums text-muted-foreground">{stat.cacheHitRate === null ? 'Not reported' : percent(stat.cacheHitRate)}</span>
              </div>
              {stat.cacheHitRate !== null && <Progress value={stat.cacheHitRate * 100} aria-label={`${name} cache hit rate`} />}
            </PanelRow>
          );
        })}
      </Panel>
    </>
  );
}
