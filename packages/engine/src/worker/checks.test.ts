import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, expect, test } from 'vitest';
import { runWorkerChecks } from './checks';

const root = mkdtempSync(join(tmpdir(), 'relay-worker-checks-'));
afterAll(() => rmSync(root, { recursive: true, force: true }));

test('runs each folder on a share of this machine and answers ordered, capped, counted results', async () => {
  const dir = join(root, 'tree');
  for (const folder of ['a', 'b']) mkdirSync(join(dir, folder), { recursive: true });
  const open = new Set<string>();
  let launched = 0;
  const { ran, collided } = await runWorkerChecks({
    supervise: (pid, at) => {
      const group = `${pid} ${at}`;
      open.add(group);
      launched += 1;
      expect(at).toBe(dir);
      return () => void open.delete(group);
    },
    dir, logDir: join(root, 'logs'), timeoutMs: 30_000, signal: new AbortController().signal, parallel: true, cpuCores: 2,
    checks: [
      { cwd: 'a', command: 'echo "cores=$RELAY_CPU_BUDGET"' },
      { cwd: '.', command: 'true' },
      { cwd: 'b', command: 'echo "cores=$RELAY_CPU_BUDGET"; yes filler | head -n 20000; echo "# pass 2"; echo "# fail 1"; exit 1' },
    ],
  });
  expect(ran.map(({ check, result }) => [check.cwd, result.classification])).toEqual([['a', 'passed'], ['.', 'passed'], ['b', 'tests_failed']]);
  expect([ran[0]!.result.output, ran[2]!.result.output].every((output) => output.includes('cores=1'))).toBe(true);
  expect(ran[2]!.result.output.length).toBeLessThan(13_000);
  expect(ran[2]!.result.durationMs).toBeGreaterThanOrEqual(0);
  expect(ran[2]!.result.counts).toMatchObject({ passed: 2, failed: 1 });
  expect(collided).toBe(false);
  expect(launched).toBeGreaterThanOrEqual(3); // a failed folder may be tried again alone
  expect(open.size).toBe(0);
});

test('a job with a command box runs every check through it, in its own checkout, and one without runs them as before', async () => {
  const dir = join(root, 'boxed');
  mkdirSync(join(dir, 'a'), { recursive: true });
  const places: unknown[] = [];
  const run = (boxes?: Parameters<typeof runWorkerChecks>[0]['boxes']) => runWorkerChecks({
    dir, logDir: join(root, 'boxed-logs'), timeoutMs: 30_000, signal: new AbortController().signal, parallel: false,
    checks: [{ cwd: 'a', command: 'true' }], boxes,
  });
  const boxed = await run({ command: (place) => (places.push(place), undefined) });
  expect(boxed.ran.map(({ result }) => result.classification)).toEqual(['passed']);
  expect(places).toEqual([{ workDir: join(dir, 'a'), root: dir }]);
  places.length = 0;
  await run({ skipped: 'The safety box is off for this job: test' });
  await run();
  expect(places).toEqual([]);
});
