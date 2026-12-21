import { Button } from '../relay/Button';
import { StatusIcon } from '../relay/Status';
import { groupAndRankSuggestions, MAX_TOP_SAVINGS, type Suggestion } from './recommendations-rank';

/**
 * Deduplicated, impact-ranked **Top savings & bottlenecks** (capped at 5 rows) with calm icon-led rule rows,
 * recoverable dollar/time figures, and 1-click fix navigation.
 */
export function Recommendations({ suggestions, projectId }: { readonly suggestions: readonly Suggestion[]; readonly projectId: string }) {
  const { totalGroups, items } = groupAndRankSuggestions(suggestions, MAX_TOP_SAVINGS);
  const summary = totalGroups === 0
    ? null
    : items.length < totalGroups
      ? `${suggestions.length} advisor checks grouped into ${totalGroups} · top ${items.length} by impact`
      : `${suggestions.length} advisor ${suggestions.length === 1 ? 'check' : 'checks'} grouped into ${totalGroups} · ranked by impact`;

  return (
    <section aria-label="Top savings & bottlenecks" className="flex flex-col pt-2 tabular-nums">
      <div className="mb-1.5 flex flex-wrap items-end justify-between gap-x-5 gap-y-1">
        <h2 className="m-0 text-[19px] leading-tight font-semibold tracking-[-0.01em] text-foreground">Top savings &amp; bottlenecks</h2>
        {summary !== null && <span className="text-[12.5px] text-muted-foreground">{summary}</span>}
      </div>
      <p className="mt-0.5 mb-4 text-[13.5px] text-muted-foreground">
        Each line is one change. <strong className="font-medium text-foreground">Biggest recoverable cost first.</strong>
      </p>
      {items.length === 0 ? (
        <p role="status" className="caption m-0 py-2.5 text-muted-foreground">No recommendations: nothing in this window stands out.</p>
      ) : (
        <ol aria-label="Top savings & bottlenecks" className="m-0 list-none p-0">
          {items.map((item, idx) => (
            <li
              key={item.key}
              role="article"
              aria-label={item.rule.title}
              className="grid grid-cols-[minmax(0,1fr)_auto] items-start gap-x-3.5 gap-y-1 border-t border-edge py-3.5 last:border-b sm:grid-cols-[28px_minmax(0,1fr)_auto]"
            >
              <span aria-hidden="true" className="hidden font-mono text-xs leading-[22px] font-medium text-muted-foreground sm:block">
                {String(idx + 1).padStart(2, '0')}
              </span>
              <div className="flex min-w-0 flex-col gap-0.5">
                <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
                  <StatusIcon tone={item.rule.tone} size={14} />
                  <span className="font-mono text-[10.5px] leading-none font-medium tracking-[0.05em] text-muted-foreground uppercase">
                    {item.rule.tag}
                  </span>
                  <span className="text-[14px] leading-[20px] font-medium text-foreground">{item.headline}</span>
                  {item.mergedCount > 1 && (
                    <span className="font-mono text-[11px] text-muted-foreground">×{item.mergedCount}</span>
                  )}
                </div>
                {item.subject !== null && item.subject !== item.headline && (
                  <p className="m-0 max-w-full truncate font-mono text-xs leading-[18px] text-muted-foreground">{item.subject}</p>
                )}
                <p className="m-0 pt-0.5 text-[13px] leading-[1.45] text-muted-foreground">{item.suggestion.detail}</p>
                {item.suggestion.instead !== null && (
                  <p className="m-0 pt-0.5 text-xs leading-[18px] text-muted-foreground">
                    Instead: <code className="rounded bg-secondary px-1.5 py-0.5 font-mono text-[12px] text-foreground">{item.suggestion.instead}</code>
                  </p>
                )}
              </div>
              <div className="flex shrink-0 flex-col items-end gap-2">
                {item.impactLabel !== null && (
                  <div className="text-right">
                    <span className="block text-[18px] leading-[1.15] font-semibold whitespace-nowrap text-foreground tabular-nums">{item.impactLabel}</span>
                    {item.impactSub !== null && (
                      <span className="block text-[11.5px] leading-tight text-muted-foreground">{item.impactSub}</span>
                    )}
                  </div>
                )}
                <Button size="sm" onClick={() => item.action.open(projectId)}>{item.action.label}</Button>
              </div>
            </li>
          ))}
        </ol>
      )}
    </section>
  );
}
