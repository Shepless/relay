import { expect, test } from 'vitest';
import { modelVisualOf, niceAxisMax } from './EditorialBarRow';
import { buildFrontier, buildRoutesTable, computeFrontierDomain, stepRoleCounts, type RankingRow } from './frontier';
import { groupAndRankSuggestions, SUGGESTION_ACTIONS, SUGGESTION_RULES, type Suggestion } from './recommendations-rank';

const row = (over: Partial<RankingRow> = {}): RankingRow => ({
  workflowSlug: 'feature',
  workflowKind: 'delivery',
  stepName: 'build',
  runner: 'claude',
  model: 'claude-opus-4-6',
  effort: 'high',
  speed: null,
  dispatches: 10,
  firstPassCount: 8,
  firstPassRate: 0.8,
  finalPassRate: 0.95,
  repairCount: 2,
  repairRate: 0.2,
  totalCostUsd: 10,
  reportedCostUsd: 10,
  estimatedCostUsd: 0,
  costSource: 'reported',
  avgCostUsd: 1,
  effectiveCostUsd: 1.25,
  reworkCostUsd: 2.5,
  reworkActiveMs: 120_000,
  totalActiveMs: 600_000,
  avgActiveMs: 60_000,
  inputTokens: 1_000,
  outputTokens: 500,
  cacheReadTokens: 8_000,
  cacheWriteTokens: 500,
  cacheHitRate: 0.84,
  ...over,
});

test('modelVisualOf assigns canonical shape glyphs and series tokens per family', () => {
  expect(modelVisualOf('codex', 'gpt-5')).toEqual({ shape: 'square', color: 'var(--series-3)' });
  expect(modelVisualOf('agy', 'gemini-4-neon')).toEqual({ shape: 'circle', color: 'var(--series-4)' });
  expect(modelVisualOf('claude', 'claude-opus-4-6')).toEqual({ shape: 'triangle', color: 'var(--series-1)' });
  expect(modelVisualOf('claude', 'claude-sonnet-4-6')).toEqual({ shape: 'diamond', color: 'var(--series-5)' });
  expect(modelVisualOf('claude', 'fable-5-2')).toEqual({ shape: 'diamond', color: 'var(--series-2)' });
});

test('niceAxisMax rounds positive maxima up cleanly for 4 intervals', () => {
  expect([0, 0.9, 1.1, 47, 54].map(niceAxisMax)).toEqual([1, 1, 2, 60, 60]);
});

test('buildFrontier plots priced routes with first-pass rates and computes delivery mean', () => {
  const rows = [
    row({ runner: 'codex', model: 'gpt-5-astra', effort: 'high', dispatches: 20, avgCostUsd: 0.5, effectiveCostUsd: 0.9, firstPassRate: 0.55, finalPassRate: 0.95 }),
    row({ runner: 'claude', model: 'fable-5-2', effort: null, dispatches: 20, avgCostUsd: 0.6, effectiveCostUsd: 0.75, firstPassRate: 0.8, finalPassRate: 0.97 }),
    row({ runner: 'codex', model: 'unmetered', costSource: 'unknown', avgCostUsd: 0, effectiveCostUsd: null }),
    row({ workflowKind: 'thinking', stepName: 'answer', model: 'claude-opus-4-6' }),
  ];
  expect(stepRoleCounts(rows)).toEqual({ all: 3, build: 3, review: 0, repair: 0, thinking: 1 });
  const frontier = buildFrontier(rows, 'build');
  expect(frontier.points.map((p) => [p.shortLabel, p.reworkDeltaUsd])).toEqual([
    ['Fable', expect.closeTo(0.15, 9)],
    ['Astra', expect.closeTo(0.4, 9)],
  ]);
  expect(frontier.mean).toMatchObject({
    firstPassCostUsd: expect.closeTo(0.55, 9),
    effectiveCostUsd: expect.closeTo(0.825, 9),
    firstPassRate: expect.closeTo(0.675, 9),
    finalPassRate: expect.closeTo(0.96, 9),
  });
  const domain = computeFrontierDomain(frontier.points);
  expect(domain.xTicks).toHaveLength(5);
  expect(domain.yTicks[0]).toBeLessThanOrEqual(0.55);
  expect(domain.yTicks.at(-1)).toBe(1);
});

test('buildRoutesTable splits rework segments across cost/time/tokens and folds low-sample routes', () => {
  const rows = [
    row({ model: 'claude-opus-4-6', dispatches: 5, totalCostUsd: 10, reworkCostUsd: 2.5, totalActiveMs: 600_000, reworkActiveMs: 120_000 }),
    row({ model: 'claude-sonnet-4-6', dispatches: 2, totalCostUsd: 1, reworkCostUsd: 0.5 }),
  ];
  const withRework = buildRoutesTable(rows, 'all', 'with_rework', 'cost');
  expect(withRework.primary).toHaveLength(1);
  expect(withRework.lowSample).toHaveLength(1);
  expect(withRework.primary[0]).toMatchObject({ solidValue: 10, reworkValue: 2.5, totalValue: 12.5 });

  const firstPassOnly = buildRoutesTable(rows, 'all', 'first_pass', 'cost');
  expect(firstPassOnly.primary[0]).toMatchObject({ solidValue: 10, reworkValue: 0, totalValue: 10 });

  const byTime = buildRoutesTable(rows, 'all', 'with_rework', 'time');
  expect(byTime.primary[0]).toMatchObject({ solidValue: 600_000, reworkValue: 120_000 });

  const byTokens = buildRoutesTable(rows, 'all', 'with_rework', 'tokens');
  expect(byTokens.primary[0]).toMatchObject({ solidValue: 10_000, reworkValue: 2_500 });
});

test('groupAndRankSuggestions deduplicates overlapping findings, ranks by recoverable impact, and caps at 5', () => {
  const kinds = Object.keys(SUGGESTION_RULES) as (keyof typeof SUGGESTION_RULES)[];
  expect(kinds.every((kind) => SUGGESTION_ACTIONS[kind].label !== '')).toBe(true);

  const suggestions: Suggestion[] = [
    { kind: 'over_provisioned', workflowSlug: 'feature', stepName: 'build', route: 'claude/opus@high', instead: 'claude/sonnet@medium', detail: 'about $4.50 saved over this window' },
    { kind: 'over_provisioned', workflowSlug: 'bugfix', stepName: 'build', route: 'claude/opus@high', instead: 'claude/sonnet@medium', detail: 'about $12.80 saved over this window' },
    { kind: 'cache_bleed', workflowSlug: 'feature', stepName: 'review', route: 'agy/gemini-4-neon', instead: null, detail: 'Only 25% of prompt tokens came from cache' },
    { kind: 'merge_retest_overhead', workflowSlug: null, stepName: null, route: null, instead: null, command: 'npm run check', detail: 'Merge retest: 4 retests failed 2 and took 420s in all' },
    { kind: 'check_contention', workflowSlug: null, stepName: null, route: null, instead: null, command: 'npm test', detail: 'Waits 45s on average' },
    { kind: 'check_slow', workflowSlug: null, stepName: null, route: null, instead: null, command: 'pytest', detail: 'Takes 320s on average' },
    { kind: 'check_high_memory', workflowSlug: null, stepName: null, route: null, instead: null, command: 'cargo test', detail: 'Peaks at 5000 MB' },
    { kind: 'bottleneck', workflowSlug: 'feature', stepName: 'build', route: null, instead: null, detail: '60% of all step time' },
  ];

  const ranked = groupAndRankSuggestions(suggestions);
  expect(ranked.totalGroups).toBe(7);
  expect(ranked.items).toHaveLength(5);
  expect(ranked.items[0]).toMatchObject({ mergedCount: 2, impactLabel: '$12.80' });
  expect(ranked.items[0]?.headline).toBe('Route build from Opus to Sonnet');
});
