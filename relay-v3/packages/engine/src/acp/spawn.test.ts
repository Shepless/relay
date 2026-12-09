// `spawnRunner` composing `relay-sandbox exec` under M43 containment, recording `(pgid, starttime)` at fork, and tearing
// the group down safely. The real-kernel cases build the helper (scripts/build-sandbox.mjs) and need Landlock ABI 4+.
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test, vi } from 'vitest';
import { readOnlyConfig, type SandboxPlan } from '../sandbox/launch';
import { locateSandbox, processIdentity, type ProcessIdentity } from '../sandbox/relay-sandbox';
import { signalRunnerGroup, spawnRunner } from './spawn';

const V3_ROOT = join(dirname(fileURLToPath(import.meta.url)), '../../../..');
const LINUX = process.platform === 'linux';
const compiler = LINUX ? locateSandbox(['/usr/bin/cc', '/usr/local/bin/cc', '/bin/cc', '/usr/bin/gcc', '/usr/local/bin/gcc', '/bin/gcc']) : null;
const built = mkdtempSync(join(tmpdir(), 'relay-spawn-sandbox-'));
if (compiler) execFileSync(process.execPath, [join(V3_ROOT, 'scripts/build-sandbox.mjs'), built], { encoding: 'utf8' });
const helper = compiler && existsSync(join(built, 'relay-sandbox')) ? join(built, 'relay-sandbox') : null;
const abi = (() => {
  try {
    return helper ? Number(/abi=(\d+)/.exec(execFileSync(helper, ['probe'], { encoding: 'utf8' }))?.[1] ?? 0) : 0;
  } catch {
    return 0;
  }
})();

/** Everything the runner printed and its exit code. */
function finished(child: ReturnType<typeof spawnRunner>): Promise<{ out: string; code: number | null }> {
  let out = '';
  child.stdout.on('data', (chunk: Buffer) => (out += chunk.toString()));
  return new Promise((resolve) => child.once('exit', ((code: number | null) => resolve({ out, code })) as () => void));
}

const WRITE_SCRIPT = `
const fs = require('node:fs');
const tryWrite = (path) => { try { fs.writeFileSync(path, 'x'); return 'ok'; } catch (e) { return e.code; } };
process.stdout.write(JSON.stringify({ project: tryWrite(process.argv[1]), runtime: tryWrite(process.argv[2]) }));
`;

test.runIf(abi >= 4)('a look-only runner under relay-sandbox may write only its runtime folder; it is marked sandboxed and its group identity recorded', async () => {
  const project = mkdtempSync(join(tmpdir(), 'relay-project-'));
  const runtime = mkdtempSync(join(tmpdir(), 'relay-runtime-'));
  const plan: SandboxPlan = {
    helper: helper!, optionB: false,
    config: readOnlyConfig({ looksOnly: true, cwd: project, runtime: { readOnly: [], readWrite: [runtime] }, env: {}, toolUrl: 'http://127.0.0.1:1' }),
  };
  const child = spawnRunner(process.execPath, ['-e', WRITE_SCRIPT, join(project, 'f'), join(runtime, 'f')], project, {}, undefined, plan);
  expect(child.sandboxed).toBe(true);
  expect(child.identity).toMatchObject({ pid: child.pid, pgid: child.pid });
  expect(child.identity?.starttime).toMatch(/^\d+$/);
  const { out, code } = await finished(child);
  expect(code).toBe(0);
  expect(JSON.parse(out)).toEqual({ project: 'EACCES', runtime: 'ok' });
  expect(existsSync(join(project, 'f'))).toBe(false);
});

test.runIf(abi >= 4)('relay-sandbox exec composes under M43 containment: the wrappers outermost, the config still reaching the helper on fd 3', async () => {
  const project = mkdtempSync(join(tmpdir(), 'relay-project-'));
  const runtime = mkdtempSync(join(tmpdir(), 'relay-runtime-'));
  const fake = mkdtempSync(join(tmpdir(), 'relay-wrap-'));
  // a `nice` stand-in that records its argv, then runs what it wraps (as `nice -n N -- cmd` would)
  const nice = join(fake, 'nice');
  writeFileSync(nice, `#!/bin/sh\nprintf '%s ' "$@" > ${join(fake, 'argv')}\nshift 3\nexec "$@"\n`, { mode: 0o755 });
  const plan: SandboxPlan = { helper: helper!, optionB: false, config: readOnlyConfig({ looksOnly: true, cwd: project, runtime: { readOnly: [], readWrite: [runtime] }, env: {}, toolUrl: '' }) };
  const child = spawnRunner(process.execPath, ['-e', WRITE_SCRIPT, join(project, 'f'), join(runtime, 'f')], project, {}, { cpuCores: 1, nice: 5, hostLoad1m: 0, hostCpuPercent: 0, pressure: 'normal' }, plan, {
    platform: 'linux', env: {}, resolve: (name) => (name === 'nice' ? nice : null),
  });
  const { out, code } = await finished(child);
  expect(code).toBe(0);
  expect(JSON.parse(out)).toEqual({ project: 'EACCES', runtime: 'ok' });
  expect(readFileSync(join(fake, 'argv'), 'utf8').startsWith(`-n 5 -- ${helper} exec --config-fd 3 -- ${process.execPath} -e`)).toBe(true);
});

test('an unsafe launch is refused before any wrap', () => {
  const plan: SandboxPlan = { helper: '/nonexistent/relay-sandbox', optionB: false, config: { readOnly: ['/'], readWrite: [] } };
  expect(() => spawnRunner(process.execPath, [], tmpdir(), { LD_PRELOAD: '/x.so' }, undefined, plan)).toThrow(/cannot be started safely/);
});

test('a runner started without a plan is never marked sandboxed', async () => {
  const child = spawnRunner(process.execPath, ['-e', ''], tmpdir());
  expect(child.sandboxed).toBe(false);
  await finished(child);
});

test.runIf(LINUX)('a group whose leader\'s pid was reused (another start time) is never signalled', async () => {
  const sleeper = spawn('sleep', ['30'], { detached: true, stdio: 'ignore' });
  try {
    const live = processIdentity(sleeper.pid!)!;
    const kill = vi.fn(async () => 'signalled' as const);
    const stale: ProcessIdentity = { ...live, starttime: String(Number(live.starttime) - 1) };
    expect(signalRunnerGroup(stale, 'SIGTERM', '/helper', kill)).toBe(false);
    expect(signalRunnerGroup({ ...live, pgid: live.pgid + 1 }, 'SIGTERM', '/helper', kill)).toBe(false);
    expect(kill).not.toHaveBeenCalled();
    expect(processIdentity(sleeper.pid!)).not.toBeNull();
    // the live leader with its own start time goes through `relay-sandbox kill`
    expect(signalRunnerGroup(live, 'SIGTERM', '/helper', kill)).toBe(true);
    expect(kill).toHaveBeenCalledWith('/helper', live, 'SIGTERM');
  } finally {
    sleeper.kill('SIGKILL');
  }
});

test.runIf(LINUX)('once the leader has gone, only its group is signalled: a stray member still dies, nothing else is hit', async () => {
  const marker = mkdtempSync(join(tmpdir(), 'relay-group-'));
  // the leader starts a stray in its own group and exits at once
  const leader = spawn('sh', ['-c', `sleep 30 & echo $! > ${join(marker, 'stray')}`], { detached: true, stdio: 'ignore' });
  const identity = processIdentity(leader.pid!)!;
  await new Promise((resolve) => leader.once('exit', resolve));
  const stray = Number(readFileSync(join(marker, 'stray'), 'utf8'));
  expect(processIdentity(stray)?.pgid).toBe(identity.pgid);
  const kill = vi.fn(async () => 'signalled' as const);
  expect(signalRunnerGroup(identity, 'SIGKILL', '/helper', kill)).toBe(true);
  expect(kill).not.toHaveBeenCalled();
  await vi.waitFor(() => expect(goneOrZombie(stray)).toBe(true));
});

/** Whether `pid` has gone, or is only a zombie left for its new parent to reap. */
function goneOrZombie(pid: number): boolean {
  try {
    const text = readFileSync(`/proc/${pid}/stat`, 'utf8');
    return text.slice(text.lastIndexOf(')') + 2).startsWith('Z');
  } catch {
    return true;
  }
}

test.runIf(abi >= 4)('kill() tears a sandboxed runner\'s whole group down through relay-sandbox kill', async () => {
  const runtime = mkdtempSync(join(tmpdir(), 'relay-runtime-'));
  mkdirSync(join(runtime, 'x'));
  const plan: SandboxPlan = { helper: helper!, optionB: false, config: readOnlyConfig({ looksOnly: true, cwd: runtime, runtime: { readOnly: [], readWrite: [runtime] }, env: {}, toolUrl: '' }) };
  const child = spawnRunner('sh', ['-c', `sleep 30 & echo $! > ${join(runtime, 'x', 'stray')}; wait`], runtime, {}, undefined, plan);
  await vi.waitFor(() => expect(existsSync(join(runtime, 'x', 'stray'))).toBe(true));
  const stray = Number(readFileSync(join(runtime, 'x', 'stray'), 'utf8'));
  const exit = finished(child);
  expect(child.kill('SIGTERM')).toBe(true);
  await exit;
  await vi.waitFor(() => expect(goneOrZombie(stray)).toBe(true));
});
