// `spawnRunner` composing M43 containment (`nice`/`taskset`) and tearing the detached runner process group down cleanly.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, test, vi } from 'vitest';
import { processState } from '../pipeline/process-state.fixture';
import { spawnRunner } from './spawn';

const dirs: string[] = [];
afterEach(() => dirs.splice(0).forEach((d) => rmSync(d, { recursive: true, force: true })));

/** Everything the runner printed and its exit code. */
function finished(child: ReturnType<typeof spawnRunner>): Promise<{ out: string; code: number | null }> {
  let out = '';
  child.stdout.on('data', (chunk: Buffer) => (out += chunk.toString()));
  return new Promise((resolve) => child.once('exit', ((code: number | null) => resolve({ out, code })) as () => void));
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

test.skipIf(process.platform === 'win32')('kill() tears a detached runner\'s whole process group down via signalProcessGroup', async () => {
  const work = mkdtempSync(join(tmpdir(), 'relay-spawn-group-'));
  dirs.push(work);
  mkdirSync(join(work, 'x'));
  const child = spawnRunner('sh', ['-c', `sleep 30 & echo $! > '${join(work, 'x', 'stray')}'; wait`], work);
  await vi.waitFor(() => expect(existsSync(join(work, 'x', 'stray'))).toBe(true));
  // the file exists before the shell has written the id into it
  await vi.waitFor(() => expect(readFileSync(join(work, 'x', 'stray'), 'utf8')).toMatch(/^\d+\n/));
  const stray = Number(readFileSync(join(work, 'x', 'stray'), 'utf8'));
  expect(processState(stray)).toBe('live');
  const exit = finished(child);
  expect(child.kill('SIGTERM')).toBe(true);
  await exit;
  await vi.waitFor(() => expect(processState(stray)).not.toBe('live'));
});

test('isolated launches keep only authentication and private paths and discard binary stderr by byte count', async () => {
  const root = mkdtempSync(join(tmpdir(), 'relay-private-'));
  dirs.push(root);
  let stderr = 0;
  const child = spawnRunner(process.execPath, ['-e', `
    process.stderr.write(Buffer.from([0xff, 0, 13, 10]));
    process.stdout.write(JSON.stringify(process.env));
  `], root, { ANTHROPIC_API_KEY: 'test', RELAY_TOOL_TOKEN: 'secret', NODE_OPTIONS: '--bad', HOME: '/original' },
  undefined, undefined, { authKeys: ['ANTHROPIC_API_KEY'], stderrBytes: (size) => { stderr += size; }, stderrError: () => { throw new Error('stderr failed'); } });
  const { out, code } = await finished(child);
  expect(code).toBe(0);
  expect(JSON.parse(out)).toMatchObject({ ANTHROPIC_API_KEY: 'test', HOME: root, TMPDIR: root });
  expect(out).not.toMatch(/RELAY_TOOL_TOKEN|NODE_OPTIONS|npm_config|VITEST|\/original/);
  expect(stderr).toBe(4);
});
