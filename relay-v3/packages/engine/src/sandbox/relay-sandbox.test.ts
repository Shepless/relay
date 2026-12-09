// Real-kernel and build-pipeline tests of the native Landlock helper (native/relay-sandbox.c, M42/01).
// Compiles the helper via scripts/build-sandbox.mjs so tests exercise the exact build flags and artifact.
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { accessSync, constants as fsConstants, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer, type AddressInfo, type Server } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { encodeSandboxConfig, killSandboxed, locateSandbox, probeSandbox, processIdentity, spawnSandboxed, type SandboxConfig } from './relay-sandbox';

const V3_ROOT = join(dirname(fileURLToPath(import.meta.url)), '../../../..');
const BUILD_SANDBOX_SCRIPT = join(V3_ROOT, 'scripts/build-sandbox.mjs');
const BUILD_SCRIPT = join(V3_ROOT, 'scripts/build.mjs');
const DOCKERFILE = join(V3_ROOT, 'deploy/Dockerfile');
const compiler = process.platform === 'linux' ? locateSandbox(['/usr/bin/cc', '/usr/local/bin/cc', '/bin/cc', '/usr/bin/gcc', '/usr/local/bin/gcc', '/bin/gcc']) : null;

type BuildSandboxModule = {
  buildSandbox: (outDir?: string, options?: { platform?: string; compilerDirs?: string[] }) => Promise<string | null>;
};

/** The kernel's Landlock ABI, read with the freshly built helper; 0 when it cannot be had. */
function hostAbi(binary: string | null): number {
  if (!binary) return 0;
  try {
    return Number(/abi=(\d+)/.exec(execFileSync(binary, ['probe'], { encoding: 'utf8' }))?.[1] ?? 0);
  } catch {
    return 0;
  }
}

const root = mkdtempSync(join(tmpdir(), 'relay-sandbox-'));
const buildOut = join(root, 'built');
if (compiler) execFileSync(process.execPath, [BUILD_SANDBOX_SCRIPT, buildOut], { encoding: 'utf8' });
const binary = compiler && existsSync(join(buildOut, 'relay-sandbox')) ? join(buildOut, 'relay-sandbox') : null;
const abi = hostAbi(binary);
const landlock = abi >= 1;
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

function listenLoopback(): Promise<{ server: Server; port: number }> {
  return new Promise((resolve, reject) => {
    const server = createServer((socket) => socket.end());
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address() as AddressInfo;
      resolve({ server, port: addr.port });
    });
  });
}

function closeServer(server: Server): Promise<void> {
  return new Promise((resolve) => server.close(() => resolve()));
}

async function terminateProcess(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const closed = new Promise((r) => child.once('close', r));
  child.kill('SIGKILL');
  await closed;
}

describe('build pipeline (scripts/build-sandbox.mjs, scripts/build.mjs, deploy/Dockerfile)', () => {
  test('build-sandbox.mjs compiles with strict warning and hardening flags including -U_FORTIFY_SOURCE', () => {
    const source = readFileSync(BUILD_SANDBOX_SCRIPT, 'utf8');
    for (const flag of ['-Wall', '-Wextra', '-Werror', '-O2', '-U_FORTIFY_SOURCE', '-D_FORTIFY_SOURCE=2', '-fstack-protector-strong', '-Wl,-z,relro,-z,now']) {
      expect(source).toContain(flag);
    }
  });

  test.skipIf(!binary || !existsSync('/usr/bin/readelf'))('the built helper has full RELRO (GNU_RELRO segment and BIND_NOW)', () => {
    expect(execFileSync('/usr/bin/readelf', ['-lW', helper], { encoding: 'utf8' })).toContain('GNU_RELRO');
    expect(execFileSync('/usr/bin/readelf', ['-dW', helper], { encoding: 'utf8' })).toMatch(/BIND_NOW|FLAGS_1.*NOW/);
  });

  test('buildSandbox(outDir) builds a runnable executable and skips cleanly off Linux or without a compiler', async () => {
    const mod = (await import(pathToFileURL(BUILD_SANDBOX_SCRIPT).href)) as BuildSandboxModule;
    const skippedPlatformDir = join(root, 'skip-platform');
    expect(await mod.buildSandbox(skippedPlatformDir, { platform: 'darwin' })).toBeNull();
    expect(existsSync(join(skippedPlatformDir, 'relay-sandbox'))).toBe(false);

    const emptyCompilerDir = join(root, 'no-cc');
    mkdirSync(emptyCompilerDir, { recursive: true });
    const skippedCompilerDir = join(root, 'skip-compiler');
    expect(await mod.buildSandbox(skippedCompilerDir, { platform: 'linux', compilerDirs: [emptyCompilerDir] })).toBeNull();
    expect(existsSync(join(skippedCompilerDir, 'relay-sandbox'))).toBe(false);

    if (compiler) {
      const apiOut = join(root, 'api-build');
      const built = await mod.buildSandbox(apiOut);
      expect(built).toBe(join(apiOut, 'relay-sandbox'));
      expect(() => accessSync(built!, fsConstants.X_OK)).not.toThrow();
    }
  });

  test('CLI form takes an output directory and produces a runnable helper', () => {
    if (!compiler) return;
    const cliOut = join(root, 'cli-build');
    const stdout = execFileSync(process.execPath, [BUILD_SANDBOX_SCRIPT, cliOut], { encoding: 'utf8' });
    const output = join(cliOut, 'relay-sandbox');
    expect(stdout).toContain(output);
    expect(() => accessSync(output, fsConstants.X_OK)).not.toThrow();
  });

  test('build.mjs wires buildSandbox(DIST) and Dockerfile builds with bookworm gcc and installs mode 0755', () => {
    const buildJs = readFileSync(BUILD_SCRIPT, 'utf8');
    expect(buildJs).toMatch(/import\s*\{\s*buildSandbox\s*\}\s*from\s*['"]\.\/build-sandbox\.mjs['"]/);
    expect(buildJs).toContain('buildSandbox(DIST)');

    const dockerfile = readFileSync(DOCKERFILE, 'utf8');
    expect(dockerfile).toMatch(/^FROM\s+node:22-bookworm\s+AS\s+builder/m);
    expect(dockerfile).toContain('test -x dist/relay-sandbox');
    expect(dockerfile).toMatch(/COPY\s+--from=builder\s+--chmod=0755\s+\/build\/dist\/relay-sandbox\s+\/usr\/local\/bin\/relay-sandbox/);
  });
});

test('the config is the magic line then NUL-delimited key/value pairs, and bad paths or ports are refused', () => {
  expect(encodeSandboxConfig({ readOnly: ['/'], readWrite: ['/w'], tcpConnect: [443] }).toString('utf8'))
    .toBe('relay-sandbox/1\0ro\0/\0rw\0/w\0tcp_restrict\x001\0tcp\x00443\0');
  expect(() => encodeSandboxConfig({ readOnly: ['relative'], readWrite: [] })).toThrow(/absolute/);
  expect(() => encodeSandboxConfig({ readOnly: ['/a\0b'], readWrite: [] })).toThrow(/NUL/);
  expect(() => encodeSandboxConfig({ readOnly: [], readWrite: [], tcpConnect: [70000] })).toThrow(/port/);
});

test('strip_env fails closed (EXIT_SETUP) when strndup cannot copy an LD_* name, never reaching execvp', () => {
  const source = readFileSync(join(V3_ROOT, 'native/relay-sandbox.c'), 'utf8');
  expect(source).toMatch(/char \*name = strndup\(environ\[i\], len\);\s*\n\s*if \(!name\) return fail\("strndup"/);
  expect(source).toContain('if (strip_env() != 0) return EXIT_SETUP;');
});

test('probeSandbox believes enforcement only from a clean exit that printed enforced=1', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'relay-probe-'));
  const fake = (body: string, code: number): string => {
    const file = join(dir, `probe-${code}-${body.length}`);
    writeFileSync(file, `#!/bin/sh\necho '${body}'\nexit ${code}\n`, { mode: 0o755 });
    return file;
  };
  expect(await probeSandbox(fake('abi=4 enforced=1 dumpable=0 no_new_privs=1', 0))).toMatchObject({ abi: 4, enforced: true });
  expect(await probeSandbox(fake('abi=4 enforced=1 dumpable=0 no_new_privs=1', 125))).toMatchObject({ abi: 4, enforced: false });
  expect(await probeSandbox(fake('abi=4 enforced=0', 0))).toMatchObject({ enforced: false });
  expect(await probeSandbox(fake('abi=4', 0))).toMatchObject({ enforced: false });
  await expect(probeSandbox(fake('nothing', 1))).rejects.toThrow();
});

test.skipIf(!binary)('kill refuses pid, pgid, starttime or signal with a leading minus, plus or whitespace', async () => {
  const victim = spawn('sleep', ['30'], { detached: true, stdio: 'ignore' });
  const closed = new Promise((r) => victim.on('close', r));
  try {
    const identity = processIdentity(victim.pid ?? 0);
    expect(identity).not.toBeNull();
    if (!identity) return;
    const pid = String(identity.pid);
    const pgid = String(identity.pgid);
    const starttime = String(identity.starttime);
    const wrapped = (BigInt('18446744073709551616') - BigInt(identity.starttime)).toString();
    const cases: string[][] = [
      ...[` ${starttime}`, `\t${starttime}`, `-${wrapped}`, `+${starttime}`, '-1', ''].map((bad) => ['kill', pid, pgid, bad, '9']),
      ...[` ${pid}`, `\t${pid}`, `+${pid}`, `-${pid}`, ''].map((bad) => ['kill', bad, pgid, starttime, '9']),
      ...[` ${pgid}`, `\t${pgid}`, `+${pgid}`, `-${pgid}`, ''].map((bad) => ['kill', pid, bad, starttime, '9']),
      ...[' 9', '\t9', '+9', '-9', ''].map((bad) => ['kill', pid, pgid, starttime, bad]),
    ];
    for (const args of cases) {
      const run = (): string => execFileSync(helper, args, { stdio: 'pipe', encoding: 'utf8' });
      expect(run, JSON.stringify(args)).toThrow(expect.objectContaining({ status: 2 }));
    }
    expect(victim.exitCode).toBeNull();
    expect(processIdentity(identity.pid)).not.toBeNull();
  } finally {
    victim.kill('SIGKILL');
    await closed;
  }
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

  test('the denylisted tokens and all LD_* env vars are stripped while NODE_OPTIONS and normal vars are kept', async () => {
    const env = {
      ...process.env,
      RELAY_UPDATER_TOKEN: 'u',
      UPDATER_TOKEN: 'u2',
      RELAY_TOOL_TOKEN: 't',
      LD_PRELOAD: '/nope.so',
      LD_LIBRARY_PATH: '/nope',
      LD_AUDIT: '/nope-audit.so',
      LD_DEBUG_OUTPUT: '/tmp/ld-debug',
      LD_PROFILE: 'libc.so.6',
      NODE_OPTIONS: '--max-old-space-size=512',
      KEEP_ME: 'kept',
    };
    const ran = await run(config(), ['sh', '-c', 'env'], env);
    const names = ran.stdout.split('\n').map((line) => line.split('=')[0]);
    for (const name of ['RELAY_UPDATER_TOKEN', 'UPDATER_TOKEN', 'RELAY_TOOL_TOKEN', 'LD_PRELOAD', 'LD_LIBRARY_PATH', 'LD_AUDIT', 'LD_DEBUG_OUTPUT', 'LD_PROFILE']) {
      expect(names).not.toContain(name);
    }
    expect(ran.stdout).toContain('KEEP_ME=kept');
    expect(ran.stdout).toContain('NODE_OPTIONS=--max-old-space-size=512');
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
    await terminateProcess(child);
  });

  test('after exec, kernel resets dumpable on the normal binary, stripped tokens stay absent, and Landlock ptrace scoping blocks reading peer/sibling/parent /proc secrets', async () => {
    const peer = spawn('sleep', ['30'], { env: { ...process.env, PEER_SECRET: 'peer-token' }, stdio: 'ignore' });
    const sibling = spawnSandboxed(helper, config(), ['sleep', '30'], {
      env: { ...process.env, SIBLING_SECRET: 'sibling-token' },
      stdio: 'ignore',
    });
    try {
      // Wait briefly until sibling has exec'd into sleep (so its Landlock domain is active)
      const siblingPid = sibling.pid ?? 0;
      const deadline = Date.now() + 2_000;
      while (Date.now() < deadline) {
        try {
          if (readFileSync(`/proc/${siblingPid}/comm`, 'utf8').trim() === 'sleep') break;
        } catch {
          // retry until exec finishes
        }
        await new Promise((r) => setTimeout(r, 10));
      }
      const probeScript = `const fs = require('fs');
        const check = (path) => {
          try { const fd = fs.openSync(path, 'r'); fs.closeSync(fd); return 'allowed'; }
          catch (e) { return (e.code === 'EACCES' || e.code === 'EPERM') ? 'denied' : e.code; }
        };
        const selfEnv = fs.readFileSync('/proc/self/environ', 'utf8');
        console.log(JSON.stringify({
          selfOwnerMatchesUid: fs.statSync('/proc/self/environ').uid === process.getuid(),
          hasStrippedToken: selfEnv.includes('RELAY_TOOL_TOKEN='),
          peerEnviron: check('/proc/${peer.pid}/environ'),
          peerMem: check('/proc/${peer.pid}/mem'),
          siblingEnviron: check('/proc/${siblingPid}/environ'),
          parentEnviron: check('/proc/${process.pid}/environ'),
        }));`;
      const ran = await run(config(), [process.execPath, '-e', probeScript], { ...process.env, RELAY_TOOL_TOKEN: 'secret-tool-token' });
      expect(ran.code).toBe(0);
      expect(JSON.parse(ran.stdout.trim())).toEqual({
        selfOwnerMatchesUid: true,
        hasStrippedToken: false,
        peerEnviron: 'denied',
        peerMem: 'denied',
        siblingEnviron: 'denied',
        parentEnviron: 'denied',
      });
    } finally {
      await Promise.all([terminateProcess(peer), terminateProcess(sibling)]);
    }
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

  describe.skipIf(abi < 4)('Landlock ABI 4+ TCP port allowlist', () => {
    test('allows connecting only to allowlisted TCP ports, refuses other connects and binds with EACCES, and leaves TCP unrestricted when omitted', async () => {
      const allowedSrv = await listenLoopback();
      const deniedSrv = await listenLoopback();
      try {
        const netScript = `const net = require('net');
          const tryConnect = (port) => new Promise((resolve) => {
            const s = net.connect(port, '127.0.0.1');
            s.once('connect', () => { s.destroy(); resolve('ok'); });
            s.once('error', (e) => resolve(e.code));
          });
          const tryBind = () => new Promise((resolve) => {
            const srv = net.createServer();
            srv.once('listening', () => srv.close(() => resolve('ok')));
            srv.once('error', (e) => resolve(e.code));
            srv.listen(0, '127.0.0.1');
          });
          (async () => {
            console.log(JSON.stringify({
              allowed: await tryConnect(${allowedSrv.port}),
              denied: await tryConnect(${deniedSrv.port}),
              bind: await tryBind(),
            }));
          })();`;
        const restricted = await run({ ...config(), tcpConnect: [allowedSrv.port] }, [process.execPath, '-e', netScript]);
        expect(restricted.code).toBe(0);
        expect(JSON.parse(restricted.stdout.trim())).toEqual({ allowed: 'ok', denied: 'EACCES', bind: 'EACCES' });

        const unrestricted = await run(config(), [process.execPath, '-e', netScript]);
        expect(unrestricted.code).toBe(0);
        expect(JSON.parse(unrestricted.stdout.trim())).toEqual({ allowed: 'ok', denied: 'ok', bind: 'ok' });
      } finally {
        await Promise.all([closeServer(allowedSrv.server), closeServer(deniedSrv.server)]);
      }
    });
  });
});

afterAll(() => rmSync(root, { recursive: true, force: true }));
