// `spawnRunner` composing M43 containment (`nice`/`taskset`) and tearing the detached runner process group down cleanly.
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, test, vi } from 'vitest';
import { processState } from '../pipeline/process-state.fixture';
import { canEnforce, testBox } from '../sandbox/box.fixture';
import { spawnRunner } from './spawn';

const dirs: string[] = [];
afterEach(() => {
  vi.unstubAllEnvs();
  dirs.splice(0).forEach((d) => rmSync(d, { recursive: true, force: true }));
});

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

test('a boxed runner is wrapped only where the OS can enforce it, and its temp folder goes when it ends, fails to start or is refused', async () => {
  const base = mkdtempSync(join(tmpdir(), 'relay-spawn-box-'));
  dirs.push(base);
  const enforced = canEnforce();
  const box = testBox(base);
  dirs.push(box.siteDir);
  // an outer box (Relay checking itself) sets this too: cleared, an unboxed child proves the inner box did not set it
  vi.stubEnv('RELAY_SANDBOX', undefined);
  const child = spawnRunner(process.execPath, ['-e', 'process.stdout.write(process.env.RELAY_SANDBOX ?? "unboxed")'], base, {}, undefined, undefined, box);
  expect(existsSync(box.env.TMPDIR!)).toBe(true);
  const { out, code } = await finished(child);
  expect([out, code]).toEqual([enforced ? '1' : 'unboxed', 0]);
  expect(existsSync(box.env.TMPDIR!)).toBe(false);

  const missing = testBox(base);
  dirs.push(missing.siteDir);
  const failed = spawnRunner(join(base, 'no-such-program'), [], base, {}, undefined, undefined, missing);
  await new Promise<void>((done) => { failed.once('exit', () => done()); failed.once('error', () => done()); });
  expect(existsSync(missing.env.TMPDIR!)).toBe(false);

  const refused = testBox(base);
  dirs.push(refused.siteDir);
  expect(() => spawnRunner(process.execPath, [], base, { LD_PRELOAD: '/x.so' }, undefined, undefined, refused)).toThrow(/cannot be started safely/);
  expect(existsSync(refused.env.TMPDIR!)).toBe(false);
});

test('an `env -S` script on a project PATH runs natively, quoting and comments included, boxed or not', async () => {
  const base = mkdtempSync(join(tmpdir(), 'relay-spawn-shebang-'));
  dirs.push(base);
  const quoted = join(base, 'tool');
  writeFileSync(quoted, '#!/usr/bin/env -S sh -c \'printf "%s|" "$@"\' tool\n', { mode: 0o755 });
  // nothing for a whitespace split to trip on, but `env` drops the trailing comment
  const commented = join(base, 'commented');
  writeFileSync(commented, '#!/usr/bin/env -S printf %s| # a note\n', { mode: 0o755 });
  const box = testBox(base);
  dirs.push(box.siteDir);
  for (const sandbox of [undefined, box]) {
    for (const script of [quoted, commented]) {
      const { out, code } = await finished(spawnRunner(script, ['a b'], base, { PATH: `${base}:${process.env.PATH ?? ''}` }, undefined, undefined, sandbox));
      expect([out, code], script).toEqual([`${script}|a b|`, 0]);
    }
  }
  const fallback = testBox(base);
  dirs.push(fallback.siteDir);
  const unsupported = { ...fallback, host: { ...fallback.host, platform: 'win32' as const } };
  const relative = spawnRunner('./tool', ['a b'], base, { PATH: `${base}:${process.env.PATH ?? ''}` }, undefined, undefined, unsupported);
  expect(await finished(relative)).toEqual({ out: './tool|a b|', code: 0 });
  // a FIFO named on a project PATH is never opened to read its `#!` line: the spawn fails instead of hanging
  spawnSync('mkfifo', [join(base, 'pipe')]);
  const failed = spawnRunner(join(base, 'pipe'), [], base, { PATH: `${base}:${process.env.PATH ?? ''}` });
  await new Promise<void>((done) => { failed.once('exit', () => done()); failed.once('error', () => done()); });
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
