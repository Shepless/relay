// Process-tree telemetry: only the child's own tree, bounded per tick, null-safe off Linux.
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { NO_METRICS, ProcSampler, sampleTree } from './proc-metrics';

let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'proc-'));
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

/** A fake `/proc/<pid>` with CPU ticks (utime, stime, cutime, cstime), resident memory and children. */
function proc(pid: number, ticks: [number, number, number, number], rssKb: number, children: number[] = []): void {
  const base = join(root, String(pid));
  mkdirSync(join(base, 'task', String(pid)), { recursive: true });
  // Fields 3–13 (state … cmajflt), then utime, stime, cutime, cstime; the name has a space and a ')' to parse past.
  writeFileSync(join(base, 'stat'), `${pid} (my (cmd) x) S 1 1 1 0 -1 0 0 0 0 0 ${ticks.join(' ')} 20 0 1 0 0 0 0`);
  writeFileSync(join(base, 'status'), `Name:\tcmd\nVmRSS:\t   ${rssKb} kB\nThreads:\t1\n`);
  writeFileSync(join(base, 'task', String(pid), 'children'), children.length ? `${children.join(' ')} ` : '');
}

test('sums the tree under the child, its reaped children\'s time included, and nothing outside it', async () => {
  proc(100, [10, 5, 3, 2], 1024, [101, 102]);
  proc(101, [1, 1, 0, 0], 2048, [103]);
  proc(102, [2, 0, 0, 0], 512);
  proc(103, [0, 1, 0, 0], 512);
  proc(999, [500, 500, 0, 0], 99999); // another process on the host
  expect(await sampleTree(root, 100)).toEqual({ cpuTicks: 25, rssKb: 4096, procs: 4 });
  expect(await sampleTree(root, 101)).toEqual({ cpuTicks: 3, rssKb: 2560, procs: 2 });
});

test('reads at most maxPids processes a tick, and a child that is gone reads as null', async () => {
  proc(1, [1, 0, 0, 0], 1, [2, 3, 4, 5]);
  for (const pid of [2, 3, 4, 5]) proc(pid, [1, 0, 0, 0], 1, [pid * 10]);
  expect((await sampleTree(root, 1, 3))?.procs).toBe(3);
  expect(await sampleTree(root, 4242)).toBeNull();
  proc(7, [1, 0, 0, 0], 1, [7, 7]); // a cycle in a corrupt tree still ends
  expect((await sampleTree(root, 7))?.procs).toBe(1);
});

test('the sampler keeps peaks and the host load before and at its peak', async () => {
  proc(50, [100, 50, 0, 0], 10 * 1024, [51]);
  proc(51, [50, 0, 0, 0], 20 * 1024);
  const loads = [0.5, 2.25, 1];
  const sampler = new ProcSampler(50, { procRoot: root, platform: 'linux', load: () => loads.shift() ?? 1, intervalMs: 60_000 });
  // The constructor's own tick is the one sample; stop() awaits it, so no timer wait is needed.
  expect(await sampler.stop()).toEqual({ cpuMs: 2000, peakRssMb: 30, peakProcs: 2, hostLoadBefore: 0.5, hostLoadPeak: 2.25 });
});

test('off Linux, or with no child, every figure is null', async () => {
  expect(await new ProcSampler(50, { procRoot: root, platform: 'darwin' }).stop()).toEqual(NO_METRICS);
  expect(await new ProcSampler(undefined, { procRoot: root, platform: 'linux' }).stop()).toEqual(NO_METRICS);
});

test.skipIf(process.platform !== 'linux')('a real child\'s tree is measured from /proc', async () => {
  // A shell with a child of its own, saying so once both run, and alive until killed.
  const child = spawn('sh', ['-c', 'sleep 30 & echo ready; wait'], { detached: true, stdio: ['ignore', 'pipe', 'ignore'] });
  const exited = once(child, 'exit');
  let metrics;
  try {
    await once(child.stdout, 'data');
    // The constructor's own tick samples the tree, and stop() awaits it.
    metrics = await new ProcSampler(child.pid, { intervalMs: 60_000 }).stop();
  } finally {
    process.kill(-(child.pid as number), 'SIGKILL');
    await exited;
  }
  expect(metrics.peakProcs).toBeGreaterThanOrEqual(2);
  expect(metrics.peakRssMb).toBeGreaterThanOrEqual(0);
  expect(metrics.cpuMs).toBeGreaterThanOrEqual(0);
  expect(metrics.hostLoadBefore).not.toBeNull();
  expect(metrics.hostLoadPeak).toBeGreaterThanOrEqual(metrics.hostLoadBefore ?? 0);
});
