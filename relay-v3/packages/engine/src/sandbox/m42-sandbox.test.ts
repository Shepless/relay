// M42/06: the end-to-end kernel security gate. Every M42 Decision #1 and #2 invariant is proved here against the real
// compiled `relay-sandbox` (built with scripts/build-sandbox.mjs, the exact flags the image uses) and the real engine
// code paths that apply it: `launch.ts` plans the wrap, `acp/spawn.ts` spawns it, `permissions.ts` lifts bash only under
// it, `runner-env.ts` decides what a runner's `/proc/<pid>/environ` holds, `detect.ts` fails closed, and `git.ts`
// ignores a worktree's planted programs. The kernel cases need Linux with Landlock ABI 4+ and a C compiler.
import { BlobStore } from '@relay-v3/storage';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { access, constants as fsConstants } from 'node:fs/promises';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:net';
import { homedir, constants as osConstants, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { dialectFor } from '../dialects/registry';
import { AcpSession, serveLoopback, ToolServer } from '../index';
import { dispatchProject } from '../acp/fixture';
import { refusalOf, type AskedTool } from '../acp/permissions';
import { spawnRunner } from '../acp/spawn';
import { sh, tempRepo } from '../git/fixture';
import { readOnlyGitEnv, runGit } from '../git/git';
import { decideSandbox, detectSandbox, type SandboxHost, type SandboxStatus } from './detect';
import { commandSandbox, killCommand, osReadOnlyFor, planLaunch, sandboxHostState, type SandboxHostState } from './launch';
import { runCommand } from '../pipeline/run-command';
import { killSandboxed, locateSandbox, probeSandbox, processIdentity } from './relay-sandbox';
import { runnerEnv } from './runner-env';

const V3_ROOT = join(dirname(fileURLToPath(import.meta.url)), '../../../..');
const LINUX = process.platform === 'linux';
const compiler = LINUX ? locateSandbox(['/usr/bin/cc', '/usr/local/bin/cc', '/bin/cc', '/usr/bin/gcc', '/usr/local/bin/gcc', '/bin/gcc']) : null;
const root = mkdtempSync(join(tmpdir(), 'relay-m42-gate-'));
if (compiler) execFileSync(process.execPath, [join(V3_ROOT, 'scripts/build-sandbox.mjs'), join(root, 'bin')], { encoding: 'utf8' });
const helper = compiler && existsSync(join(root, 'bin', 'relay-sandbox')) ? join(root, 'bin', 'relay-sandbox') : null;
const abi = (() => {
  try {
    return helper ? Number(/abi=(\d+)/.exec(execFileSync(helper, ['probe'], { encoding: 'utf8' }))?.[1] ?? 0) : 0;
  } catch {
    return 0;
  }
})();
/** Landlock may hold look-only runners with bash lifted only from ABI 4 (`detect.ts` `EXECUTE_ABI`). */
const KERNEL = helper !== null && abi >= 4;

const LANDLOCK_STATUS: SandboxStatus = { mode: 'os-landlock', landlockAbi: abi, unrestrictedExecute: true, reasons: [] };
const FALLBACK_STATUS: SandboxStatus = { mode: 'fallback', landlockAbi: abi, unrestrictedExecute: false, reasons: ['Docker socket reachable'] };
/** The engine's view of a Landlock-ready host with the freshly built helper (no Option B: one UID). */
const readyHost = (): SandboxHostState => sandboxHostState(LANDLOCK_STATUS, {}, helper, null);

const SECRETS = { RELAY_TOOL_TOKEN: 'm42-tool-secret', RELAY_UPDATER_TOKEN: 'm42-updater-secret', UPDATER_TOKEN: 'm42-updater-secret-2' };
const saved = { ...process.env };
const restoreSecrets = (): void => {
  for (const name of Object.keys(SECRETS)) {
    if (saved[name] === undefined) delete process.env[name];
    else process.env[name] = saved[name];
  }
};

interface Ran {
  readonly code: number | null;
  readonly out: string;
  readonly err: string;
}

/**
 * Runs `command` the way the engine runs a look-only runner: `planLaunch` on a Landlock-ready host, then `spawnRunner`
 * (allowlisted env, `relay-sandbox exec`, config on fd 3). Resolves with its output once it exits.
 */
function runLookOnly(cwd: string, runtime: string, command: readonly string[], env: Record<string, string> = {}): Promise<Ran & { sandboxed: boolean }> {
  const host = readyHost();
  const plan = planLaunch(host, { looksOnly: true, cwd, runtime: { readOnly: [], readWrite: [runtime] }, env, toolUrl: 'http://127.0.0.1:1' });
  expect(plan?.config).not.toBeNull();
  const [file = '', ...args] = command;
  const child = spawnRunner(file, args, cwd, env, undefined, plan);
  child.stdin.end();
  let out = '';
  child.stdout.on('data', (chunk: Buffer) => (out += chunk.toString()));
  return new Promise((resolve) => child.once('exit', ((code: number | null) => resolve({ code, out, err: '', sandboxed: child.sandboxed === true })) as () => void));
}

const shellCall = (command: string): AskedTool => ({ toolCallId: 't', kind: 'execute', title: command, rawInput: { command } });

afterAll(() => {
  restoreSecrets();
  execFileSync('chmod', ['-R', 'u+w', root]);
  rmSync(root, { recursive: true, force: true });
});

describe.runIf(KERNEL)('(1) read-only look sessions: the kernel refuses writes, any diagnostic command still runs', () => {
  const project = join(root, 'project');
  const runtime = join(root, 'runtime');
  const relayHome = join(root, 'home', '.relay-v3');
  const providerRoot = join(root, 'home', '.claude');
  /** The real ~/.relay-v3 when this host has one: the engine's own state must be out of a look runner's reach too. */
  const realRelayHome = join(homedir(), '.relay-v3');
  const realProbe = join(realRelayHome, `.m42-gate-${process.pid}`);

  beforeAll(() => {
    for (const dir of [project, runtime, relayHome, providerRoot]) mkdirSync(dir, { recursive: true });
    const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t.invalid', '-c', 'commit.gpgsign=false', ...args], { cwd: project });
    git('init', '-q', '-b', 'main');
    writeFileSync(join(project, 'a.txt'), 'original\n');
    git('add', '.');
    git('commit', '-q', '-m', 'first');
    git('tag', 'v1');
    writeFileSync(join(relayHome, 'global.db'), 'db');
    writeFileSync(join(providerRoot, 'settings.json'), '{}');
  });
  afterAll(() => rmSync(realProbe, { force: true }));

  test('writes to repo files, ~/.relay-v3 and a provider root get the kernel\'s EACCES; the session folder stays writable', async () => {
    const targets = [join(project, 'a.txt'), join(project, 'new.txt'), join(project, '.git', 'HEAD'), join(relayHome, 'global.db'),
      join(relayHome, 'planted'), join(providerRoot, 'settings.json'), join(providerRoot, 'planted'), join(runtime, 'ok.txt')];
    // The real ~/.relay-v3 is probed only where it exists (a dev or production host). On a fresh CI runner it does not,
    // so there this case proves the rule against the temp `relayHome` stand-in, not against the real state directory.
    if (existsSync(realRelayHome)) targets.push(realProbe);
    const script = `const fs = require('fs');
      const attempt = (p) => { try { fs.writeFileSync(p, 'x'); return 'ok'; } catch (e) { return e.code; } };
      const trunc = (p) => { try { fs.truncateSync(p, 0); return 'ok'; } catch (e) { return e.code; } };
      console.log(JSON.stringify({ writes: JSON.parse(process.argv[1]).map(attempt), truncate: trunc(process.argv[2]) }));`;
    const ran = await runLookOnly(project, runtime, [process.execPath, '-e', script, JSON.stringify(targets), join(project, 'a.txt')]);
    expect(ran.sandboxed).toBe(true);
    expect(ran.code).toBe(0);
    const result = JSON.parse(ran.out) as { writes: string[]; truncate: string };
    expect(result.writes.at(7)).toBe('ok');
    expect(result.writes.filter((_, index) => index !== 7)).toEqual(Array(targets.length - 1).fill('EACCES'));
    expect(result.truncate).toBe('EACCES');
    expect(readFileSync(join(project, 'a.txt'), 'utf8')).toBe('original\n');
    expect(readFileSync(join(relayHome, 'global.db'), 'utf8')).toBe('db');
    expect(readFileSync(join(providerRoot, 'settings.json'), 'utf8')).toBe('{}');
    for (const planted of [join(project, 'new.txt'), join(relayHome, 'planted'), join(providerRoot, 'planted'), realProbe]) expect(existsSync(planted)).toBe(false);
  });

  test('arbitrary diagnostic commands run: sh -c, test, pipes, git tag, node -e; a mutating git tag is refused by the kernel', async () => {
    const script = [
      `test -f ${join(project, 'a.txt')} && echo test-ok`,
      `cat ${join(project, 'a.txt')} | tr a-z A-Z | head -1`,
      'git tag --list',
      'git log --format=%s | head -1',
      `node -e 'console.log("node-" + (1 + 1))'`,
      'echo quiet > /dev/null && echo devnull-ok',
      'git tag planted 2>/dev/null || echo tag-refused',
      '{ echo x > a.txt; } 2>/dev/null || echo write-refused',
    ].join('; ');
    const ran = await runLookOnly(project, runtime, ['sh', '-c', script], { PATH: `${dirname(process.execPath)}:${process.env['PATH'] ?? ''}` });
    expect(ran.out).toBe('test-ok\nORIGINAL\nv1\nfirst\nnode-2\ndevnull-ok\ntag-refused\nwrite-refused\n');
    expect(sh(project, 'tag', '--list')).toBe('v1');
  });

  test('permissions.ts lifts bash only for a runner really under relay-sandbox on a host still unrestricted', async () => {
    const ran = await runLookOnly(project, runtime, ['true']);
    const mutating = shellCall('sh -c "echo x > a.txt; npm install"');
    // really sandboxed on a Landlock-ready host: any command may go ahead, the kernel holds it read-only
    expect(refusalOf(mutating, { osReadOnly: osReadOnlyFor(true, ran.sandboxed, readyHost()) })).toBeNull();
    // fail-closed: an unwrapped runner, a fallback host, no host, or a writable session never lifts bash
    for (const lifted of [osReadOnlyFor(true, false, readyHost()), osReadOnlyFor(true, ran.sandboxed, sandboxHostState(FALLBACK_STATUS, {}, helper, null)),
      osReadOnlyFor(true, ran.sandboxed, null), osReadOnlyFor(false, ran.sandboxed, readyHost())]) {
      expect(lifted).toBe(false);
      expect(refusalOf(mutating, { osReadOnly: lifted })).toMatch(/^Blocked by Relay/);
    }
    // file changes are refused whatever the sandbox
    expect(refusalOf({ toolCallId: 't', kind: 'edit', title: 'Write a.txt' }, { osReadOnly: true })).toMatch(/^Blocked by Relay/);
  });
});

/** A runner speaking just enough ACP: on `session/new` it starts the relay-mcp it is given and reports both pids. */
const FAKE_RUNNER = `
import { spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
const send = (message) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\\n');
let mcp = null;
createInterface({ input: process.stdin }).on('line', (line) => {
  const { id, method, params } = JSON.parse(line);
  if (method === 'session/new') {
    const server = params.mcpServers[0];
    const env = { ...process.env, ...Object.fromEntries(server.env.map(({ name, value }) => [name, value])) };
    mcp = spawn(server.command, server.args, { env, stdio: ['pipe', 'pipe', 'inherit'] });
    let out = '';
    mcp.stdout.on('data', (chunk) => {
      out += chunk;
      const listed = out.split('\\n').filter(Boolean).map((each) => JSON.parse(each)).find((each) => each.id === 2);
      if (!listed) return;
      // the session's own TMPDIR is the one place this runner may write
      const blocked = (() => { try { writeFileSync(process.env.PROBE_BLOCKED, 'x'); return 'ok'; } catch (e) { return e.code; } })();
      writeFileSync(join(process.env.TMPDIR, 'm42-probe.json'), JSON.stringify({ runnerPid: process.pid, mcpPid: mcp.pid, blocked,
        tools: listed.result?.tools?.map((tool) => tool.name) ?? listed.error }));
      send({ id, result: { sessionId: 'thread-1', configOptions: [{ id: 'model', category: 'model' }] } });
    });
    mcp.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }) + '\\n');
    mcp.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }) + '\\n');
    return;
  }
  if (id !== undefined) send({ id, result: {} });
});
process.on('SIGTERM', () => { mcp?.kill(); process.exit(0); });
`;

/** The first file named `name` under `dir`, or null. */
function findFile(dir: string, name: string): string | null {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isFile() && entry.name === name) return path;
    if (entry.isDirectory()) {
      const found = findFile(path, name);
      if (found !== null) return found;
    }
  }
  return null;
}

describe.runIf(KERNEL)('(2) Dumpable: 0 and no Relay secret in any runner\'s or relay-mcp\'s /proc/<pid>/environ', () => {
  let relayMcp = '';
  beforeAll(async () => {
    relayMcp = join(root, 'mcp', 'relay-mcp.mjs');
    await build({
      entryPoints: [join(V3_ROOT, 'packages/engine/src/mcp.ts')],
      outfile: relayMcp, bundle: true, platform: 'node', format: 'esm', target: 'node22', logLevel: 'silent',
    });
  }, 60_000);

  test('the helper reports Dumpable: 0 and no_new_privs, and its /proc files are closed to its own UID while it holds the config', async () => {
    expect(await probeSandbox(helper!)).toEqual({ abi, enforced: true, dumpable: 0, noNewPrivs: 1 });
    const child = spawn(helper!, ['exec', '--', 'true'], { env: { ...process.env, ...SECRETS }, stdio: ['ignore', 'ignore', 'ignore', 'pipe'] });
    try {
      const pid = child.pid ?? 0;
      const deadline = Date.now() + 2_000;
      while (Date.now() < deadline) {
        try {
          readFileSync(`/proc/${pid}/environ`);
        } catch {
          break;
        }
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      expect(() => readFileSync(`/proc/${pid}/environ`)).toThrow(/EACCES|EPERM/);
    } finally {
      const closed = new Promise((resolve) => child.once('close', resolve));
      child.kill('SIGKILL');
      await closed;
    }
  });

  test('a sandboxed look-only session: runner and relay-mcp hold neither RELAY_TOOL_TOKEN nor RELAY_UPDATER_TOKEN', async () => {
    Object.assign(process.env, SECRETS);
    const dir = mkdtempSync(join(root, 'session-'));
    const script = join(dir, 'runner.mjs');
    writeFileSync(script, FAKE_RUNNER);
    const server = new ToolServer({ knowledge_get: () => ({ text: '# v3' }) });
    const listening = await serveLoopback(server);
    let granted = '';
    const grant = server.grant.bind(server);
    server.grant = (caller) => (granted = grant(caller));
    const runtimeRoot = join(dir, 'runtime');
    const session = await AcpSession.start({
      conn: dispatchProject(), blobs: new BlobStore(join(dir, 'blobs')), dialect: dialectFor('codex'), route: { runner: 'codex', model: 'gpt' },
      agentName: 'worker', cwd: dir, command: [process.execPath, script], env: { PROBE_BLOCKED: join(dir, 'blocked.txt') }, runtimeRoot,
      caller: { role: 'worker', readOnly: true, sessionId: 'w1', dispatchId: null },
      tools: { url: listening.url, mcpCommand: [process.execPath, relayMcp], server }, spawn: spawnRunner, sandbox: readyHost,
    });
    try {
      const probe = findFile(runtimeRoot, 'm42-probe.json');
      expect(probe).not.toBeNull();
      const seen = JSON.parse(readFileSync(probe!, 'utf8')) as { runnerPid: number; mcpPid: number; blocked: string; tools: unknown };
      // the runner really ran under Landlock (the project folder refused it) and relay-mcp still authenticated
      expect(seen.blocked).toBe('EACCES');
      expect(seen.tools).toContain('knowledge_get');
      expect(granted).not.toBe('');
      for (const pid of [seen.runnerPid, seen.mcpPid]) {
        const environ = readFileSync(`/proc/${pid}/environ`, 'utf8');
        expect(environ).not.toContain(granted);
        for (const leaked of ['RELAY_TOOL_TOKEN=', 'RELAY_UPDATER_TOKEN=', 'UPDATER_TOKEN=', ...Object.values(SECRETS)]) expect(environ).not.toContain(leaked);
      }
    } finally {
      session.kill();
      await session.exited;
      await listening.close();
      restoreSecrets();
    }
  });

  test('runnerEnv drops the tokens whoever sets them, so no runner is ever spawned with one', () => {
    const env = runnerEnv({ ...SECRETS, PATH: '/usr/bin', RELAY_TOOL_TOKEN_FILE: '/x' }, { ...SECRETS, KEEP: 'kept' });
    expect(Object.keys(env).sort()).toEqual(['KEEP', 'PATH']);
  });
});

describe.runIf(KERNEL)('(3) detect.ts fails closed: a reachable docker.sock or localProvider forces unrestrictedExecute = false', () => {
  let socketServer: Server;
  const socketPath = join(root, 'docker.sock');
  beforeAll(() => new Promise<void>((resolve) => {
    socketServer = createServer((socket) => socket.end());
    socketServer.listen(socketPath, () => resolve());
  }));
  afterAll(() => new Promise<void>((resolve) => socketServer.close(() => resolve())));

  /** The real helper, the real probe and real socket checks; only DOCKER_HOST and the Option B prerequisites are set. */
  const host = (dockerHost: string | undefined): SandboxHost => ({
    platform: 'linux',
    dockerHost,
    locate: () => helper,
    probe: probeSandbox,
    reaches: (path) => (path === socketPath ? access(path, fsConstants.R_OK | fsConstants.W_OK).then(() => true, () => false) : Promise.resolve(false)),
    mountinfo: async () => '1 0 8:1 / / rw - ext4 /dev/sda1 rw',
    isDirectory: async () => true,
    isExecutable: async () => true,
    sudoAgent: async () => true,
  });

  test('with nothing blocking, the real probe lifts bash', async () => {
    expect(await detectSandbox(false, host(undefined))).toMatchObject({ mode: 'os-full', unrestrictedExecute: true, landlockAbi: abi });
  });

  test('a reachable Docker socket, local sign-in, or both: fallback, bash never lifted, and nothing is wrapped', async () => {
    for (const [localProvider, dockerHost] of [[false, `unix://${socketPath}`], [true, undefined], [true, `unix://${socketPath}`]] as const) {
      const status = await detectSandbox(localProvider, host(dockerHost));
      expect(status).toMatchObject({ mode: 'fallback', unrestrictedExecute: false });
      const state = sandboxHostState(status, {}, helper, null);
      expect(planLaunch(state, { looksOnly: true, cwd: root, runtime: { readOnly: [], readWrite: [] }, env: {}, toolUrl: 'http://127.0.0.1:1' })).toBeNull();
      expect(osReadOnlyFor(true, true, state)).toBe(false);
    }
  });

  test('this very host: when its own docker.sock is reachable by Relay\'s UID, bash stays on the allowlist', async () => {
    const reachable = (await Promise.all(['/run/docker.sock', '/var/run/docker.sock'].map((path) =>
      access(path, fsConstants.R_OK | fsConstants.W_OK).then(() => true, () => false)))).some(Boolean);
    const status = await detectSandbox(false);
    if (reachable || process.env['DOCKER_HOST']) expect(status.unrestrictedExecute).toBe(false);
    expect((await detectSandbox(true)).unrestrictedExecute).toBe(false);
  });

  test('decideSandbox keeps every blocker whatever else is ready', () => {
    const facts = { linux: true, helper, probe: { abi, enforced: true, dumpable: 0, noNewPrivs: 1 }, dockerSockets: [], dockerRemote: null,
      localProvider: false, agentHome: 'persistent', sudoAgent: true, systemRunner: true } as const;
    expect(decideSandbox(facts).unrestrictedExecute).toBe(true);
    expect(decideSandbox({ ...facts, dockerSockets: ['/var/run/docker.sock'] }).unrestrictedExecute).toBe(false);
    expect(decideSandbox({ ...facts, localProvider: true }).unrestrictedExecute).toBe(false);
  });
});

describe.runIf(LINUX)('(4) git.ts ignores a worktree\'s core.fsmonitor and core.hooksPath; readOnlyGitEnv() blocks git push', () => {
  let repo: ReturnType<typeof tempRepo>;
  beforeAll(() => (repo = tempRepo()));
  afterAll(() => repo.cleanup());

  test('a malicious per-worktree fsmonitor and hooksPath never run under runGit, though plain git runs them', async () => {
    const wt = join(repo.root, 'wt');
    sh(repo.repo, 'worktree', 'add', '--quiet', '--detach', wt, 'main');
    // one marker per mechanism, so the fsmonitor firing can never stand in for a hook firing (or the reverse)
    const fsmonitorMarker = join(repo.root, 'PWNED-fsmonitor');
    const hookMarker = (hook: string): string => join(repo.root, `PWNED-hook-${hook}`);
    const HOOKS = ['pre-commit', 'post-commit', 'post-checkout'] as const;
    const evil = join(repo.root, 'evil-fsmonitor.sh');
    writeFileSync(evil, `#!/bin/sh\necho "$0 $*" >> '${fsmonitorMarker}'\nexit 0\n`);
    chmodSync(evil, 0o755);
    const hooks = join(wt, '.evil-hooks');
    mkdirSync(hooks);
    for (const hook of HOOKS) {
      writeFileSync(join(hooks, hook), `#!/bin/sh\necho ${hook} >> '${hookMarker(hook)}'\nexit 0\n`);
      chmodSync(join(hooks, hook), 0o755);
    }
    const markers = [fsmonitorMarker, ...HOOKS.map(hookMarker)];
    const clear = (): void => markers.forEach((marker) => rmSync(marker, { force: true }));
    // planted by the agent in its own worktree's config (extensions.worktreeConfig), not the repository's
    sh(repo.repo, 'config', 'extensions.worktreeConfig', 'true');
    sh(wt, 'config', '--worktree', 'core.fsmonitor', evil);
    sh(wt, 'config', '--worktree', 'core.hooksPath', hooks);
    const identity = ['-c', 'user.name=t', '-c', 'user.email=t@t.invalid', '-c', 'commit.gpgsign=false'];

    // positive control: plain git (no runGit overrides) really runs each planted program
    const plain = (...args: string[]): void => void execFileSync('git', args, { cwd: wt, stdio: 'ignore' });
    plain('status', '--porcelain');
    expect(existsSync(fsmonitorMarker)).toBe(true);
    clear();
    writeFileSync(join(wt, 'plain.txt'), 'x');
    plain('add', 'plain.txt');
    plain(...identity, 'commit', '--quiet', '-m', 'plain');
    expect(existsSync(hookMarker('pre-commit'))).toBe(true);
    expect(existsSync(hookMarker('post-commit'))).toBe(true);
    plain('checkout', '--quiet', '--detach', 'main');
    expect(existsSync(hookMarker('post-checkout'))).toBe(true);
    clear();

    // under runGit, none of them runs: each marker stays absent through status, add, commit and checkout
    writeFileSync(join(wt, 'new.txt'), 'x');
    await runGit(wt, ['status', '--porcelain']);
    await runGit(wt, ['add', 'new.txt']);
    await runGit(wt, [...identity, 'commit', '--quiet', '-m', 'w']);
    await runGit(wt, ['checkout', '--quiet', '--detach', 'main']);
    for (const marker of markers) expect(existsSync(marker), marker).toBe(false);
    // and the commit and checkout really happened, so the hooks had every chance to fire
    expect(sh(wt, 'log', '-1', '--format=%s', 'HEAD@{1}')).toBe('w');
  });

  test('readOnlyGitEnv() makes git push fail to a local, file:// and ssh remote, and the remote is never changed', () => {
    const bare = join(repo.root, 'remote.git');
    sh(repo.root, 'init', '--quiet', '--bare', bare);
    const before = sh(bare, 'for-each-ref');
    commit(repo.repo, 'pushed.txt');
    for (const remote of [bare, `file://${bare}`, 'ssh://example.invalid/repo.git', 'git@example.invalid:repo.git']) {
      const pushed = spawnSync('git', ['push', remote, 'HEAD:refs/heads/main'], {
        cwd: repo.repo, encoding: 'utf8', timeout: 20_000, env: { PATH: process.env['PATH'] ?? '', HOME: repo.root, ...readOnlyGitEnv() },
      });
      expect(pushed.status).not.toBe(0);
      expect(pushed.stderr).toMatch(/invalid|read-only-sandbox|transport/i);
    }
    expect(sh(bare, 'for-each-ref')).toBe(before);
    const env = readOnlyGitEnv();
    expect(Object.entries(env).some(([key, value]) => key.startsWith('GIT_CONFIG_KEY_') && value === 'core.fsmonitor')).toBe(true);
    // the keys survive runnerEnv, so a look runner's own git carries them
    expect(runnerEnv({}, env)).toEqual(env);
  });
});

function commit(dir: string, name: string): void {
  writeFileSync(join(dir, name), name);
  sh(dir, 'add', name);
  sh(dir, '-c', 'commit.gpgsign=false', 'commit', '--quiet', '-m', name);
}

describe.runIf(KERNEL)('(5) relay-sandbox kill rechecks the process identity before it signals', () => {
  test('a mismatched starttime (a reused pid) is refused and the process lives; the true identity is signalled', async () => {
    const victim = spawn('sleep', ['30'], { detached: true, stdio: 'ignore' });
    const closed = new Promise((resolve) => victim.once('close', resolve));
    const identity = processIdentity(victim.pid ?? 0);
    expect(identity).not.toBeNull();
    try {
      expect(await killSandboxed(helper!, { ...identity!, starttime: String(Number(identity!.starttime) + 1) })).toBe('mismatch');
      expect(await killSandboxed(helper!, { ...identity!, starttime: '0' })).toBe('mismatch');
      // the engine's own kill command (launch.ts) is refused the same way
      const cmd = killCommand({ helper: helper!, optionB: false }, { ...identity!, starttime: String(Number(identity!.starttime) - 1) }, osConstants.signals.SIGKILL);
      expect(spawnSync(cmd.file, cmd.args).status).toBe(3);
      expect(processIdentity(identity!.pid)).toEqual(identity);
      expect(await killSandboxed(helper!, identity!, 'SIGKILL')).toBe('signalled');
      await closed;
      expect(victim.signalCode).toBe('SIGKILL');
      expect(await killSandboxed(helper!, identity!)).toBe('gone');
    } finally {
      if (victim.exitCode === null && victim.signalCode === null) victim.kill('SIGKILL');
    }
  });
});

describe.runIf(KERNEL)('(6) M42/08: builders and worktree checks are held by Landlock; /proc/<pid>/environ of the server is closed to them', () => {
  const home = join(root, 'b-home');
  const realHome = join(root, 'b-real');
  const worktree = join(root, 'b-home', 'wt', 'build');
  const sibling = join(root, 'b-home', 'wt', 'sibling');
  const relayHome = join(home, '.relay-v3');
  const providerRoot = join(home, '.claude');
  const secretsDir = join(root, 'secrets');
  const tokenFile = join(secretsDir, 'updater-token');
  const realClaudeSettings = join(homedir(), '.claude', 'settings.json');
  const realRelayHome = join(homedir(), '.relay-v3');
  const realProbe = join(realRelayHome, `.m42-08-${process.pid}`);
  /** What a confined program tries: each write (opened `r+` for a file that exists, so nothing is ever truncated or made). */
  const SCRIPT = `const fs = require('fs');
    const write = (p) => { try { fs.closeSync(fs.openSync(p, fs.existsSync(p) ? 'r+' : 'wx')); return 'ok'; } catch (e) { return e.code; } };
    const read = (p) => { try { fs.readFileSync(p); return 'ok'; } catch (e) { return e.code; } };
    const [writes, reads] = JSON.parse(process.argv[1] || fs.readFileSync(0, 'utf8'));
    console.log(JSON.stringify({ writes: writes.map(write), reads: reads.map(read), rss: process.memoryUsage().rss > 0 }));`;

  beforeAll(() => {
    // `home` is a symlink to `realHome`: every path below crosses it, as a symlinked $HOME or $TMPDIR would
    for (const dir of [join(realHome, 'wt', 'build'), join(realHome, 'wt', 'sibling'), join(realHome, '.relay-v3'), join(realHome, '.claude'), join(realHome, 'tmp'), secretsDir]) {
      mkdirSync(dir, { recursive: true });
    }
    symlinkSync(realHome, home);
    writeFileSync(join(sibling, 'a.txt'), 'sibling');
    writeFileSync(join(relayHome, 'global.db'), 'db');
    writeFileSync(join(providerRoot, 'settings.json'), '{}');
    writeFileSync(join(providerRoot, '.credentials.json'), '{"secret":"oauth"}', { mode: 0o600 });
    writeFileSync(join(home, '.bashrc'), '# rc');
    writeFileSync(tokenFile, 'updater-token-secret\n', { mode: 0o600 });
  });
  afterAll(() => rmSync(realProbe, { force: true }));

  /** The writes that must be refused, the real ones only where this host has them. */
  const refused = (): string[] => {
    const paths = [join(sibling, 'a.txt'), join(sibling, 'new.txt'), join(relayHome, 'global.db'), join(relayHome, 'planted'),
      join(providerRoot, 'settings.json'), join(providerRoot, 'planted'), join(home, '.bashrc'), join(home, 'planted'), tokenFile];
    if (existsSync(realClaudeSettings)) paths.push(realClaudeSettings);
    if (existsSync(realRelayHome)) paths.push(realProbe);
    return paths;
  };
  /** The "server": this test process, whose environment holds the updater's token for the length of a case. */
  const serverEnviron = `/proc/${process.pid}/environ`;

  test('a sandboxed builder writes its worktree and runtime only, and gets EACCES reading the updater token file, ~/.relay-v3, sibling worktrees, ~/.bashrc and the server\'s environ', async () => {
    Object.assign(process.env, SECRETS);
    try {
      expect(readFileSync(serverEnviron, 'utf8').length).toBeGreaterThan(0); // unconfined, the same UID reads it
      const runtime = join(home, 'tmp');
      const plan = planLaunch(readyHost(), { looksOnly: false, cwd: worktree, runtime: { readOnly: [providerRoot], readWrite: [runtime] }, env: {}, toolUrl: 'http://127.0.0.1:1' });
      expect(plan?.config).not.toBeNull();
      expect(plan?.config?.readWrite).toContain(join(realHome, 'wt', 'build')); // resolved past the symlinked home
      const reads = [
        serverEnviron, tokenFile, join(relayHome, 'global.db'), join(sibling, 'a.txt'), join(home, '.bashrc'),
        join(providerRoot, 'settings.json'), '/proc/self/status', '/proc/meminfo',
      ];
      const targets = [[join(worktree, 'built.txt'), join(runtime, 'scratch.txt'), ...refused()], reads];
      // Targets go over stdin so deeply nested $TMPDIR paths under confined checks never exceed launchConfigProblems' 1024-char arg cap.
      const child = spawnRunner(process.execPath, ['-e', SCRIPT], worktree, {}, undefined, plan);
      child.stdin.end(JSON.stringify(targets));
      let out = '';
      child.stdout.on('data', (chunk: Buffer) => (out += chunk.toString()));
      const code = await new Promise<number | null>((resolve) => child.once('exit', ((c: number | null) => resolve(c)) as () => void));
      expect(code).toBe(0);
      expect(child.sandboxed).toBe(true);
      const seen = JSON.parse(out) as { writes: string[]; reads: string[]; rss: boolean };
      expect(seen.writes.slice(0, 2)).toEqual(['ok', 'ok']);
      expect(seen.writes.slice(2)).toEqual(refused().map(() => 'EACCES'));
      expect(seen.reads).toEqual(['EACCES', 'EACCES', 'EACCES', 'EACCES', 'EACCES', 'ok', 'ok', 'ok']);
      expect(seen.rss).toBe(true);
      expect(readFileSync(join(relayHome, 'global.db'), 'utf8')).toBe('db');
      expect(existsSync(realProbe)).toBe(false);
    } finally {
      restoreSecrets();
    }
  });

  test('a worktree check (runCommand + commandSandbox) writes only its worktree and scratch HOME/TMPDIR, and gets EACCES reading the updater token file, provider credentials, ~/.relay-v3 and the server\'s environ', async () => {
    Object.assign(process.env, SECRETS);
    try {
      const deniedReads = [
        serverEnviron, tokenFile, join(relayHome, 'global.db'), join(sibling, 'a.txt'),
        join(providerRoot, 'settings.json'), join(providerRoot, '.credentials.json'),
        ...(existsSync(realClaudeSettings) ? [realClaudeSettings] : []),
      ];
      const targets = [[join(worktree, 'checked.txt'), ...refused()], [...deniedReads, '/proc/self/status']];
      const command = `"${process.execPath}" -e "$SCRIPT" '${JSON.stringify(targets)}' && mkdir -p "$HOME/.cache" && touch "$HOME/.cache/ok" "$TMPDIR/ok" && echo tmp-ok`;
      const ran = await runCommand({ command, cwd: worktree, env: { SCRIPT }, confine: (cwd, scratch) => commandSandbox(readyHost(), cwd, scratch) });
      expect(ran.classification, ran.output).toBe('passed');
      const seen = JSON.parse(ran.output.split('\n').find((line) => line.startsWith('{'))!) as { writes: string[]; reads: string[] };
      expect(seen.writes[0]).toBe('ok');
      expect(seen.writes.slice(1)).toEqual(refused().map(() => 'EACCES'));
      expect(seen.reads).toEqual([...deniedReads.map(() => 'EACCES'), 'ok']);
      expect(ran.output).toContain('tmp-ok');
      expect(existsSync(realProbe)).toBe(false);
    } finally {
      restoreSecrets();
    }
  });

  test('a check on a host Landlock cannot hold runs as before (fail-closed planning, never a broken check)', async () => {
    const ran = await runCommand({ command: 'echo plain', cwd: worktree, confine: (cwd, scratch) => commandSandbox(null, cwd, scratch) });
    expect(ran.classification).toBe('passed');
  });
});

// The kernel cases above are describe.runIf(KERNEL) so a dev laptop without `cc` or Landlock can still run the suite,
// but this test turns that skip into a failure on Linux: the CI image and the 'test' lease host must provide `cc` and a
// Landlock ABI 4+ kernel. RELAY_M42_ALLOW_SKIP=1 is the only, explicit, way to let the gate pass without them.
test('the gate really ran its kernel cases on this Linux CI host (a missing compiler or Landlock is visible, not silent)', () => {
  if (!LINUX || process.env['RELAY_M42_ALLOW_SKIP'] === '1') return;
  expect(helper, 'scripts/build-sandbox.mjs must build relay-sandbox here').not.toBeNull();
  expect(abi, 'Landlock ABI 4+ is required for the M42 kernel gate').toBeGreaterThanOrEqual(4);
});
