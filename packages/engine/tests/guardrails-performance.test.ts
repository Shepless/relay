import { OwnersStore } from '@relay-v3/storage';
import { execFileSync, spawn } from 'node:child_process';
import { join } from 'node:path';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import { expect, onTestFinished, test, vi } from 'vitest';
import { commit, sh, tempRepo } from './_helpers/git';
import { guardBatch, MAX_MERGE_BATCH } from '../src/git/merge-batch';
import { testProject } from './_helpers/pipeline';
import { checkGuardrails } from '../src/pipeline/project-check';
import { reconcileOwners } from '../src/guardrails/reconcile';

vi.mock('node:child_process', { spy: true });

function project() {
  const { root, repo, cleanup } = tempRepo();
  onTestFinished(cleanup);
  const conn = testProject(join(root, 'project.db'));
  onTestFinished(() => conn.db.close());
  return { repo, conn };
}

// One import, one new untouched file per commit. Keep tree fanout bounded during fixture creation.
function history(repo: string, count: number) {
  const input = Array.from({ length: count }, (_, i) =>
    `commit refs/heads/archive\ncommitter Test <test@example.invalid> ${1700000000 + i} +0000\ndata 1\nx\n` +
    `M 100644 inline archive/${Math.floor(i / 100)}/${i}\ndata ${String(i).length}\n${i}\n\n`).join('');
  execFileSync('git', ['fast-import', '--quiet'], { cwd: repo, input, timeout: 10_000 });
  sh(repo, 'checkout', '-q', 'archive');
  expect(sh(repo, 'rev-list', '--count', 'HEAD')).toBe(String(count));
}

const files = 20;
const owner = { id: 'db', job: 'Storage', paths: ['db/'], protectedPatterns: ['connect('], pureRoots: [] };
const counts = new Map([[owner.id, new Map([['connect(', files]])]]);

// Every member edits the same 20 files, retaining existing protected calls across edits.
function sources(version: number) {
  return Object.fromEntries(Array.from({ length: files }, (_, i) => [
    `client/${i}`, `connect(db${i});\n${'update(value);\n'.repeat(100)}return ${version};\n`,
  ]));
}

function workload(scale: number) {
  const { repo, conn } = project();
  history(repo, 100 * scale);
  const store = new OwnersStore(conn);
  const base = commit(repo, { 'db/store': 'connect(db)', ...sources(0) });
  const { rev } = store.saveApproved(0, base, [owner], counts);
  return { repo, conn, scale, store, rev };
}

async function measure({ repo, conn, scale, store, rev }: ReturnType<typeof workload>, size: number) {
  const base = store.read().base!;
  let tip = base;
  const members = Array.from({ length: size }, (_, i) => {
    const from = tip;
    const changes = sources(size + i);
    const to = commit(repo, changes);
    tip = to;
    const runId = 'run' + i;
    const branch = 'slice' + i;
    const build = { id: branch, runId, kind: 'build', path: repo, branch, baseCommit: from, state: 'ready' } as const;
    return { from, to, branch, sourceTip: to, runId, sliceId: branch, build, paths: Object.keys(changes) };
  });
  const signal = new AbortController().signal;
  const batch = { members, paths: members[0]!.paths };
  const lag = monitorEventLoopDelay({ resolution: 1 });
  const times: number[] = [];
  let peak = 0;
  try {
    // Warm up OS file cache, Git exec, and SQLite caches before timing so cold starts do not skew tails.
    for (let i = -1; i < 20; i++) {
      if (i === 0) lag.enable();
      if (i >= 0) store.advance(rev, tip, base, counts);
      vi.mocked(spawn).mockClear();
      const start = performance.now();
      const guard = size === 1
        ? await checkGuardrails(conn, repo, { from: base, to: tip, materialized: true, signal })
        : await guardBatch(conn, batch, signal);
      if (!guard.passed) throw new Error(guard.summary);
      // Include post-publication accounting so every sample commits a fresh SQLite cursor.
      const result = await reconcileOwners(store, { repoDir: repo, mainBranch: 'archive' },
        async () => { throw new Error('Unexpected full scan'); }, signal);
      if (i >= 0) times.push(performance.now() - start);
      expect(result.snapshot.base).toBe(tip);
      const children = vi.mocked(spawn).mock.results;
      peak = Math.max(peak, children.length);
      expect(children.every(child => child.type === 'return' && child.value.exitCode === 0)).toBe(true);
    }
  } finally {
    lag.disable();
  }
  times.sort((a, b) => a - b);
  const p50 = times[9]!;
  const p95 = times[18]!;
  const max = times[19]!;
  const lag99 = lag.percentile(99) / 1e6;
  console.info('Guardrails (ms)', { platform: process.platform, scale, size, p50, p95, max, lag99, peak });
  expect(lag.count).toBeGreaterThan(0);
  expect(lag99).toBeLessThan(25);
  // Three history queries plus diff, two cat-files and owner tree per check, then diff and two cat-files per landing.
  expect(peak).toBeLessThanOrEqual(3 + 7 * size);
  // The lag is only Relay's own when nothing else loads the host, so this file runs alone (BENCH_TESTS).
  // Wall-clock ceilings are generous; peak and p50 ratios enforce scaling.
  expect(p95).toBeLessThanOrEqual(1_000 * size);
  expect(max).toBeLessThan(1_500 * size);
  return p50;
}

test('guardrail-perf-proof stays flat across 100× untouched history and bounds full batches', async () => {
  const routine = await measure(workload(1), 1);
  const large = workload(100);
  const scaled = await measure(large, 1);
  // Allow host scheduling noise while bounding median cost per member against the 1× baseline.
  expect(scaled).toBeLessThan(routine * 2 + 25);
  const batch = await measure(large, MAX_MERGE_BATCH);
  expect(batch / MAX_MERGE_BATCH).toBeLessThan(scaled * 2 + 25);
}, 60_000);

test('guardrail-perf-proof reaps Git before a cancelled automatic check settles', async () => {
  const { repo, conn } = project();
  const from = sh(repo, 'rev-parse', 'HEAD');
  const to = commit(repo, sources(1));
  const controller = new AbortController();
  const real = await vi.importActual<typeof import('node:child_process')>('node:child_process');
  let closed = 0;
  let batchSignal: NodeJS.Signals | null = null;
  let cleanup: (() => Promise<void>) | undefined;
  const children = vi.mocked(spawn).mockClear().mockImplementation((...args) => {
    const child = real.spawn(...args);
    if (child.spawnargs.includes('cat-file') && child.spawnargs.includes('--batch')) {
      const stdin = child.stdin!;
      const finished = new Promise<void>(resolve => {
        child.once('close', (_, signal) => {
          batchSignal = signal;
          resolve();
        });
      });
      // Wait for a real blob, keeping Git blocked on further requests until cancellation.
      const end = vi.spyOn(stdin, 'end').mockImplementationOnce(input => {
        stdin.write(input);
        return stdin;
      });
      child.stdout!.once('data', () => {
        controller.abort(new Error('Cancelled'));
        // Release a missed abort so it fails the signal assertion instead of hanging.
        stdin.end();
      });
      cleanup = async () => {
        end.mockRestore();
        if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
        await finished;
      };
    }
    child.once('close', () => { closed++; });
    return child;
  });
  onTestFinished(async () => {
    children.mockReset();
    await cleanup?.();
  });
  const pending = checkGuardrails(conn, repo, { from, to, materialized: true, signal: controller.signal });
  await expect(pending).rejects.toThrow('Cancelled');
  expect(closed).toBe(children.mock.calls.length);
  expect(batchSignal).toBe('SIGTERM');
});
