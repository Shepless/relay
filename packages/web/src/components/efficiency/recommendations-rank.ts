import type { RpcOutput } from '@relay-v3/contract';
import { navigate, openSettings, projectHref } from '../../layouts/nav';
import { formatModelName } from '../relay/StepRunner';
import type { StatusTone } from '../relay/Status';
import { compactHours, dollars } from './format';

export type Suggestion = NonNullable<RpcOutput<'efficiency.report'>['suggestions']>[number];

interface SuggestionRule {
  readonly title: string;
  readonly tag: string;
  readonly tone: StatusTone;
  readonly priority: number;
}

interface SuggestionAction {
  readonly label: string;
  readonly open: (projectId: string) => void;
}

const SUGGESTION_RULES: Readonly<Record<Suggestion['kind'], SuggestionRule>> = {
  false_economy: { title: 'False economy', tag: 'False economy', tone: 'review', priority: 100 },
  over_provisioned: { title: 'Over-provisioned', tag: 'Over-provisioned', tone: 'review', priority: 90 },
  cache_bleed: { title: 'Cache bleed', tag: 'Cache bleed', tone: 'review', priority: 85 },
  merge_retest_overhead: { title: 'Merge retest overhead', tag: 'Merge retest', tone: 'needs_user', priority: 80 },
  check_contention: { title: 'Lease contention', tag: 'Bottleneck', tone: 'needs_user', priority: 75 },
  check_flaky_timeouts: { title: 'Flaky timeouts', tag: 'Flaky check', tone: 'failed', priority: 70 },
  runner_abort_rate: { title: 'Runner aborts', tag: 'Runner abort', tone: 'failed', priority: 65 },
  check_oversubscribed: { title: 'Check oversubscribed', tag: 'CPU contention', tone: 'needs_user', priority: 60 },
  check_high_memory: { title: 'High memory', tag: 'Memory', tone: 'needs_user', priority: 55 },
  check_slow: { title: 'Slow check', tag: 'Slow check', tone: 'needs_user', priority: 50 },
  bottleneck: { title: 'Bottleneck', tag: 'Bottleneck', tone: 'needs_user', priority: 40 },
};

const OPEN_WORKFLOWS: SuggestionAction = { label: 'Open Workflows', open: () => openSettings('workflows') };
const OPEN_SUBSCRIPTIONS: SuggestionAction = { label: 'Open Subscriptions', open: () => openSettings('subscriptions') };
const PROJECT_SETTINGS: SuggestionAction = { label: 'Project settings', open: (projectId) => navigate(projectHref(projectId, 'settings')) };
const RESOURCE_GOVERNOR: SuggestionAction = { label: 'Resource governor', open: () => openSettings('server', 'resources') };

const SUGGESTION_ACTIONS: Readonly<Record<Suggestion['kind'], SuggestionAction>> = {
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

export const MAX_TOP_SAVINGS = 5;

interface RankedRecommendation {
  readonly key: string;
  readonly suggestion: Suggestion;
  readonly rule: SuggestionRule;
  readonly action: SuggestionAction;
  readonly headline: string;
  readonly subject: string | null;
  readonly mergedCount: number;
  readonly impactLabel: string | null;
  readonly impactSub: string | null;
}

function dedupeKeyOf(suggestion: Suggestion): string {
  if (suggestion.command !== undefined && suggestion.command !== null) {
    return `${suggestion.kind}:cmd:${suggestion.command}:${suggestion.cwd ?? '.'}`;
  }
  if (suggestion.route !== null) {
    return `${suggestion.kind}:route:${suggestion.route}:${suggestion.instead ?? ''}`;
  }
  return `${suggestion.kind}:step:${suggestion.workflowSlug ?? ''}:${suggestion.stepName ?? ''}`;
}

function formatRouteBrief(route: string): string {
  const modelPart = route.split('/')[1] ?? route;
  const slug = modelPart.split('@')[0]?.split(':')[0] ?? modelPart;
  return formatModelName(slug);
}

function headlineOf(suggestion: Suggestion, rule: SuggestionRule): string {
  const stepPrefix = suggestion.stepName !== null ? `${suggestion.stepName} ` : '';
  if ((suggestion.kind === 'over_provisioned' || suggestion.kind === 'false_economy') && suggestion.route !== null && suggestion.instead !== null) {
    return `Route ${stepPrefix}from ${formatRouteBrief(suggestion.route)} to ${formatRouteBrief(suggestion.instead)}`;
  }
  if (suggestion.kind === 'cache_bleed' && suggestion.route !== null) {
    return `${formatRouteBrief(suggestion.route)}${suggestion.stepName !== null ? ` on ${suggestion.stepName}` : ''} misses prompt cache`;
  }
  if (suggestion.command) return suggestion.command;
  if (suggestion.route !== null) return formatRouteBrief(suggestion.route);
  return [suggestion.workflowSlug, suggestion.stepName].filter(Boolean).join(' · ') || rule.title;
}

function compareImpact(a: Suggestion, b: Suggestion): number {
  return (b.savingUsd ?? 0) - (a.savingUsd ?? 0)
    || (b.impactMs ?? 0) - (a.impactMs ?? 0)
    || SUGGESTION_RULES[b.kind].priority - SUGGESTION_RULES[a.kind].priority;
}

function formatImpact({ kind, savingUsd, impactMs }: Suggestion) {
  if (savingUsd !== undefined && savingUsd > 0) return { impactLabel: dollars(savingUsd), impactSub: 'est. saving' };
  if (!impactMs) return { impactLabel: null, impactSub: null };
  const impactLabel = compactHours(impactMs);
  switch (kind) {
    case 'check_contention': return { impactLabel, impactSub: 'est. lease wait' };
    case 'bottleneck': return { impactLabel, impactSub: 'waiting & held' };
    case 'merge_retest_overhead': return { impactLabel, impactSub: 'retest time' };
    default: return { impactLabel, impactSub: 'total runtime' };
  }
}

/** Keep the strongest example of an overlapping finding so duplicates never inflate its impact. */
export function groupAndRankSuggestions(
  suggestions: readonly Suggestion[],
  limit = MAX_TOP_SAVINGS,
): { readonly totalGroups: number; readonly items: readonly RankedRecommendation[] } {
  const groups = new Map<string, { primary: Suggestion; mergedCount: number }>();
  for (const suggestion of suggestions) {
    const key = dedupeKeyOf(suggestion);
    const existing = groups.get(key);
    if (!existing) {
      groups.set(key, { primary: suggestion, mergedCount: 1 });
    } else {
      existing.mergedCount += 1;
      if (compareImpact(suggestion, existing.primary) < 0) existing.primary = suggestion;
    }
  }
  const items = [...groups.entries()]
    .sort(([keyA, a], [keyB, b]) => compareImpact(a.primary, b.primary) || keyA.localeCompare(keyB))
    .slice(0, limit)
    .map(([key, { primary, mergedCount }]): RankedRecommendation => {
      const rule = SUGGESTION_RULES[primary.kind];
      const subject = primary.command ?? primary.route
        ?? ([primary.workflowSlug, primary.stepName].filter((part) => part !== null).join(' · ') || null);
      return {
        key,
        suggestion: primary,
        rule,
        action: SUGGESTION_ACTIONS[primary.kind],
        headline: headlineOf(primary, rule),
        subject,
        mergedCount,
        ...formatImpact(primary),
      };
    });
  return { totalGroups: groups.size, items };
}
