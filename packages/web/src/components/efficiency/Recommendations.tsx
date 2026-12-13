import type { RpcOutput } from '@relay-v3/contract';
import { navigate, projectHref, settingsHref } from '../../layouts/nav';
import { Button } from '../relay/Button';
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

interface Action {
  readonly label: string;
  readonly href: (projectId: string) => string;
}

const OPEN_WORKFLOWS: Action = { label: 'Open Workflows', href: (projectId) => settingsHref('workflows', projectId) };
const OPEN_SUBSCRIPTIONS: Action = { label: 'Open Subscriptions', href: (projectId) => settingsHref('subscriptions', projectId) };
const PROJECT_SETTINGS: Action = { label: 'Project settings', href: (projectId) => projectHref(projectId, 'settings') };
const RESOURCE_GOVERNOR: Action = { label: 'Resource governor', href: (projectId) => settingsHref('server', projectId) };

/** Where each rule's fix lives: route and step advice in the workflows' slot lists, check advice in the project's checks or the host's governor. */
const ACTION: Readonly<Record<Suggestion['kind'], Action>> = {
  cache_bleed: OPEN_WORKFLOWS,
  over_provisioned: OPEN_WORKFLOWS,
  false_economy: OPEN_WORKFLOWS,
  bottleneck: OPEN_WORKFLOWS,
  check_oversubscribed: RESOURCE_GOVERNOR,
  check_contention: RESOURCE_GOVERNOR,
  check_flaky_timeouts: PROJECT_SETTINGS,
  check_high_memory: RESOURCE_GOVERNOR,
  check_slow: PROJECT_SETTINGS,
  merge_retest_overhead: PROJECT_SETTINGS,
  runner_abort_rate: OPEN_SUBSCRIPTIONS,
};

function Recommendation({ suggestion, projectId }: { readonly suggestion: Suggestion; readonly projectId: string }) {
  const rule = SUGGESTION[suggestion.kind];
  const action = ACTION[suggestion.kind];
  const subject = suggestion.command ?? suggestion.route ?? ([suggestion.workflowSlug, suggestion.stepName].filter((part) => part !== null).join(' · ') || null);
  return (
    <PanelRow top>
      <div role="article" aria-label={rule.title} className="flex min-w-0 flex-1 flex-col items-start gap-1.5">
        <StatusBadge tone={rule.tone} icon={false}>{rule.title}</StatusBadge>
        {subject !== null && <p className="code m-0 max-w-full truncate">{subject}</p>}
        <p className="body m-0">{suggestion.detail}</p>
        {suggestion.instead !== null && <p className="small m-0 text-muted-foreground">Instead: <span className="font-mono">{suggestion.instead}</span></p>}
        <Button size="sm" onClick={() => navigate(action.href(projectId))}>{action.label}</Button>
      </div>
    </PanelRow>
  );
}

/** The advisor's suggestions: the rule, what it is about, what to use instead, and why. */
export function Recommendations({ suggestions, projectId }: { readonly suggestions: readonly Suggestion[]; readonly projectId: string }) {
  return (
    <Panel title="Recommendations" count={suggestions.length}>
      {suggestions.length === 0
        ? <ReportNote>No recommendations: nothing in this window stands out.</ReportNote>
        : suggestions.map((suggestion, index) => <Recommendation key={`${suggestion.kind}-${index}`} suggestion={suggestion} projectId={projectId} />)}
    </Panel>
  );
}
