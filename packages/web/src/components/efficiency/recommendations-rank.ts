import type { RpcOutput } from '@relay-v3/contract';
import { navigate, openSettings, projectHref } from '../../layouts/nav';
import { formatModelName } from '../relay/StepRunner';
import type { StatusTone } from '../relay/Status';

export type Suggestion = NonNullable<RpcOutput<'efficiency.report'>['suggestions']>[number];

export interface SuggestionRule {
  readonly title: string;
  readonly tag: string;
  readonly tone: StatusTone;
  readonly priority: number;
}

export interface SuggestionAction {
  readonly label: string;
  readonly open: (projectId: string) => void;
}

export const SUGGESTION_RULES: Readonly<Record<Suggestion['kind'], SuggestionRule>> = {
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

export const SUGGESTION_ACTIONS: Readonly<Record<Suggestion['kind'], SuggestionAction>> = {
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

export interface RankedRecommendation {
  readonly key: string;
  readonly suggestion: Suggestion;
  readonly rule: SuggestionRule;
  readonly action: SuggestionAction;
  readonly headline: string;
  readonly subject: string | null;
  readonly mergedCount: number;
  readonly impactLabel: string | null;
  readonly impactSub: string | null;
  readonly sortScore: number;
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

function extractImpact(detail: string): { readonly usd: number; readonly sec: number; readonly pct: number } {
  const usdMatch = /\$([0-9]+(?:\.[0-9]+)?)\s*(?:saved|per week|\/wk)?/i.exec(detail);
  const savedMatch = /saved\s*\$([0-9]+(?:\.[0-9]+)?)/i.exec(detail);
  const usd = savedMatch ? Number(savedMatch[1]) : usdMatch && /saved|window|week|cost/i.test(detail) ? Number(usdMatch[1]) : 0;
  const secMatch = /(\d+)\s*s\b/.exec(detail);
  const minMatch = /(\d+(?:\.\d+)?)\s*m\b/.exec(detail);
  const hrMatch = /(\d+(?:\.\d+)?)\s*h\b/.exec(detail);
  const sec = hrMatch ? Number(hrMatch[1]) * 3600 : minMatch ? Number(minMatch[1]) * 60 : secMatch ? Number(secMatch[1]) : 0;
  const pctMatch = /(\d+)%/.exec(detail);
  const pct = pctMatch ? Number(pctMatch[1]) : 0;
  return {
    usd: Number.isFinite(usd) ? usd : 0,
    sec: Number.isFinite(sec) ? sec : 0,
    pct: Number.isFinite(pct) ? pct : 0,
  };
}

function formatImpact(impact: { readonly usd: number; readonly sec: number; readonly pct: number }): {
  readonly label: string | null;
  readonly sub: string | null;
} {
  if (impact.usd > 0) {
    return { label: `$${impact.usd.toFixed(2)}`, sub: 'est. saving' };
  }
  if (impact.sec >= 3600) {
    return { label: `${(impact.sec / 3600).toFixed(1)}h`, sub: 'recoverable' };
  }
  if (impact.sec >= 60) {
    return { label: `${Math.round(impact.sec / 60)}m`, sub: 'recoverable' };
  }
  if (impact.sec > 0) {
    return { label: `${Math.round(impact.sec)}s`, sub: 'avg wait' };
  }
  if (impact.pct > 0) {
    return { label: `${impact.pct}%`, sub: 'share' };
  }
  return { label: null, sub: null };
}

/**
 * Deduplicates overlapping advisor findings by subject/kind, ranks by recoverable dollar/time impact (with rule
 * priority tie-breakers), and caps the rendered list at `limit` (default 5).
 */
export function groupAndRankSuggestions(
  suggestions: readonly Suggestion[],
  limit = MAX_TOP_SAVINGS,
): { readonly totalGroups: number; readonly items: readonly RankedRecommendation[] } {
  const groups = new Map<string, { primary: Suggestion; mergedCount: number; score: number; impact: ReturnType<typeof extractImpact> }>();
  for (const suggestion of suggestions) {
    const key = dedupeKeyOf(suggestion);
    const impact = extractImpact(suggestion.detail);
    const rule = SUGGESTION_RULES[suggestion.kind];
    // Dollars lead, then hours/minutes of recoverable time, then rule priority.
    const score = impact.usd * 1000 + impact.sec * 0.1 + impact.pct * 2 + rule.priority;
    const existing = groups.get(key);
    if (!existing) {
      groups.set(key, { primary: suggestion, mergedCount: 1, score, impact });
    } else {
      existing.mergedCount += 1;
      if (score > existing.score) {
        existing.primary = suggestion;
        existing.score = score;
        existing.impact = impact;
      }
    }
  }
  const ranked = [...groups.entries()]
    .map(([key, entry]): RankedRecommendation => {
      const rule = SUGGESTION_RULES[entry.primary.kind];
      const action = SUGGESTION_ACTIONS[entry.primary.kind];
      const subject = entry.primary.command ?? entry.primary.route
        ?? ([entry.primary.workflowSlug, entry.primary.stepName].filter((part) => part !== null).join(' · ') || null);
      const { label: impactLabel, sub: impactSub } = formatImpact(entry.impact);
      return {
        key,
        suggestion: entry.primary,
        rule,
        action,
        headline: headlineOf(entry.primary, rule),
        subject,
        mergedCount: entry.mergedCount,
        impactLabel,
        impactSub,
        sortScore: entry.score,
      };
    })
    .sort((a, b) => b.sortScore - a.sortScore || a.key.localeCompare(b.key));
  return { totalGroups: ranked.length, items: ranked.slice(0, limit) };
}
