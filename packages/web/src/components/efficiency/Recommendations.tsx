import type { RpcOutput } from '@relay-v3/contract';
import { Panel, PanelRow } from '../relay/Panel';
import { StatusBadge, type StatusTone } from '../relay/Status';
import { ReportNote } from './ReportNote';

type Suggestion = NonNullable<RpcOutput<'efficiency.report'>['suggestions']>[number];

/** Each advisor rule's title and how loud its row is: the bad-actor check rules warn, the route rules inform. */
const SUGGESTION: Readonly<Record<Suggestion['kind'], { readonly title: string; readonly tone: StatusTone }>> = {
  cache_bleed: { title: 'Cache bleed', tone: 'review' },
  over_provisioned: { title: 'Over-provisioned', tone: 'review' },
  false_economy: { title: 'False economy', tone: 'review' },
  bottleneck: { title: 'Bottleneck', tone: 'needs_user' },
  check_oversubscribed: { title: 'Check oversubscribed', tone: 'needs_user' },
  check_contention: { title: 'Lease contention', tone: 'needs_user' },
  check_flaky_timeouts: { title: 'Flaky timeouts', tone: 'failed' },
  check_high_memory: { title: 'High memory', tone: 'needs_user' },
  check_slow: { title: 'Slow check', tone: 'needs_user' },
  merge_retest_overhead: { title: 'Merge retest overhead', tone: 'needs_user' },
  runner_abort_rate: { title: 'Runner aborts', tone: 'failed' },
};

function Recommendation({ suggestion }: { readonly suggestion: Suggestion }) {
  const rule = SUGGESTION[suggestion.kind];
  const subject = suggestion.command ?? suggestion.route ?? ([suggestion.workflowSlug, suggestion.stepName].filter((part) => part !== null).join(' · ') || null);
  return (
    <PanelRow top>
      <div role="article" aria-label={rule.title} className="flex min-w-0 flex-1 flex-col items-start gap-1.5">
        <StatusBadge tone={rule.tone} icon={false}>{rule.title}</StatusBadge>
        {subject !== null && <p className="code m-0 max-w-full truncate">{subject}</p>}
        <p className="body m-0">{suggestion.detail}</p>
        {suggestion.instead !== null && <p className="small m-0 text-muted-foreground">Instead: <span className="font-mono">{suggestion.instead}</span></p>}
      </div>
    </PanelRow>
  );
}

/** The advisor's suggestions: the rule, what it is about, what to use instead, and why. */
export function Recommendations({ suggestions }: { readonly suggestions: readonly Suggestion[] }) {
  return (
    <Panel title="Recommendations" count={suggestions.length}>
      {suggestions.length === 0
        ? <ReportNote>No recommendations: nothing in this window stands out.</ReportNote>
        : suggestions.map((suggestion, index) => <Recommendation key={`${suggestion.kind}-${index}`} suggestion={suggestion} />)}
    </Panel>
  );
}
