import type { RpcOutput } from '@relay-v3/contract';
import { Badge } from '../relay/Badge';
import { BrandIcon } from '../relay/BrandIcon';
import { modelBrandOf } from '../relay/brands';
import { FlatGroup, FlatList, FlatListRow } from '../relay/Panel';
import { formatModelName } from '../relay/StepRunner';
import { dollars, failureLabel, isCurrentFailureKind, percent, span, verdictLabel } from './format';

type Report = RpcOutput<'efficiency.report'>;

const TEXT_ROW_DIVIDER = 'before:right-4 before:left-4 hover:bg-transparent focus-within:bg-transparent md:before:right-0 md:before:left-0';
const CACHE_ROW_DIVIDER = 'before:right-4 before:left-12 hover:bg-transparent focus-within:bg-transparent md:before:right-0 md:before:left-8';

function EmptyNote({ children }: { readonly children: string }) {
  return <p role="status" className="caption m-0 px-4 py-2.5 text-muted-foreground md:px-0">{children}</p>;
}

/** One compact 2-line diagnostic row: name (and optional Retired badge) above its tabular figures. */
function DiagnosticRow({ label, figures, retired = false }: { readonly label: string; readonly figures: string; readonly retired?: boolean }) {
  return (
    <FlatListRow className={TEXT_ROW_DIVIDER}>
      <div className="flex min-h-11 min-w-0 flex-col justify-center gap-0.5 px-4 py-2 md:px-0">
        <span className="flex min-w-0 items-center gap-2">
          <span className="truncate text-[13px] leading-[18px] font-medium">{label}</span>
          {retired && <Badge variant="outline">Retired</Badge>}
        </span>
        <span className="caption text-muted-foreground">{figures}</span>
      </div>
    </FlatListRow>
  );
}

/** Why dispatches failed, how reviews ended, and how well each model's prompt cache worked, from one `efficiency.report`. */
export function DiagnosticsSection({ failures, verdicts, cacheByModel }: Pick<Report, 'failures' | 'verdicts' | 'cacheByModel'>) {
  return (
    <div className="grid grid-cols-1 gap-4 lg:grid-cols-3">
      <FlatGroup label="Failure reasons" count={failures.length} className="pt-1 max-md:-mx-4">
        {failures.length === 0 ? <EmptyNote>No failures in this window.</EmptyNote> : (
          <FlatList aria-label="Failure reasons" className="md:mx-0">
            {failures.map((failure) => (
              <DiagnosticRow
                key={failure.failureKind}
                label={failureLabel(failure.failureKind)}
                retired={!isCurrentFailureKind(failure.failureKind)}
                figures={`${failure.count}× · ${span(failure.timeLostMs)} · ${dollars(failure.costLostUsd)}`}
              />
            ))}
          </FlatList>
        )}
      </FlatGroup>
      <FlatGroup label="Review verdicts" count={verdicts.length} className="pt-1 max-md:-mx-4">
        {verdicts.length === 0 ? <EmptyNote>No reviews in this window.</EmptyNote> : (
          <FlatList aria-label="Review verdicts" className="md:mx-0">
            {verdicts.map((verdict) => (
              <DiagnosticRow
                key={verdict.verdict}
                label={verdictLabel(verdict.verdict)}
                figures={`${verdict.count}× · ${span(verdict.totalActiveMs)} · ${dollars(verdict.totalCostUsd)}`}
              />
            ))}
          </FlatList>
        )}
      </FlatGroup>
      <FlatGroup label="Prompt cache" count={cacheByModel.length} className="pt-1 max-md:-mx-4">
        {cacheByModel.length === 0 ? <EmptyNote>No model usage in this window.</EmptyNote> : (
          <FlatList aria-label="Prompt cache" className="md:mx-0">
            {cacheByModel.map((stat) => {
              const rawRoute = `${stat.runner}/${stat.model}`;
              const modelLabel = formatModelName(stat.model);
              const hitPercent = stat.cacheHitRate === null ? null : Math.max(0, Math.min(100, Math.round(stat.cacheHitRate * 100)));
              return (
                <FlatListRow key={rawRoute} className={CACHE_ROW_DIVIDER}>
                  <div className="flex min-h-11 min-w-0 items-center gap-2.5 px-4 py-2 md:px-0">
                    <BrandIcon name={modelBrandOf(stat.model, stat.runner)} size={14} tile />
                    <div className="flex min-w-0 flex-1 flex-col gap-1.5">
                      <div className="flex items-baseline justify-between gap-2 text-[13px] leading-[18px]">
                        <span className="min-w-0 truncate font-medium" title={rawRoute}>{modelLabel}</span>
                        {hitPercent === null ? (
                          <span className="shrink-0 text-xs font-normal text-muted-foreground">Not reported</span>
                        ) : (
                          <span className="shrink-0 font-medium tabular-nums">{percent(stat.cacheHitRate)}</span>
                        )}
                      </div>
                      {hitPercent !== null && (
                        <div
                          role="meter"
                          aria-label={`${modelLabel} cache hit rate`}
                          aria-valuenow={hitPercent}
                          aria-valuemin={0}
                          aria-valuemax={100}
                          className="h-1 overflow-hidden rounded-full bg-track"
                        >
                          <div className="h-full rounded-full bg-series-1" style={{ width: `${hitPercent}%` }} />
                        </div>
                      )}
                    </div>
                  </div>
                </FlatListRow>
              );
            })}
          </FlatList>
        )}
      </FlatGroup>
    </div>
  );
}
