import { expect, test } from 'vitest';
import { groupAndRankSuggestions, type Suggestion } from './recommendations-rank';

test('headlines are plain English while models are named in words; only a command stays exact', () => {
  const none = { workflowSlug: null, stepName: null, route: null, instead: null, detail: '' };
  const step = { ...none, workflowSlug: 'feature', stepName: 'build' };
  const { items } = groupAndRankSuggestions([
    { ...step, kind: 'over_provisioned', route: 'claude/opus', instead: 'claude/sonnet', savingUsd: 3 },
    { ...step, kind: 'cache_bleed', route: 'claude/opus' },
    { ...none, kind: 'check_contention', command: 'npm run e2e' },
    { ...none, kind: 'runner_abort_rate', route: 'agy/gemini' },
    { ...step, kind: 'bottleneck' },
  ] satisfies Suggestion[]);
  expect(items.map(({ headline, subject, insteadLabel }) => [headline, subject, insteadLabel])).toEqual([
    ['Use Sonnet instead of Opus for the Build step', 'Opus (Claude)', 'Sonnet (Claude)'],
    ['Opus pays to re-read context for the Build step', 'Opus (Claude)', null],
    ['Checks wait for a free slot', 'npm run e2e', null],
    ['Gemini often stops early', 'Gemini', null],
    ['The Build step takes much of the time', 'Feature · Build', null],
  ]);
});
