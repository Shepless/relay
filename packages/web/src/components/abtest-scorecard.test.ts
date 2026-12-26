import type { AbTestCard } from '@relay-v3/contract';
import { expect, test } from 'vitest';
import { controlSummary } from './abtest-scorecard';

const arm = (more: Record<string, unknown>) => ({ route: null, passed: true, durationMs: 0, costUsd: 0, costSource: null, ...more });
const run = (trials: readonly unknown[], summary: Record<string, unknown>) => ({ trials, summary }) as unknown as AbTestCard;

test('with no completed trial, the Control totals every recorded arm as a baseline', () => {
  const trials = [
    { status: 'running', control: arm({ durationMs: 1000, costUsd: 0.5, costSource: 'reported', repairCount: 1 }) },
    { status: 'pending', control: arm({ passed: false, durationMs: 2001, costUsd: 1, costSource: 'estimated', repairCount: 2 }) },
    { status: 'pending', control: null },
  ];
  expect(controlSummary(run(trials, { completedTrials: 0 }))).toEqual({
    baselineOnly: true, controls: 2, passed: 1, avgMs: 1501, avgRepairs: 1.5, avgFindings: null, totalCostUsd: 1.5, costSource: 'mixed',
  });
});

test('once a trial completes, the Control is the matched totals over completed trials only', () => {
  const trials = [{ status: 'completed', control: arm({}) }, { status: 'running', control: arm({}) }];
  const summary = { completedTrials: 1, controlPassed: 1, controlAvgMs: 900, controlAvgRepairs: 0, controlAvgFindings: null, controlTotalCostUsd: 0.2, controlCostSource: 'reported' };
  expect(controlSummary(run(trials, summary))).toEqual({
    baselineOnly: false, controls: 1, passed: 1, avgMs: 900, avgRepairs: 0, avgFindings: null, totalCostUsd: 0.2, costSource: 'reported',
  });
});
