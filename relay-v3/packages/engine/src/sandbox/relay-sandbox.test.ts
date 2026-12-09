// Real-kernel tests of the native Landlock helper (native/relay-sandbox.c): each run compiles the source afresh with
// the build's warning flags, then runs the binary. Skipped off Linux, without a C compiler, or without Landlock.
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { encodeSandboxConfig, killSandboxed, locateSandbox, probeSandbox, processIdentity, spawnSandboxed, type SandboxConfig } from './relay-sandbox';

const SOURCE = join(dirname(fileURLToPath(import.meta.url)), '../../../../native/relay-sandbox.c');
const compiler = process.platform === 'linux' ? locateSandbox(['/usr/bin/cc', '/usr/bin/gcc']) : null;

/** The kernel's Landlock ABI, read with a throwaway build of the helper; 0 when it cannot be had. */
function hostAbi(binary: string | null): number {
  if (!binary) return 0;
  try {
    return Number(/abi=(\d+)/.exec(execFileSync(binary, ['probe'], { encoding: 'utf8' }))?.[1] ?? 0);
  } catch {
    return 0;
  }
}

const root = mkdtempSync(join(tmpdir(), 'relay-sandbox-'));
const binary = compiler ? join(root, 'relay-sandbox') : null;
if (compiler && binary) execFileSync(compiler, ['-std=gnu11', '-Wall', '-Wextra', '-Werror', '-O2', '-o', binary, SOURCE]);
const landlock = hostAbi(binary) >= 1;
const helper = binary ?? '';

interface Ran {
  readonly code: number | null;
  readonly stdout: string;
  readonly stderr: string;
}

function collect(child: ChildProcess): Promise<Ran> {
  let stdout = '';
  let stderr = '';
  child.stdout?.on('data', (chunk) => (stdout += chunk));
  child.stderr?.on('data', (chunk) => (stderr += chunk));
  return new Promise((resolve, reject) => {
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, stdout, stderr }));
  });
}

function run(config: SandboxConfig, command: readonly string[], env: NodeJS.ProcessEnv = process.env): Promise<Ran> {
  return collect(spawnSandboxed(helper, config, command, { env }));
}

test('the config is the magic line then NUL-delimited key/value pairs, and bad paths or ports are refused', () => {
  expect(encodeSandboxConfig({ readOnly: ['/'], readWrite: ['/w'], tcpConnect: [443] }).toString('utf8'))
    .toBe('relay-sandbox/1\0ro\0/\0rw\0/w\0tcp_restrict\x001\0tcp\x00443\0');
  expect(() => encodeSandboxConfig({ readOnly: ['relative'], readWrite: [] })).toThrow(/absolute/);
  expect(() => encodeSandboxConfig({ readOnly: ['/a\0b'], readWrite: [] })).toThrow(/NUL/);
  expect(() => encodeSandboxConfig({ readOnly: [], readWrite: [], tcpConnect: [70000] })).toThrow(/port/);
});

test('the helper is looked for at fixed paths only, never on PATH', () => {
  expect(locateSandbox([join(root, 'missing')])).toBeNull();
  if (binary) expect(locateSandbox([join(root, 'missing'), binary])).toBe(binary);
});

describe.skipIf(!landlock)('relay-sandbox on a Landlock kernel', () => {
  const work = join(root, 'work');
  const allowed = join(work, 'allowed');
  const outside = join(work, 'outside');
  const config = (): SandboxConfig => ({ readOnly: ['/'], readWrite: [allowed, '/dev/null'] });

  beforeAll(() => {
    mkdirSync(allowed, { recursive: true });
    mkdirSync(outside, { recursive: true });
    writeFileSync(join(outside, 'existing.txt'), 'original\n');
    const repo = join(outside, 'repo');
    mkdirSync(repo);
    const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd: repo });
    git('init', '-q');
    writeFileSync(join(repo, 'a.txt'), 'a\n');
    git('add', '.');
    git('commit', '-q', '-m', 'first');
  });

  test('probe runs the whole create -> add_rule -> restrict_self chain and the kernel then refuses a write', async () => {
    const probe = await probeSandbox(helper);
    expect(probe.abi).toBeGreaterThanOrEqual(1);
    expect(probe).toMatchObject({ enforced: true, dumpable: 0, noNewPrivs: 1 });
  });

  test('writes outside the RW paths fail with the kernel\'s EACCES; writes inside them succeed', async () => {
    const script = `const fs = require('fs');
      const attempt = (p) => { try { fs.writeFileSync(p, 'x'); return 'ok'; } catch (e) { return e.code; } };
      console.log([attempt(${JSON.stringify(join(outside, 'new.txt'))}), attempt(${JSON.stringify(join(outside, 'existing.txt'))}),
        attempt(${JSON.stringify(join(allowed, 'deep.txt'))})].join(' '));`;
    mkdirSync(join(allowed, 'sub'), { recursive: true });
    const ran = await run(config(), [process.execPath, '-e', script]);
    expect(ran.stdout.trim()).toBe('EACCES EACCES ok');
    expect(readFileSync(join(outside, 'existing.txt'), 'utf8')).toBe('original\n');
    expect(existsSync(join(outside, 'new.txt'))).toBe(false);

    const shell = await run(config(), ['sh', '-c', `echo in > ${join(allowed, 'sub', 'f')} && cat ${join(allowed, 'sub', 'f')}; echo out > ${join(outside, 'g')}`]);
    expect(shell.stdout).toBe('in\n');
    expect(shell.stderr).toMatch(/Permission denied/);
    expect(existsSync(join(outside, 'g'))).toBe(false);
  });

  test('read-only commands still run: sh -c, pipes, test, git and redirects to /dev/null', async () => {
    const repo = join(outside, 'repo');
    const ran = await run(config(), ['sh', '-c', [
      `cat ${join(outside, 'existing.txt')} | tr a-z A-Z`,
      `test -f ${join(outside, 'existing.txt')} && echo exists`,
      `git -C ${repo} log --format=%s | head -1`,
      `git -C ${repo} cat-file -p HEAD:a.txt`,
      'echo hidden > /dev/null && echo devnull-ok',
    ].join('; ')]);
    expect(ran.stdout).toBe('ORIGINAL\nexists\nfirst\na\ndevnull-ok\n');
    expect(ran.code).toBe(0);
  });

  test('a file rule grants that file only: write and truncate it, but no sibling may be created', async () => {
    const file = join(outside, 'one.txt');
    writeFileSync(file, 'long contents\n');
    const ran = await run({ readOnly: ['/'], readWrite: [file] }, ['sh', '-c', `printf short > ${file}; echo sib > ${join(outside, 'sibling')}; cat ${file}`]);
    expect(ran.stdout).toBe('short');
    expect(existsSync(join(outside, 'sibling'))).toBe(false);
  });

  test('a symlinked path is opened O_NOFOLLOW and refused, not followed to its target', async () => {
    const link = join(work, 'link-to-outside');
    symlinkSync(outside, link);
    const ran = await run({ readOnly: ['/'], readWrite: [link] }, ['sh', '-c', `echo x > ${join(outside, 'via-link')}`]);
    expect(ran.code).toBe(125);
    expect(ran.stderr).toMatch(/symlink, refused/);
    expect(existsSync(join(outside, 'via-link'))).toBe(false);
  });

  test('the denylisted env vars are stripped and the rest kept', async () => {
    const env = { ...process.env, RELAY_UPDATER_TOKEN: 'u', UPDATER_TOKEN: 'u2', RELAY_TOOL_TOKEN: 't', LD_PRELOAD: '/nope.so', LD_LIBRARY_PATH: '/nope', KEEP_ME: 'kept' };
    const ran = await run(config(), ['sh', '-c', 'env'], env);
    const names = ran.stdout.split('\n').map((line) => line.split('=')[0]);
    for (const name of ['RELAY_UPDATER_TOKEN', 'UPDATER_TOKEN', 'RELAY_TOOL_TOKEN', 'LD_PRELOAD', 'LD_LIBRARY_PATH']) expect(names).not.toContain(name);
    expect(ran.stdout).toContain('KEEP_ME=kept');
  });

  test('the helper is non-dumpable from its first instruction: its /proc files are not ours to read while it holds the config', async () => {
    // fd 3 is left open with nothing written, so the helper sits in read() on it
    const child = spawn(helper, ['exec', '--', 'true'], { stdio: ['ignore', 'ignore', 'ignore', 'pipe'] });
    const pid = child.pid ?? 0;
    const owner = () => statSync(`/proc/${pid}/environ`).uid;
    const deadline = Date.now() + 2_000;
    while (owner() === process.getuid?.() && Date.now() < deadline) await new Promise((r) => setTimeout(r, 10));
    expect(owner()).not.toBe(process.getuid?.());
    expect(() => readFileSync(`/proc/${pid}/environ`)).toThrow(/EACCES|EPERM/);
    child.kill('SIGKILL');
    await new Promise((r) => child.on('close', r));
  });

  test('kill refuses a mismatched starttime or pgid and signals the group only when both match', async () => {
    const victim = spawn('sleep', ['30'], { detached: true, stdio: 'ignore' });
    const closed = new Promise((r) => victim.on('close', r));
    const identity = processIdentity(victim.pid ?? 0);
    expect(identity).not.toBeNull();
    if (!identity) return;
    expect(identity.pgid).toBe(identity.pid);
    expect(await killSandboxed(helper, { ...identity, starttime: String(Number(identity.starttime) + 1) })).toBe('mismatch');
    expect(await killSandboxed(helper, { ...identity, pgid: process.pid })).toBe('mismatch');
    expect(processIdentity(identity.pid)).not.toBeNull();
    expect(await killSandboxed(helper, identity, 'SIGKILL')).toBe('signalled');
    await closed;
    expect(victim.signalCode).toBe('SIGKILL');
    expect(await killSandboxed(helper, identity)).toBe('gone');
  });
});

afterAll(() => rmSync(root, { recursive: true, force: true }));
