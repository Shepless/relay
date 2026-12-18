// @vitest-environment jsdom
import type { RpcOutput, SliceStatus } from '@relay-v3/contract';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, test } from 'vitest';
import { TooltipProvider } from '../ui/tooltip';
import { SliceStepTrack } from './SliceStepTrack';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

type Detail = RpcOutput<'pipeline.slice'>;

afterEach(() => void (document.body.innerHTML = ''));

const marks = (detail: Partial<Detail>, status: SliceStatus) => {
  const host = document.body.appendChild(document.createElement('div'));
  act(() => createRoot(host).render(<TooltipProvider><SliceStepTrack detail={{ steps: [], currentStep: null, ...detail } as Detail} status={status} now={0} /></TooltipProvider>));
  return Array.from(host.querySelectorAll('[aria-label="Steps"] li'), (row) => row.textContent);
};

const ran = (name: string, type: string, status: string, durationMs: number | null) => ({ name, type, status, durationMs });

test.each<[string, SliceStatus, string]>([
  ['running', { kind: 'building', label: 'Running' }, 'Test, active—'],
  ['retrying', { kind: 'retrying', label: 'Retrying' }, 'Test, needs your input—'],
])('Merge failed, Repair succeeded, Test %s again: steps after Test reset to pending and Repair leaves the track', (_, status, current) => {
  expect(marks({
    stepNames: ['build', 'test', 'review', 'merge'], currentStep: 'test',
    steps: [ran('build', 'agent', 'succeeded', 240_000), ran('test', 'tests', 'running', null), ran('review', 'review', 'succeeded', 60_000),
      ran('merge', 'merge', 'failed', 5_000), ran('repair', 'repair', 'succeeded', 90_000)],
  }, status)).toEqual(['Build, done4m 00s', current, 'Review, pending—', 'Merge, pending—']);
});

test('Repair shows while it is the current step, with the steps after it still pending', () => {
  expect(marks({
    stepNames: ['build', 'repair', 'merge'], currentStep: 'repair',
    steps: [ran('build', 'agent', 'succeeded', 240_000), ran('repair', 'repair', 'running', null), ran('merge', 'merge', 'failed', 5_000)],
  }, { kind: 'building', label: 'Running' })).toEqual(['Build, done4m 00s', 'Repair, active—', 'Merge, pending—']);
});
