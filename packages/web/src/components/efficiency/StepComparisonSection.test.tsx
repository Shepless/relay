// @vitest-environment jsdom
import type { RpcOutput } from '@relay-v3/contract';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, expect, test } from 'vitest';
import { TooltipProvider } from '../../ui/tooltip';
import { DiagnosticsSection } from './DiagnosticsSection';
import { StepComparisonSection } from './StepComparisonSection';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

type Report = RpcOutput<'efficiency.report'>;
type Row = Report['rows'][number];

const row = (over: Partial<Row> = {}): Row => ({
  workflowSlug: 'feature', workflowKind: 'delivery', stepName: 'build', runner: 'claude', model: 'sonnet', effort: 'high', speed: null,
  dispatches: 5, firstPassCount: 4, firstPassRate: 0.8, repairCount: 1, repairRate: 0.2,
  totalCostUsd: 0.5, reportedCostUsd: 0.5, estimatedCostUsd: 0, costSource: 'reported', avgCostUsd: 0.1, totalActiveMs: 300_000, avgActiveMs: 60_000,
  inputTokens: 1000, outputTokens: 500, cacheReadTokens: 800, cacheWriteTokens: 0, cacheHitRate: 0.8,
  ...over,
});

let root: Root | undefined;
let host: HTMLElement | undefined;
afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  root = undefined;
});
function mount(node: React.ReactNode): HTMLElement {
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
  act(() => root?.render(<TooltipProvider>{node}</TooltipProvider>));
  return host;
}

test('only a route with fewer than 3 dispatches is flagged Low sample, and each row shows its figures', () => {
  const view = mount(<StepComparisonSection rows={[row(), row({ model: 'haiku', dispatches: 2 }), row({ model: 'opus', dispatches: 3, costSource: 'estimated' })]} />);
  const cards = Array.from(view.querySelectorAll('section > div > div'));
  expect(cards.map((card) => card.textContent?.includes('Low sample'))).toEqual([false, true, false]);
  expect(cards[0]?.textContent).toContain('n = 5');
  expect(cards[0]?.textContent).toMatch(/First pass80%.*Repair20%.*Avg cost\$0\.100.*Total cost\$0\.500Reported.*Avg active time1\.0 min.*Cache hit80%/);
  expect(cards[2]?.textContent).toContain('Estimated');
});

test('routes are grouped under one panel per workflow step', () => {
  const view = mount(<StepComparisonSection rows={[row(), row({ stepName: 'review', model: 'opus' }), row({ model: 'haiku' })]} />);
  expect(Array.from(view.querySelectorAll('section > header'), (header) => header.firstChild?.textContent)).toEqual(['feature · build', 'feature · review']);
  expect(view.querySelectorAll('section > div > div')).toHaveLength(3);
});

test('steps with no rows show an empty state', () => {
  expect(mount(<StepComparisonSection rows={[]} />).textContent).toContain('No step has run in this window.');
});

test('diagnostics list current and retired failure kinds, verdicts and per-model cache bars', () => {
  const view = mount(
    <DiagnosticsSection
      failures={[{ failureKind: 'tests_failed', count: 3, timeLostMs: 90_000, costLostUsd: 0.25 }, { failureKind: 'legacy_kind', count: 1, timeLostMs: 0, costLostUsd: 0 }]}
      verdicts={[{ verdict: 'changes_needed', count: 2, totalActiveMs: 10_000, totalCostUsd: 0.05 }]}
      cacheByModel={[
        { runner: 'claude', model: 'sonnet', dispatches: 4, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, thoughtTokens: 0, totalCostUsd: 0, reportedCostUsd: 0, estimatedCostUsd: 0, costSource: 'unknown', cacheHitRate: 0.75 },
        { runner: 'codex', model: 'gpt', dispatches: 1, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, thoughtTokens: 0, totalCostUsd: 0, reportedCostUsd: 0, estimatedCostUsd: 0, costSource: 'unknown', cacheHitRate: null },
      ]}
    />,
  );
  const text = view.textContent ?? '';
  expect(text).toContain('Tests failed3× · 1.5 min · $0.250');
  expect(text).toContain('legacy_kindRetired');
  expect(text).toContain('Changes needed2×');
  expect(text).toContain('Not reported');
  const bars = Array.from(view.querySelectorAll('[role="progressbar"]'));
  expect(bars.map((bar) => bar.getAttribute('aria-valuenow'))).toEqual(['75']);
  expect(view.innerHTML).not.toMatch(/#[0-9a-f]{3,8}\b/i);
});

test('diagnostics show an empty state in each panel', () => {
  const text = mount(<DiagnosticsSection failures={[]} verdicts={[]} cacheByModel={[]} />).textContent ?? '';
  expect(text).toContain('No failures in this window.');
  expect(text).toContain('No reviews in this window.');
  expect(text).toContain('No model usage in this window.');
});
