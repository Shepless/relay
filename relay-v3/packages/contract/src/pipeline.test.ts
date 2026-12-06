import { expect, test } from 'vitest';
import { DEFAULT_PRESETS, presetMerges, presetProblems, SLICE_KINDS, type PipelinePreset, type PipelineStep } from './index';

test('all five default presets validate cleanly, and only spike does not merge', () => {
  expect(SLICE_KINDS).toEqual(['feature', 'bugfix', 'docs', 'revert', 'spike']);
  for (const kind of SLICE_KINDS) {
    const preset = DEFAULT_PRESETS[kind];
    expect(preset.kind).toBe(kind);
    expect(presetProblems(preset), kind).toEqual([]);
    expect(presetMerges(preset), kind).toBe(kind !== 'spike');
  }
});

test('the step schema refuses a step routed the wrong way or with bad limits', () => {
  const bad: PipelineStep = {
    step_name: 'build', step_type: 'agent', role: null, adapter: 'merge-queue', base_tier: null, max_retries: -1, timeout_ms: 0,
  };
  expect(presetProblems({ kind: 'feature', steps: [bad] })).toEqual([
    'build: needs a role', 'build: must not name an adapter', 'build: needs a base_tier',
    'build: max_retries must be a whole number of 0 or more', 'build: timeout_ms must be a whole number above 0',
  ]);
});

test('the step schema refuses blank route fields, an infinite cap and an unknown kind', () => {
  const agent: PipelineStep = {
    step_name: 'build', step_type: 'agent', role: '  ', adapter: null, base_tier: 'fast', max_retries: 0, timeout_ms: 1, token_or_cost_cap: Infinity,
  };
  const command: PipelineStep = { ...agent, step_name: 'test', step_type: 'command', role: null, adapter: '', base_tier: null, token_or_cost_cap: 1 };
  const preset = { kind: 'chore', steps: [agent, command] } as unknown as PipelinePreset;
  expect(presetProblems(preset)).toEqual([
    'build: needs a role', 'build: token_or_cost_cap must be a finite number above 0', 'test: needs an adapter', 'unknown kind chore',
  ]);
});

test('a preset refuses a merge before its last step and repeated step names', () => {
  const [build, check, , merge] = DEFAULT_PRESETS.feature.steps as PipelineStep[];
  expect(presetProblems({ kind: 'feature', steps: [build!, merge!, check!, check!] })).toEqual([
    'step names must be unique', 'the merge step must be the last step',
  ]);
});
