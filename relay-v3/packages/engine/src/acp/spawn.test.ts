// `spawnRunner` composing M43 containment (`nice`/`taskset`) and tearing the detached runner process group down cleanly.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, test, vi } from 'vitest';
import { spawnRunner } from './spawn';

const LINUX = process.platform === 'linux';
const dirs: string[] = [];
afterEach(() => dirs.splice(0).forEach((d) => rmSync(d, { recursive: true, force: true })));

/** Everything the runner printed and its exit code. */
function finished(child: ReturnType<typeof spawnRunner>): Promise<{ out: string; code: number | null }> {
  let out = '';
  child.stdout.on('data', (chunk: Buffer) => (out += chunk.toString()));
  return new Promise((resolve) => child.once('exit', ((code: number | null) => resolve({ out, code })) as () => void));
}

/** Whether `pid` has gone, or is only a zombie left for its new parent to reap. */
function goneOrZombie(pid: number): boolean {
  try {
    const text = readFileSync(`/proc/${pid}/stat`, 'utf8');
    return text.slice(text.lastIndexOf(')') + 2).startsWith('Z');
  } catch {
    return true;
  }
}

test('an unsafe launch is refused before spawn', () => {
  expect(() => spawnRunner(process.execPath, [], tmpdir(), { LD_PRELOAD: '/x.so' })).toThrow(/cannot be started safely/);
});

test('spawnRunner composes under M43 containment: wrappers outermost, concurrency hints set', async () => {
  const fake = mkdtempSync(join(tmpdir(), 'relay-wrap-'));
  dirs.push(fake);
  const nice = join(fake, 'nice');
  writeFileSync(nice, `#!/bin/sh\nprintf '%s ' "$@" > '${join(fake, 'argv')}'\nshift 3\nexec "$@"\n`, { mode: 0o755 });
  const child = spawnRunner(process.execPath, ['-e', 'process.stdout.write(process.env.CARGO_BUILD_JOBS ?? "")'], fake, {}, {
    cpuCores: 2, nice: 5, hostLoad1m: 0, hostCpuPercent: 0, pressure: 'normal',
  }, {
    platform: 'linux', env: {}, resolve: (name) => (name === 'nice' ? nice : null),
  });
  const { out, code } = await finished(child);
  expect(code).toBe(0);
  expect(out).toBe('2');
  expect(readFileSync(join(fake, 'argv'), 'utf8').startsWith(`-n 5 -- ${process.execPath} -e`)).toBe(true);
});

test.runIf(LINUX)('kill() tears a detached runner\'s whole process group down via signalProcessGroup', async () => {
  const work = mkdtempSync(join(tmpdir(), 'relay-spawn-group-'));
  dirs.push(work);
  mkdirSync(join(work, 'x'));
  const child = spawnRunner('sh', ['-c', `sleep 30 & echo $! > '${join(work, 'x', 'stray')}'; wait`], work);
  await vi.waitFor(() => expect(existsSync(join(work, 'x', 'stray'))).toBe(true));
  const stray = Number(readFileSync(join(work, 'x', 'stray'), 'utf8'));
  const exit = finished(child);
  expect(child.kill('SIGTERM')).toBe(true);
  await exit;
  await vi.waitFor(() => expect(goneOrZombie(stray)).toBe(true));
});
