// @vitest-environment jsdom
import type { RpcOutput } from '@relay-v3/contract';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, expect, test, vi } from 'vitest';
import { TooltipProvider } from '../../ui/tooltip';
import { BreakdownSection } from './BreakdownSection';
import { KpiStrip } from './KpiStrip';
import { ReleaseTrendsSection } from './ReleaseTrendsSection';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

type Report = RpcOutput<'efficiency.report'>;
type Release = Report['releases'][number];

const MIN = 60_000;
const release = (over: Partial<Release>): Release => ({
  releaseId: 'r', version: null, title: 'Release', milestoneCode: null, milestoneTitle: '', state: 'released', createdAt: 1, releasedAt: null,
  sliceCount: 4, costedSliceCount: 0, measuredSliceCount: 4, totalCostUsd: null, costPerSliceUsd: null, reportedCostUsd: 0, estimatedCostUsd: 0,
  costSource: 'unknown', avgDeliveryMs: 10 * MIN, medianDeliveryMs: 8 * MIN, firstPassRate: 0.5, reworkRate: 0.25, repairDispatches: 1, ...over,
});
// a v2 release priced nowhere, then a costed one that is partly estimated
const V2 = release({ releaseId: 'r-v2', version: '2.0.0', createdAt: 1, releasedAt: Date.UTC(2026, 10, 1) });
const V3 = release({
  releaseId: 'r-v3', version: '3.0.0', milestoneCode: 'M40', createdAt: 2, releasedAt: Date.UTC(2026, 11, 8), costedSliceCount: 2, totalCostUsd: 4,
  costPerSliceUsd: 2, reportedCostUsd: 1, estimatedCostUsd: 3, costSource: 'mixed', avgDeliveryMs: 20 * MIN, medianDeliveryMs: 18 * MIN, firstPassRate: 1, reworkRate: 0,
});
const SPEND: Report['spend'] = {
  totalCostUsd: 4.5, reportedCostUsd: 1.5, estimatedCostUsd: 3, costSource: 'mixed', uncostedTurns: 3,
  categories: [
    { category: 'delivery', dispatches: 5, turns: 9, costUsd: 3, reportedCostUsd: 1, estimatedCostUsd: 2, costSource: 'mixed', activeMs: 1, inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0, cacheHitRate: null },
    { category: 'lead_chat', dispatches: 0, turns: 4, costUsd: 1, reportedCostUsd: 1, estimatedCostUsd: 0, costSource: 'reported', activeMs: 1, inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0, cacheHitRate: null },
    { category: 'playbook', dispatches: 1, turns: 1, costUsd: 0.5, reportedCostUsd: 0, estimatedCostUsd: 0.5, costSource: 'estimated', activeMs: 1, inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0, cacheHitRate: null },
    { category: 'worker', dispatches: 1, turns: 1, costUsd: 0, reportedCostUsd: 0, estimatedCostUsd: 0, costSource: 'unknown', activeMs: 1, inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0, cacheHitRate: null },
  ],
  phases: [
    { phase: 'build', dispatches: 3, costUsd: 2, reportedCostUsd: 1, estimatedCostUsd: 1, costSource: 'mixed', activeMs: 1 },
    { phase: 'lead_chat', dispatches: 0, costUsd: 1, reportedCostUsd: 1, estimatedCostUsd: 0, costSource: 'reported', activeMs: 1 },
    { phase: 'playbook', dispatches: 1, costUsd: 0.5, reportedCostUsd: 0, estimatedCostUsd: 0.5, costSource: 'estimated', activeMs: 1 },
    { phase: 'worker', dispatches: 1, costUsd: 0, reportedCostUsd: 0, estimatedCostUsd: 0, costSource: 'unknown', activeMs: 1 },
  ],
};
const CACHE: Report['cacheByModel'] = [{ runner: 'claude', model: 'opus', dispatches: 2, inputTokens: 100, outputTokens: 10, cacheReadTokens: 300, cacheWriteTokens: 0, thoughtTokens: 0, totalCostUsd: 1, reportedCostUsd: 1, estimatedCostUsd: 0, costSource: 'reported', cacheHitRate: 0.75 }];
const TIME: Report['timeSplit'] = { llmActiveMs: 30 * MIN, llmWaitMs: 0, initialCheckMs: 6 * MIN, mergeRetestMs: 3 * MIN, baselineCheckMs: 0, checkLeaseWaitMs: MIN, queueWaitMs: 12 * MIN, holdWaitMs: 2 * MIN };

const roots: Root[] = [];
const show = (node: React.ReactNode) => {
  const at = document.body.appendChild(document.createElement('div'));
  const root = createRoot(at);
  roots.push(root);
  act(() => root.render(<TooltipProvider>{node}</TooltipProvider>));
  return at;
};
const click = (node: Element | null | undefined) => act(() => void node?.dispatchEvent(new MouseEvent('click', { bubbles: true })));
const text = (at: ParentNode) => at.textContent ?? '';
const legend = (at: ParentNode) => Array.from(at.querySelectorAll('[aria-label="Legend"] li')).map((item) => item.textContent);
const chartTitles = (at: ParentNode) => Array.from(at.querySelectorAll('svg[role="img"]')).map((svg) => svg.getAttribute('aria-label'));

afterEach(() => {
  act(() => roots.splice(0).forEach((root) => root.unmount()));
  document.body.innerHTML = '';
});

test('the release metric switches the chart, and a release row or a chart point selects that release', () => {
  const onSelect = vi.fn();
  const at = show(<ReleaseTrendsSection report={{ releases: [V3, V2] }} onSelectRelease={onSelect} />);
  expect(chartTitles(at)).toEqual(['Delivery time per slice']);
  expect(legend(at)).toEqual(['Median', 'Average']);

  click(Array.from(at.querySelectorAll('[role="radio"]')).find((radio) => radio.textContent === 'Cost / slice'));
  expect(chartTitles(at)).toEqual(['Cost per slice']);
  expect(legend(at)).toEqual(['Reported', 'Estimated']);
  expect(text(at)).toContain('1 releases without this measure are left out.'); // the uncosted v2 release has no point

  click(Array.from(at.querySelectorAll('[role="radio"]')).find((radio) => radio.textContent === 'First-pass %'));
  expect(chartTitles(at)).toEqual(['First-pass rate']);
  expect(legend(at)).toEqual([]); // one series needs no legend

  click(at.querySelector('[data-hit="0"]')); // oldest first: the v2 release
  expect(onSelect).toHaveBeenLastCalledWith('r-v2');
  click(Array.from(at.querySelectorAll('li button')).find((row) => text(row).includes('3.0.0')));
  expect(onSelect).toHaveBeenLastCalledWith('r-v3');
});

test('an uncosted release says No cost data rather than $0.00, and every release row shows it opens a drill-down', () => {
  const at = show(<ReleaseTrendsSection report={{ releases: [V3, V2] }} onSelectRelease={vi.fn()} />);
  const buttons = Array.from(at.querySelectorAll('li button'));
  const rows = buttons.map((row) => text(row));
  expect(rows[0]).toContain('$4.00');
  expect(rows[0]).toContain('Mixed');
  expect(rows[1]).toContain('No cost data');
  expect(text(at)).not.toContain('$0.00');
  for (const row of buttons) {
    expect(row.className).toContain('cursor-pointer');
    expect(row.querySelector('svg.lucide-chevron-right')).not.toBeNull();
  }
});

test('the headline figures roll the releases up, and say so when there is nothing to roll up', () => {
  const kpis = (node: React.ReactNode) => Array.from(show(node).querySelectorAll('[data-slot="card"]')).map((card) => text(card));
  expect(kpis(<KpiStrip report={{ releases: [V3, V2], spend: SPEND, cacheByModel: CACHE }} />)).toEqual([
    'Total spend$4.50Mixed3 turns without cost data',
    'Delivery time15.0 minMedian 13.0 min',
    'First-pass rate75%Slices that passed first time',
    'Cache hit rate75%Prompt tokens served from cache',
  ]);
  expect(kpis(<KpiStrip report={{ releases: [], spend: { ...SPEND, totalCostUsd: 0, costSource: 'unknown', uncostedTurns: 0 }, cacheByModel: [] }} />)[0]).toContain('No cost data');
});

test('with no releases, no costed release, or no data at all, each part says so instead of drawing', () => {
  const none = show(<ReleaseTrendsSection report={{ releases: [] }} onSelectRelease={vi.fn()} />);
  expect(text(none)).toContain('No releases yet');
  expect(none.querySelector('svg')).toBeNull();

  const uncosted = show(<ReleaseTrendsSection report={{ releases: [V2] }} onSelectRelease={vi.fn()} />);
  click(Array.from(uncosted.querySelectorAll('[role="radio"]')).find((radio) => radio.textContent === 'Cost / slice'));
  expect(text(uncosted)).toContain('No cost data for these releases.');
  expect(uncosted.querySelector('svg[role="img"]')).toBeNull();
});

test('spend shows every kind of work beside the delivery phases with neutral source badges, and time splits initial checks from merge retests', () => {
  const at = show(<BreakdownSection spend={SPEND} timeSplit={TIME} />);
  const [spend, time] = Array.from(at.querySelectorAll('[role="region"]'));
  expect(chartTitles(spend as Element)).toEqual(['Spend by phase']);
  const phases = Array.from((spend as Element).querySelectorAll('[data-hit]')).length;
  expect(phases).toBe(4); // build, Lead chat, playbooks, workers
  const kinds = Array.from((spend as Element).querySelectorAll('ul[aria-label="Spend by kind of work"] li')).map((li) => text(li));
  expect(kinds).toEqual(['Delivery$3.00Mixed', 'Lead chat$1.00Reported', 'Playbooks$0.500Estimated', 'WorkersNo cost data']);
  expect(chartTitles(time as Element)).toEqual(['Delivery time split']);
  expect(Array.from(time?.querySelectorAll('[data-hit]') ?? [])).toHaveLength(6);
  click(Array.from((time as Element).querySelectorAll('[role="radio"]')).find((radio) => radio.textContent === 'Table'));
  const rows = Array.from((time as Element).querySelectorAll('tbody tr')).map((row) => text(row));
  expect(rows).toEqual(['Model working30', 'Initial checks6', 'Merge retests3', 'Waiting for lease1', 'Queue wait12', 'Hold wait2']);
});

test('a window with no spend or time recorded says so in each panel', () => {
  const quiet: Report['timeSplit'] = { ...TIME, llmActiveMs: 0, initialCheckMs: 0, mergeRetestMs: 0, checkLeaseWaitMs: 0, queueWaitMs: 0, holdWaitMs: 0 };
  const at = show(<BreakdownSection spend={{ ...SPEND, phases: [], categories: [] }} timeSplit={quiet} />);
  expect(text(at)).toContain('No spend in this window yet.');
  expect(text(at)).toContain('No delivery time recorded in this window yet.');
  expect(at.querySelector('svg')).toBeNull();
});
