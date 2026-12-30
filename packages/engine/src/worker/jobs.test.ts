import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { afterAll, expect, test } from 'vitest';
import { commit, read, sh, tempRepo } from '../git/fixture';
import { createBundle, JOB_REF } from '../git/bundle';
import { createWorkerJobs } from './jobs';
import { hostSystem } from './supervision';
import type { WorkspaceInput } from './workspace';

const { root, repo, cleanup } = tempRepo();
afterAll(cleanup);
const runId = '11111111-1111-4111-8111-111111111111' as WorkspaceInput['runId'];
const jobId = (n: number) => `22222222-2222-4222-8222-22222222222${n}` as WorkspaceInput['jobId'];

// A killed child can still have a PID until init reaps it. Check the whole group for running processes.
const runningGroup = (pid: number): number => {
  const group = Number(execFileSync('ps', ['-o', 'pgid=', '-p', String(pid)], { encoding: 'utf8', timeout: 1000 }));
  expect(hostSystem().members(group)).toContain(pid);
  return group;
};

test('a cancel ends the whole install or git step before it settles, drops queued work and leaves the folder usable', async () => {
  const jobs = createWorkerJobs(join(root, 'home'));
  const runDir = join(root, 'home', 'jobs', 'runs', runId);
  const tip = sh(repo, 'rev-parse', 'HEAD');
  const file = join(root, 'full.bundle');
  await createBundle(repo, { file, ref: JOB_REF(jobId(1)), tip });
  const input = (n: number, install: string[] = []): WorkspaceInput =>
    ({ runId, jobId: jobId(n), inputCommit: tip, setup: { machine: null, workspaceCommand: install[0] ?? null, localFiles: [] }, ...(n === 1 ? { bundle: { file } } : {}) });
  const session = new AbortController();
  const ran: number[] = [];
  let started!: () => void;
  const installing = new Promise<void>((resolve) => { started = resolve; });

  const long = jobs.run(input(1, ['sleep 60 >/dev/null 2>&1 & echo $! > ../child.pid; echo up; wait']), { signal: session.signal, onOutput: () => started() },
    async () => void ran.push(1));
  const queued = jobs.run(input(2), { signal: session.signal }, async () => void ran.push(2));
  await installing;
  const installer = runningGroup(Number(read(runDir, 'child.pid')));
  jobs.cancel(jobId(2));
  jobs.cancel(jobId(1));
  await expect(long).rejects.toThrow(/abort/i);
  expect(hostSystem().members(installer)).toEqual([]);
  await expect(queued).rejects.toThrow(/abort/i);

  await jobs.run(input(3), { signal: session.signal }, async () => void ran.push(3));
  expect(ran).toEqual([3]);

  // Git starts the filter as a child of its own, which a signal to git alone leaves running.
  const filtered = commit(repo, { '.gitattributes': '*.slow filter=slow', 'a.slow': 'x' });
  const next = join(root, 'next.bundle');
  await createBundle(repo, { file: next, ref: JOB_REF(jobId(4)), tip: filtered, base: tip });
  sh(join(runDir, 'tree'), 'config', 'filter.slow.smudge', 'sleep 60 & echo $! > ../filter.pid; wait');
  const checkout = jobs.run({ ...input(4), inputCommit: filtered, bundle: { file: next, base: tip } }, { signal: session.signal }, async () => void ran.push(4));
  await expect.poll(() => read(runDir, 'filter.pid')).toMatch(/\d\n/);
  const filter = runningGroup(Number(read(runDir, 'filter.pid')));
  jobs.cancel(jobId(4));
  await expect(checkout).rejects.toThrow(/abort/i);
  expect(hostSystem().members(filter)).toEqual([]);
  expect(ran).toEqual([3]);
});
