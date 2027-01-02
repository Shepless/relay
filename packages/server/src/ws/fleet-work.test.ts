import type { RpcOutput } from '@relay-v3/contract';
import { expect, test } from 'vitest';
import { readLiveJobs, readOverruled } from './fleet-work';

type Run = RpcOutput<'pipeline.runs'>['runs'][number];
const REMOTE = '11111111-1111-4111-8111-111111111111';
const run = (fields: Partial<Run>): Run => ({ runId: 'r' as never, sliceId: null, sessionId: null, step: null, status: 'running', startedAt: 100, endedAt: null, ...fields });
const step = (name: string, status: string, fields: object = {}) => ({ name, type: 'agent', status, ...fields });

const RUNS: Record<string, Run[]> = {
  alpha: [
    // dual review: each running lane is its own job, on its own machine; the finished build is not
    run({ sliceId: 's1' as never, steps: [step('build', 'succeeded', { startedAt: 110 }), step('review', 'running', { startedAt: 200, workerId: REMOTE }), step('review', 'running', { startedAt: 210, workerId: null })] }),
    // open but idle (held, waiting out a retry or an owner ruling, a playbook parked at its gate): not a job
    run({ sliceId: 's2' as never, step: 'build', steps: [step('build', 'failed', { startedAt: 120 })] }),
    run({ steps: [step('draft', 'running', { startedAt: 300 })] }),
  ],
  beta: [run({ sessionId: 'c1' as never, startedAt: 500, steps: [step('chat', 'running')] })],
};

const call = (async (projectId: string, name: string, input: { scope?: string }) => {
  if (projectId === 'broken') throw new Error('engine gone');
  if (name === 'roadmap.item') return { title: 'Fix login' };
  if (name === 'efficiency.report') return { checkHealth: { machines: [{ workerId: REMOTE, slices: projectId === 'alpha' ? 2 : 1, lastSeenAt: projectId === 'alpha' ? 900 : 700 }] } };
  expect(input).toEqual({ scope: 'running' }); // never a window of the newest runs, which a long job falls out of
  return { runs: RUNS[projectId] ?? [], more: false };
}) as never;

test('only running step dispatches are jobs, one per lane on its machine, and an engine that fails is left out', async () => {
  expect(await readLiveJobs(call, ['alpha', 'beta', 'broken'])).toEqual([
    { projectId: 'alpha', title: 'Fix login', step: 'review', startedAt: 200, workerId: REMOTE },
    { projectId: 'alpha', title: 'Fix login', step: 'review', startedAt: 210, workerId: null },
    { projectId: 'alpha', title: 'Workflow run', step: 'draft', startedAt: 300, workerId: null },
    { projectId: 'beta', title: 'Lead chat', step: 'chat', startedAt: 500, workerId: null },
  ]);
  expect(await readOverruled(call, ['alpha', 'beta', 'broken'])).toEqual(new Map([[REMOTE, { slices: 3, lastSeenAt: 900 }]]));
});
