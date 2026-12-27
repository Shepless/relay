import { modelLabel, ownerLabel, plainLabel, routeLabel, type RpcOutput } from '@relay-v3/contract';
import { navigate, openSettings, projectHref } from '../../layouts/nav';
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
  false_economy: { title: 'Cheaper model costs more after retries', tag: 'Retry cost', tone: 'review', priority: 100 },
  over_provisioned: { title: 'A cheaper model works as well', tag: 'Model cost', tone: 'review', priority: 90 },
  cache_bleed: { title: 'Context is paid for again each turn', tag: 'Repeat reading', tone: 'review', priority: 85 },
  merge_retest_overhead: { title: 'Rechecking after merges takes time', tag: 'Merge recheck', tone: 'needs_user', priority: 80 },
  check_contention: { title: 'Checks wait for a free slot', tag: 'Waiting', tone: 'needs_user', priority: 75 },
  check_flaky_timeouts: { title: 'Checks sometimes run out of time', tag: 'Unreliable check', tone: 'failed', priority: 70 },
  runner_abort_rate: { title: 'AI runs often stop early', tag: 'Stopped runs', tone: 'failed', priority: 65 },
  check_oversubscribed: { title: 'Checks use more processor power than allowed', tag: 'Processor', tone: 'needs_user', priority: 60 },
  check_high_memory: { title: 'Checks use a lot of memory', tag: 'Memory', tone: 'needs_user', priority: 55 },
  check_slow: { title: 'Checks take a long time', tag: 'Slow check', tone: 'needs_user', priority: 50 },
  bottleneck: { title: 'A step takes much of the time', tag: 'Slow step', tone: 'needs_user', priority: 40 },
};

const OPEN_WORKFLOWS: SuggestionAction = { label: 'Open Workflows', open: () => openSettings('workflows') };
const OPEN_SUBSCRIPTIONS: SuggestionAction = { label: 'Open Subscriptions', open: () => openSettings('subscriptions') };
const PROJECT_SETTINGS: SuggestionAction = { label: 'Project settings', open: (projectId) => navigate(projectHref(projectId, 'settings')) };
const RESOURCE_GOVERNOR: SuggestionAction = { label: 'Resource settings', open: () => openSettings('server', 'resources') };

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
  /** The suggested model in plain words; null when there is nothing to switch to. */
  readonly insteadLabel: string | null;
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

/** The parts of a stored `runner/model@effort:speed` route; a route with no model is just its AI tool. */
function partsOf(route: string) {
  const [, runner = route, model = null, effort = null, speed = null] = /^([^/]+)(?:\/([^@]+?)(?:@([^:]+))?(?::([^:]+))?)?$/.exec(route) ?? [];
  return { runner, model, effort, speed };
}

function modelBrief(route: string): string {
  const { runner, model } = partsOf(route);
  return model === null ? ownerLabel('aiTool', runner) : modelLabel(model);
}

/** "Opus" to "Sonnet"; two settings of one model are told apart by their full labels. */
function swapOf(route: string, instead: string): string {
  const brief = [modelBrief(instead), modelBrief(route)] as const;
  const [to, from] = brief[0] === brief[1] ? [routeLabel(partsOf(instead)), routeLabel(partsOf(route))] : brief;
  return `Use ${to} instead of ${from}`;
}

function subjectOf({ command, route, workflowSlug, stepName }: Suggestion): string | null {
  if (command !== undefined && command !== null) return command;
  if (route !== null) return routeLabel(partsOf(route));
  const step = stepName === null ? null : ownerLabel('step', stepName);
  return [workflowSlug === null ? null : plainLabel(workflowSlug), step].filter((part) => part !== null).join(' · ') || null;
}

const onStep = (step: string | null): string => (step === null ? '' : ` for the ${step} step`);

/** Plain words only: a command stays in the row's subject line. */
function headlineOf(suggestion: Suggestion, rule: SuggestionRule): string {
  const { kind, route, instead, stepName } = suggestion;
  const step = stepName === null ? null : ownerLabel('step', stepName);
  if ((kind === 'over_provisioned' || kind === 'false_economy') && route !== null && instead !== null) {
    return `${swapOf(route, instead)}${onStep(step)}`;
  }
  if (kind === 'cache_bleed' && route !== null) return `${modelBrief(route)} pays to re-read context${onStep(step)}`;
  if (kind === 'runner_abort_rate' && route !== null) return `${modelBrief(route)} often stops early`;
  if (kind === 'bottleneck' && step !== null) return `The ${step} step takes much of the time`;
  return rule.title;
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
    case 'check_contention': return { impactLabel, impactSub: 'est. slot wait' };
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
      return {
        key,
        suggestion: primary,
        rule,
        action: SUGGESTION_ACTIONS[primary.kind],
        headline: headlineOf(primary, rule),
        subject: subjectOf(primary),
        insteadLabel: primary.instead === null ? null : routeLabel(partsOf(primary.instead)),
        mergedCount,
        ...formatImpact(primary),
      };
    });
  return { totalGroups: groups.size, items };
}
