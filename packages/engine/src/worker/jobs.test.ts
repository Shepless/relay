import { join } from 'node:path';
import { afterAll, expect, test } from 'vitest';
import { read, sh, tempRepo } from '../git/fixture';
import { createBundle, JOB_REF } from '../git/bundle';
import { createWorkerJobs } from './jobs';
import type { WorkspaceInput } from './workspace';

const { root, repo, cleanup } = tempRepo();
afterAll(cleanup);
const runId = '11111111-1111-4111-8111-111111111111' as WorkspaceInput['runId'];
const jobId = (n: number) => `22222222-2222-4222-8222-22222222222${n}` as WorkspaceInput['jobId'];

const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

test('a cancel kills the whole install, drops queued work and leaves the folder usable', async () => {
  const jobs = createWorkerJobs(join(root, 'home'));
  const tip = sh(repo, 'rev-parse', 'HEAD');
  const file = join(root, 'full.bundle');
  await createBundle(repo, { file, ref: JOB_REF(jobId(1)), tip });
  const input = (n: number, install: string[] = []): WorkspaceInput =>
    ({ runId, jobId: jobId(n), inputCommit: tip, recipe: { install, copy: [], link: [] }, ...(n === 1 ? { bundle: { file } } : {}) });
  const session = new AbortController();
  const ran: number[] = [];
  const pids: number[] = [];
  let started!: () => void;
  const installing = new Promise<void>((resolve) => { started = resolve; });

  const long = jobs.run(input(1, ['sleep 60 >/dev/null 2>&1 & echo $! > ../child.pid; echo up; wait']), { signal: session.signal, onOutput: () => started() },
    async () => void ran.push(1));
  const queued = jobs.run(input(2), { signal: session.signal }, async () => void ran.push(2));
  await installing;
  pids.push(Number(read(join(root, 'home', 'jobs', 'runs', runId), 'child.pid')));
  jobs.cancel(jobId(2));
  jobs.cancel(jobId(1));
  await expect(long).rejects.toThrow(/abort/i);
  await expect(queued).rejects.toThrow(/abort/i);
  await expect.poll(() => pids.some(alive)).toBe(false);

  await jobs.run(input(3), { signal: session.signal }, async () => void ran.push(3));
  expect(ran).toEqual([3]);
});
