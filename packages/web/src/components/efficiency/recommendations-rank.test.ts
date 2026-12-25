import { expect, test } from 'vitest';
import { groupAndRankSuggestions, type Suggestion } from './recommendations-rank';

test('headlines are plain English while commands and routes stay as the exact subject', () => {
  const none = { workflowSlug: null, stepName: null, route: null, instead: null, detail: '' };
  const step = { ...none, workflowSlug: 'feature', stepName: 'build' };
  const { items } = groupAndRankSuggestions([
    { ...step, kind: 'over_provisioned', route: 'claude/opus', instead: 'claude/sonnet', savingUsd: 3 },
    { ...step, kind: 'cache_bleed', route: 'claude/opus' },
    { ...none, kind: 'check_contention', command: 'npm run e2e' },
    { ...none, kind: 'runner_abort_rate', route: 'agy/gemini' },
    { ...step, kind: 'bottleneck' },
  ] satisfies Suggestion[]);
  expect(items.map(({ headline, subject }) => [headline, subject])).toEqual([
    ['Use Sonnet instead of Opus for the build step', 'claude/opus'],
    ['Opus pays to re-read context for the build step', 'claude/opus'],
    ['Checks wait for a free slot', 'npm run e2e'],
    ['Gemini often stops early', 'agy/gemini'],
    ['The build step takes much of the time', 'feature · build'],
  ]);
});
