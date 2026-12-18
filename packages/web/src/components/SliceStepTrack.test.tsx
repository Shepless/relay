// @vitest-environment jsdom
import type { RpcOutput, SliceStatus } from '@relay-v3/contract';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, test } from 'vitest';
import { SliceStepTrack } from './SliceStepTrack';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

type Detail = RpcOutput<'pipeline.slice'>;

afterEach(() => void (document.body.innerHTML = ''));

const marks = (detail: Partial<Pick<Detail, 'currentStep' | 'steps' | 'stepNames'>>, status: SliceStatus) => {
  const host = document.body.appendChild(document.createElement('div'));
  act(() => createRoot(host).render(<SliceStepTrack detail={{ steps: [], currentStep: null, ...detail }} status={status} now={0} />));
  return Array.from(host.querySelectorAll('[aria-label="Steps"] li'), (row) => row.textContent);
};

const ran = (name: string, type: string, status: string, durationMs: number | null) => ({ name, type, status, durationMs });

test('retrying Test keeps the repair and resets stale outcomes and timings', () => {
  expect(marks({
    stepNames: ['build', 'test', 'review', 'repair', 'merge'], currentStep: 'test',
    steps: [ran('build', 'agent', 'succeeded', 240_000), ran('test', 'tests', 'running', null), ran('review', 'review', 'succeeded', 60_000),
      ran('merge', 'merge', 'failed', 5_000), ran('repair', 'repair', 'succeeded', 90_000)],
  }, { kind: 'retrying', label: 'Retrying' })).toEqual(['Build, done4m 00s', 'Test, active—', 'Review, pending—', 'Repair, looped1m 30s', 'Merge, pending—']);
});

test('Repair shows while it is the current step, with the steps after it still pending', () => {
  expect(marks({
    stepNames: ['build', 'repair', 'merge'], currentStep: 'repair',
    steps: [ran('build', 'agent', 'succeeded', 240_000), ran('repair', 'repair', 'running', null), ran('merge', 'merge', 'failed', 5_000)],
  }, { kind: 'building', label: 'Running' })).toEqual(['Build, done4m 00s', 'Repair, active—', 'Merge, pending—']);
});

test.each([['replan', 'agent', 'Replan'], ['approval', 'gate', 'Approval']])('%s can return to Build', (name, type, label) => {
  expect(marks({
    stepNames: ['build', name], currentStep: 'build', steps: [ran(name, type, 'succeeded', 1000)],
  }, { kind: 'building', label: 'Running' })).toEqual(['Build, active—', label + ', looped1s']);
});

test('a completed slice keeps a successful repair without the return arrow', () => {
  expect(marks({
    steps: [ran('repair', 'repair', 'succeeded', 1000), ran('merge', 'merge', 'succeeded', 2000)],
  }, { kind: 'merged', label: 'Merged' })).toEqual(['Repair, done1s', 'Merge, done2s']);
  expect(document.querySelector('polygon')).toBeNull();
});
