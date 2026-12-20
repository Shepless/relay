import type { RpcOutput } from '@relay-v3/contract';
import { navigate, openSettings, projectHref } from '../../layouts/nav';
import { Button } from '../relay/Button';
import { FlatGroup, FlatList, FlatListRow } from '../relay/Panel';
import { StatusIcon, type StatusTone } from '../relay/Status';

type Suggestion = NonNullable<RpcOutput<'efficiency.report'>['suggestions']>[number];

/** Each advisor rule's title and calm icon tone: the bad-actor check rules warn, the route rules inform. */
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
  readonly open: (projectId: string) => void;
}

const OPEN_WORKFLOWS: Action = { label: 'Open Workflows', open: () => openSettings('workflows') };
const OPEN_SUBSCRIPTIONS: Action = { label: 'Open Subscriptions', open: () => openSettings('subscriptions') };
const PROJECT_SETTINGS: Action = { label: 'Project settings', open: (projectId) => navigate(projectHref(projectId, 'settings')) };
const RESOURCE_GOVERNOR: Action = { label: 'Resource governor', open: () => openSettings('server', 'resources') };

/** Where each rule's fix lives: route and step advice in the workflows' slot lists, check advice in the project's checks or the host's governor. */
const ACTION: Readonly<Record<Suggestion['kind'], Action>> = {
  cache_bleed: OPEN_WORKFLOWS,
  over_provisioned: OPEN_WORKFLOWS,
  false_economy: OPEN_WORKFLOWS,
  bottleneck: OPEN_WORKFLOWS,
  check_oversubscribed: PROJECT_SETTINGS,
  check_contention: RESOURCE_GOVERNOR,
  check_flaky_timeouts: PROJECT_SETTINGS,
  check_high_memory: PROJECT_SETTINGS,
  check_slow: PROJECT_SETTINGS,
  merge_retest_overhead: PROJECT_SETTINGS,
  runner_abort_rate: OPEN_SUBSCRIPTIONS,
};

const REC_ROW_DIVIDER = 'before:right-4 before:left-11 hover:bg-transparent focus-within:bg-transparent md:before:right-3 md:before:left-10';

function Recommendation({ suggestion, projectId }: { readonly suggestion: Suggestion; readonly projectId: string }) {
  const rule = SUGGESTION[suggestion.kind];
  const action = ACTION[suggestion.kind];
  const subject = suggestion.command ?? suggestion.route ?? ([suggestion.workflowSlug, suggestion.stepName].filter((part) => part !== null).join(' · ') || null);
  return (
    <FlatListRow className={REC_ROW_DIVIDER}>
      <div
        role="article"
        aria-label={rule.title}
        className="flex min-w-0 flex-wrap items-start gap-x-3 gap-y-2 px-4 py-3 md:flex-nowrap md:px-3"
      >
        <StatusIcon tone={rule.tone} size={16} className="mt-0.5" />
        <div className="flex min-w-0 flex-1 flex-col gap-0.5">
          <span className="text-[13px] leading-[18px] font-medium">{rule.title}</span>
          {subject !== null && (
            <p className="m-0 max-w-full truncate font-mono text-xs leading-[18px] text-muted-foreground">{subject}</p>
          )}
          <p className="m-0 pt-0.5 text-[13px] leading-5">{suggestion.detail}</p>
          {suggestion.instead !== null && (
            <p className="m-0 pt-0.5 text-xs leading-[18px] text-muted-foreground">
              Instead: <code className="font-mono text-foreground">{suggestion.instead}</code>
            </p>
          )}
        </div>
        <div className="basis-full pl-7 md:shrink-0 md:basis-auto md:self-center md:pl-0">
          <Button size="sm" onClick={() => action.open(projectId)}>{action.label}</Button>
        </div>
      </div>
    </FlatListRow>
  );
}

/** The advisor's suggestions: calm icon-led rule rows with what to change, why, and where to fix it. */
export function Recommendations({ suggestions, projectId }: { readonly suggestions: readonly Suggestion[]; readonly projectId: string }) {
  return (
    <FlatGroup label="Recommendations" count={suggestions.length} className="max-md:-mx-4">
      {suggestions.length === 0
        ? <p role="status" className="caption m-0 px-4 py-2.5 text-muted-foreground md:px-0">No recommendations: nothing in this window stands out.</p>
        : (
          <FlatList aria-label="Recommendations">
            {suggestions.map((suggestion, index) => <Recommendation key={`${suggestion.kind}-${index}`} suggestion={suggestion} projectId={projectId} />)}
          </FlatList>
        )}
    </FlatGroup>
  );
}
