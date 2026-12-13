import { expect, test } from 'vitest';
import { tempRepo } from '../git/fixture';
import type { Worktree } from '../git/worktrees';
import type { HostInput } from '../tools/preview';
import { registryPublisher, type ReleaseJobs } from './publish';

type Start = Extract<HostInput<'host.release.job'>, { op: 'start' }>;

/** A sidecar whose every job succeeds at once, keeping each started job. */
function sidecar(): { jobs: ReleaseJobs; started: Start[] } {
  const started: Start[] = [];
  const jobs: ReleaseJobs = (input) => {
    if (input.op === 'start') started.push(input);
    return Promise.resolve({
      jobId: 'job', phase: input.op === 'start' ? input.phase : 'build', status: 'succeeded', image: 'relay', digest: null, outputTail: '', error: null, durationMs: null,
    });
  };
  return { jobs, started };
}

test.each([
  { name: 'forwards the connection id on both the build and the push', target: { connectionId: 'conn-1' }, expected: ['conn-1', 'conn-1'] },
  { name: 'leaves it out for the local registry', target: {}, expected: [undefined, undefined] },
])('a registry publish $name', async ({ target, expected }) => {
  const repo = tempRepo();
  try {
    const { jobs, started } = sidecar();
    await registryPublisher(jobs, { repoDir: repo.repo, mainBranch: 'main' }, { registry: 'ghcr.io', image: 'team/app', ...target }, 1).publish({
      idempotencyKey: 'm1:1', version: 'v1.0.0', notes: '', signal: new AbortController().signal,
    });
    expect(started.map((job) => [job.phase, job.connectionId])).toEqual([['build', expected[0]], ['push', expected[1]]]);
    expect(started.every((job) => ('connectionId' in job) === (expected[0] !== undefined))).toBe(true);
  } finally {
    repo.cleanup();
  }
});

test('a registry build runs in a clean detached worktree of the pinned commit that is removed after the build, even when the build fails', async () => {
  const repo = tempRepo();
  try {
    const events: string[] = [];
    const worktrees = {
      createReplay: (_key: string, commitId: string, { install }: { install: boolean }) => { events.push(`replay:${commitId.length}:${String(install)}`); return Promise.resolve({ path: '/clean/tree' } as Worktree); },
      remove: () => { events.push('removed'); return Promise.resolve(); },
    };
    const { jobs, started } = sidecar();
    const project = { repoDir: repo.repo, mainBranch: 'main', worktrees };
    await registryPublisher(jobs, project, { registry: 'ghcr.io', image: 'team/app' }, 1).publish({ idempotencyKey: 'm1:1', version: 'v1.0.0', notes: '', signal: new AbortController().signal });
    expect(started.map((job) => [job.phase, job.worktreePath])).toEqual([['build', '/clean/tree'], ['push', undefined]]);
    expect(events).toEqual(['replay:40:false', 'removed']);

    events.length = 0;
    const failing: ReleaseJobs = () => Promise.reject(new Error('docker is down'));
    await expect(registryPublisher(failing, project, { registry: 'ghcr.io', image: 'team/app' }, 1).publish({
      idempotencyKey: 'm1:2', version: 'v1.0.1', notes: '', signal: new AbortController().signal,
    })).rejects.toThrow('docker is down');
    expect(events).toEqual(['replay:40:false', 'removed']);
  } finally {
    repo.cleanup();
  }
});
