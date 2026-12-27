import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, test } from 'vitest';
import { BreakdownSection } from './BreakdownSection';
import { modelVisualOf, niceAxisMax } from './EditorialBarRow';
import { ModelFrontierSection } from './ModelFrontierSection';
import { buildFrontier, buildRoutesTable, computeFrontierDomain, stepRoleCounts, type RankingRow } from './frontier';
import { groupAndRankSuggestions, type Suggestion } from './recommendations-rank';

const row = (over: Partial<RankingRow> = {}): RankingRow => ({
  workflowSlug: 'feature',
  workflowKind: 'delivery',
  stepType: 'agent',
  stepName: 'build',
  runner: 'claude',
  model: 'claude-opus-4-6',
  effort: 'high',
  speed: null,
  dispatches: 10,
  firstAttemptCount: 10, firstAttemptCostUsd: 10, firstAttemptActiveMs: 600_000, firstAttemptTokens: 10_000, reworkTokens: 2_500,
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
    row({ runner: 'codex', model: 'gpt-5-astra', effort: 'high', dispatches: 24, firstAttemptCount: 20, firstAttemptCostUsd: 10, avgCostUsd: 0.65, effectiveCostUsd: 0.9, firstPassRate: 0.55, finalPassRate: 0.95 }),
    row({ runner: 'claude', model: 'fable-5-2', effort: null, dispatches: 20, firstAttemptCount: 20, firstAttemptCostUsd: 12, avgCostUsd: 0.6, effectiveCostUsd: 0.75, firstPassRate: 0.8, finalPassRate: 0.97 }),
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
    // One retry is already included in the route's raw totals, alongside ten first attempts.
    row({ dispatches: 11, totalCostUsd: 11, totalActiveMs: 640_000, inputTokens: 2_500 }),
    row({ stepName: 'fix', stepType: 'repair', firstAttemptCostUsd: 2, totalCostUsd: 2, reworkCostUsd: 0 }),
    row({ model: 'claude-sonnet-4-6', dispatches: 2, firstAttemptCount: 2, firstAttemptCostUsd: 1, totalCostUsd: 1, reworkCostUsd: 0.5 }),
  ];
  const withRework = buildRoutesTable(rows, 'all', 'with_rework', 'cost');
  expect(withRework.primary).toHaveLength(1);
  expect(withRework.lowSample).toHaveLength(1);
  expect(withRework.totalCostUsd).toBe(14);
  expect(buildRoutesTable(rows, 'repair', 'with_rework', 'cost').totalCostUsd).toBe(2);
  expect(withRework.primary[0]).toMatchObject({ solidValue: 10, reworkValue: 2.5, totalValue: 12.5 });

  const firstPassOnly = buildRoutesTable(rows, 'all', 'first_pass', 'cost');
  expect(firstPassOnly.totalCostUsd).toBe(11);
  expect(firstPassOnly.primary[0]).toMatchObject({ solidValue: 10, reworkValue: 0, totalValue: 10, totalActiveMs: 600_000, totalTokens: 10_000 });

  const byTime = buildRoutesTable(rows, 'all', 'with_rework', 'time');
  expect(byTime.primary[0]).toMatchObject({ solidValue: 600_000, reworkValue: 120_000 });

  const byTokens = buildRoutesTable(rows, 'all', 'with_rework', 'tokens');
  expect(byTokens.primary[0]).toMatchObject({ solidValue: 10_000, reworkValue: 2_500, totalCostUsd: 12.5, totalActiveMs: 720_000 });
});

test('frontier and breakdown charts state the estimate basis once, with plain dollars and unpriced entries marked', () => {
  const routes = renderToStaticMarkup(createElement(ModelFrontierSection, {
    rows: [row({ costSource: 'estimated' }), row({ model: 'unmetered', costSource: 'unknown', effectiveCostUsd: null })],
  }));
  for (const text of ['Est. API value', '$1.00', '$12.50', 'No price']) expect(routes).toContain(text);
  expect(routes).not.toContain('~');

  const spend = (costSource: 'mixed' | 'unknown') => renderToStaticMarkup(createElement(BreakdownSection, {
    spend: {
      totalCostUsd: 4.5, reportedCostUsd: 2, estimatedCostUsd: 2.5, costSource, uncostedTurns: 0, categories: [],
      phases: [{ phase: 'build', dispatches: 4, costUsd: 4.5, reportedCostUsd: 2, estimatedCostUsd: 2.5, costSource, activeMs: 60_000 }],
    },
    timeSplit: { initialCheckMs: 0, baselineCheckMs: 0, mergeRetestMs: 0, checkLeaseWaitMs: 0, queueWaitMs: 0, holdWaitMs: 0, llmWaitMs: 0, llmActiveMs: 60_000 },
  }));
  expect(spend('mixed')).toContain('Est. API value · total $4.50');
  expect(spend('mixed')).not.toContain('~');
  expect(spend('unknown')).toContain('Est. API value · total No price');
});

test('advisor ranks window savings, then time, without treating prices, active time or percentages as savings', () => {
  const step = { workflowSlug: 'feature', stepName: 'build', route: 'claude/opus', instead: 'claude/sonnet' };
  const check = { workflowSlug: null, stepName: null, route: null, instead: null, command: 'npm test' };
  const suggestions: Suggestion[] = [
    { ...step, kind: 'false_economy', detail: 'Cheaper a dispatch ($1.00 against $3.00) but dearer a first-pass success ($4.00 against $3.00): its retries cost more than they save' },
    { ...step, kind: 'over_provisioned', savingUsd: 3, detail: 'claude/sonnet passes first time as often for $0.10 a dispatch against $0.40: about $3.00 saved over this window' },
    { ...check, kind: 'check_contention', impactMs: 450_000, detail: '' },
    { ...check, kind: 'check_slow', impactMs: 4_000_000, detail: '' },
    { ...step, route: null, instead: null, kind: 'bottleneck', impactMs: 30_000, detail: '90% of all step time (active 900s, waiting 30s, held 0s)' },
  ];
  expect(groupAndRankSuggestions(suggestions).items.map((item) => [item.suggestion.kind, item.impactLabel, item.impactSub])).toEqual([
    ['over_provisioned', '$3.00', 'est. saving'],
    ['check_slow', '1.1h', 'total runtime'],
    ['check_contention', '7m 30s', 'est. slot wait'],
    ['bottleneck', '30s', 'waiting & held'],
    ['false_economy', null, null],
  ]);
});
