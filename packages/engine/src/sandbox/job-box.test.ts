// Which local AI steps run in a box, and what the box is told: the switch and the host gate, read-only main checkouts,
// the subscription's own env, and the checkout parent's canonical overlap with Home and temp folders.
import { accessOf } from '@relay-v3/contract';
import { openProjectDatabase } from '@relay-v3/storage';
import { realSandboxHost, type SandboxHost } from '@relay-v3/storage/sandbox';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { readSandbox, setSandbox } from '../pipeline/sandbox-setting';
import { boxedLaunch, sweepBoxTemp, type JobBox } from './box';
import { boxTempRoot, checkoutParent, commandBoxFactory, jobBoxFactory, toolReadRoots } from './job-box';

// A Linux host that enforces a box, whatever this machine is (as in `box.test.ts`).
const ENFORCING: SandboxHost = { ...realSandboxHost, platform: 'linux', arch: 'x64', tmpdir: () => '/nonexistent-relay', systemBinary: () => '/usr/bin/perl', landlockAbi: () => 3 };

const dirs: string[] = [];
afterEach(() => dirs.splice(0).forEach((dir) => rmSync(dir, { recursive: true, force: true })));

function project(enabled: boolean, available = true) {
  const base = realpathSync(mkdtempSync(join(homedir(), '.relay-jobbox-')));
  dirs.push(base);
  const make = (...parts: string[]): string => { mkdirSync(join(base, ...parts), { recursive: true }); return join(base, ...parts); };
  const projectDir = make('data', 'projects', 'p1');
  const repoDir = make('checkouts', 'repo');
  make('checkouts', 'repo', '.git');
  const conn = openProjectDatabase(join(projectDir, 'project.db'));
  if (enabled) setSandbox(conn, true);
  const availability = vi.fn(async () => available);
  const log = vi.fn();
  const runtimeRoot = make('data', 'projects', 'p1', 'runtime');
  const deps = {
    enabled: () => readSandbox(conn), projectDir, repoDir, runtimeRoot, recordsDir: make('data', 'projects', 'p1', 'records'),
    dataRoot: join(base, 'data'), read: [make('tools')], available: availability, realHome: make('home'), hostEnv: {}, log,
  };
  return { deps, repoDir, runtimeRoot, factory: jobBoxFactory(deps), commandFactory: commandBoxFactory(deps), availability, log, make, projectDir };
}
const claude = { provider: 'claude', worktree: null, subscriptionEnv: {} } as const;

describe('boxTempRoot', () => {
  test('gives each project its own short root under the temp folder', () => {
    const [one, two] = [boxTempRoot('/data/projects/p1'), boxTempRoot('/data/projects/p2')];
    expect(one).not.toBe(two);
    for (const root of [one, two]) {
      expect(dirname(root)).toBe(tmpdir());
      // measured as if under /tmp: the real temp folder differs per host (and inside a box)
      expect(Buffer.byteLength(join('/tmp', basename(root)))).toBeLessThan(40);
    }
  });
});

describe('jobBoxFactory', () => {
  test('a project with the switch off, or a host that cannot enforce, sets nothing up', async () => {
    const off = project(false);
    expect(await off.factory({ ...claude, workDir: off.repoDir, writable: true })).toBeUndefined();
    expect(off.availability).not.toHaveBeenCalled();
    const bare = project(true, false);
    expect(await bare.factory({ ...claude, workDir: bare.repoDir, writable: true })).toBeUndefined();
  });

  test('a read-only main-checkout step may read the repository but not change it, with temp in its project\'s own short root', async () => {
    const { repoDir, factory, projectDir } = project(true);
    const boxer = await factory({ ...claude, workDir: repoDir, writable: false });
    const box = boxer?.({ command: 'claude-agent-acp', cwd: repoDir, sessionDirs: [] });
    expect(box?.boxed).toBe(true);
    expect(accessOf(box!.policy, join(repoDir, 'src', 'a.ts'))).toBe('read');
    expect(accessOf(box!.policy, join(repoDir, '.git', 'HEAD'))).toBe('read');
    expect(dirname(box!.env.TMPDIR!)).toBe(boxTempRoot(projectDir));

    // a start-up sweep of one project leaves another project's running job alone
    const other = project(true);
    const otherBox = (await other.factory({ ...claude, workDir: other.repoDir, writable: false }))?.({ command: 'claude-agent-acp', cwd: other.repoDir, sessionDirs: [] });
    dirs.push(boxTempRoot(projectDir), boxTempRoot(other.projectDir));
    expect(boxTempRoot(other.projectDir)).not.toBe(boxTempRoot(projectDir));
    sweepBoxTemp(boxTempRoot(projectDir));
    expect(existsSync(box!.env.TMPDIR!)).toBe(false);
    expect(existsSync(otherBox!.env.TMPDIR!)).toBe(true);
    box!.release();
    otherBox!.release();
  });

  test('a linked-worktree step reads the repository\'s own Claude settings but nothing else of it; a worker\'s own checkout is not refused', async () => {
    const { repoDir, factory, make } = project(true);
    make('checkouts', 'repo', '.claude');
    const tree = make('checkouts', 'wt');
    const boxer = await factory({ ...claude, workDir: tree, writable: true, worktree: { id: 'wt', branch: 'relay/s1' } });
    const box = boxer?.({ command: 'claude-agent-acp', cwd: tree, sessionDirs: [] });
    expect(accessOf(box!.policy, join(repoDir, '.claude', 'settings.local.json'))).toBe('read');
    expect(accessOf(box!.policy, join(repoDir, 'src', 'a.ts'))).toBe('none');
    box!.release();

    const own = project(true);
    own.make('checkouts', 'repo', '.claude');
    const worker = jobBoxFactory({ ...own.deps, ownCheckout: true });
    const ownBox = (await worker({ ...claude, workDir: own.repoDir, writable: true }))?.({ command: 'claude-agent-acp', cwd: own.repoDir, sessionDirs: [] });
    expect(ownBox?.boxed).toBe(true);
    expect(() => boxedLaunch(ownBox!, { file: '/bin/true', args: [], env: {}, cwd: own.repoDir }, ENFORCING)).not.toThrow();
    ownBox!.release();
  });

  test('a build writes only its recorded worktree, never where a rewritten `.git` link points, and reads its session folders', async () => {
    const { repoDir, runtimeRoot, factory, make } = project(true);
    const admin = make('checkouts', 'repo', '.git', 'worktrees', 'w1');
    const workDir = make('worktrees', 'build', 'w1');
    const elsewhere = make('home', 'Documents');
    // an earlier boxed turn rewrote the worktree's link to reach outside it
    writeFileSync(join(workDir, '.git'), `gitdir: ${elsewhere}\n`);
    const override = make('claude-config');
    const session = make('data', 'projects', 'p1', 'runtime', 's1');
    const boxer = await factory({ ...claude, workDir, worktree: { id: 'w1', branch: 'relay/s1/abcd1234' }, writable: true, subscriptionEnv: { CLAUDE_CONFIG_DIR: override } });
    const box = boxer?.({ command: 'claude-agent-acp', cwd: workDir, sessionDirs: [session] });
    expect(accessOf(box!.policy, join(workDir, 'src', 'a.ts'))).toBe('write');
    expect(accessOf(box!.policy, join(admin, 'HEAD'))).toBe('write');
    expect(accessOf(box!.policy, join(repoDir, '.git', 'refs', 'heads', 'relay', 's1', 'abcd1234'))).toBe('write');
    expect(accessOf(box!.policy, join(repoDir, '.git', 'refs', 'heads', 'main'))).toBe('read');
    expect(accessOf(box!.policy, join(elsewhere, 'x'))).toBe('none');
    expect(accessOf(box!.policy, join(session, 'mcp.json'))).toBe('read');
    expect(accessOf(box!.policy, join(runtimeRoot, 's2', 'mcp.json'))).toBe('none');
    // the subscription's own env, on its own
    expect(accessOf(box!.policy, join(override, 'token'))).toBe('write');
    expect(box!.env.CLAUDE_CONFIG_DIR).toBe(override);
    expect(() => boxedLaunch(box!, { file: 'sh', args: [], env: {}, cwd: workDir }, ENFORCING)).not.toThrow();
    box!.release();
    await expect(factory({ ...claude, workDir, worktree: { id: '../w1', branch: null }, writable: true }).then((b) => b?.({ command: 'sh', cwd: workDir, sessionDirs: [] })))
      .rejects.toThrow(/not a single folder name/);
  });

  test('a tool Relay has no sign-in entry for runs unboxed and says so', async () => {
    const { repoDir, factory, log } = project(true);
    const boxer = await factory({ ...claude, provider: 'mystery', workDir: repoDir, writable: true });
    expect(boxer?.({ command: 'mystery', cwd: repoDir, sessionDirs: [] })).toBeUndefined();
    expect(log).toHaveBeenCalledOnce();
  });
});

describe('commandBoxFactory', () => {
  test('a project with the switch off, or a host that cannot enforce, leaves its checks and installs unchanged', async () => {
    expect(await project(false).commandFactory()).toBeUndefined();
    expect(await project(true, false).commandFactory()).toBeUndefined();
  });

  // Each box is launched on an enforcing host: a read-only folder inside a writable one would be refused there.
  const launches = (box: JobBox, cwd: string) => () => boxedLaunch(box, { file: 'sh', args: ['-c', 'true'], env: { PATH: '/usr/bin:/bin' }, cwd }, ENFORCING);

  test('checks and installs in a worktree write it whole and the project scratch Home, read Git, and see no AI sign-in or database', async () => {
    const { repoDir, commandFactory, make, projectDir } = project(true);
    make('checkouts', 'repo', '.git', 'worktrees', 'w1');
    const workDir = make('worktrees', 'build', 'w1');
    const sub = make('worktrees', 'build', 'w1', 'game');
    for (const entry of ['.claude', '.codex', '.gemini', '.ssh']) make('home', entry);
    const boxer = (await commandFactory())!;
    for (const cwd of [workDir, sub]) {
      const box = boxer({ workDir: cwd, root: workDir })!;
      expect(launches(box, cwd)).not.toThrow();
      expect(accessOf(box.policy, join(workDir, 'src', 'a.ts'))).toBe('write');
      expect(accessOf(box.policy, join(projectDir, 'sandbox', 'home', '.cache', 'x'))).toBe('write');
      expect(accessOf(box.policy, join(repoDir, '.git', 'worktrees', 'w1', 'HEAD'))).toBe('read');
      expect(accessOf(box.policy, join(repoDir, '.git', 'objects', 'ab'))).toBe('read');
      expect(accessOf(box.policy, join(repoDir, '.git', 'refs', 'heads', 'main'))).toBe('read');
      for (const hidden of ['.claude', '.codex', '.gemini', '.ssh']) expect(accessOf(box.policy, join(box.policy.protect[0]!, hidden, 'token'))).toBe('none');
      expect(accessOf(box.policy, join(projectDir, 'project.db'))).toBe('none');
      expect(box.links).toEqual([]);
      expect(box.env.RELAY_SANDBOX).toBe('1');
      box.release();
    }
  });

  test('a check of the main checkout reads it and its Git without changing either, and sees no AI sign-in or database', async () => {
    const { repoDir, commandFactory, make, projectDir } = project(true);
    make('home', '.claude');
    const sub = make('checkouts', 'repo', 'game');
    const boxer = (await commandFactory())!;
    for (const cwd of [repoDir, sub]) {
      const box = boxer({ workDir: cwd, root: repoDir })!;
      expect(launches(box, cwd)).not.toThrow();
      expect(accessOf(box.policy, join(repoDir, 'src', 'a.ts'))).toBe('read');
      expect(accessOf(box.policy, join(repoDir, '.git', 'hooks', 'pre-commit'))).toBe('read');
      expect(accessOf(box.policy, join(repoDir, '.git', 'refs', 'heads', 'main'))).toBe('read');
      expect(accessOf(box.policy, join(projectDir, 'sandbox', 'home', '.cache', 'x'))).toBe('write');
      expect(accessOf(box.policy, join(box.policy.protect[0]!, '.claude', 'token'))).toBe('none');
      expect(accessOf(box.policy, join(projectDir, 'project.db'))).toBe('none');
      box.release();
    }
  });

  test('a tool setup script writes only its tools folder, reading the checkout it is set up from', async () => {
    const { repoDir, commandFactory, make, projectDir } = project(true);
    make('home', '.claude');
    const tools = make('data', 'projects', 'p1', 'environments', 'key1');
    const other = make('data', 'projects', 'p1', 'environments', 'key2');
    const box = (await commandFactory())!({ workDir: repoDir, root: repoDir, stagingDir: tools })!;
    expect(launches(box, repoDir)).not.toThrow();
    expect(accessOf(box.policy, join(tools, 'bin', 'tool'))).toBe('write');
    expect(accessOf(box.policy, join(other, 'bin', 'tool'))).not.toBe('write');
    expect(accessOf(box.policy, join(repoDir, 'src', 'a.ts'))).toBe('read');
    expect(accessOf(box.policy, join(repoDir, '.git', 'HEAD'))).toBe('read');
    expect(accessOf(box.policy, join(box.policy.protect[0]!, '.claude', 'token'))).toBe('none');
    expect(accessOf(box.policy, join(projectDir, 'project.db'))).toBe('none');
    expect(box.links).toEqual([]);
    box.release();
  });
});

describe('checkoutParent', () => {
  test('hides a checkout folder of its own, but never Home, a temp folder or what contains one', () => {
    const base = realpathSync(mkdtempSync(join(homedir(), '.relay-parent-')));
    dirs.push(base);
    const home = join(base, 'home');
    mkdirSync(join(home, 'repo'), { recursive: true });
    mkdirSync(join(base, 'work', 'repo'), { recursive: true });
    expect(checkoutParent(join(home, 'repo'), home)).toEqual([]);
    expect(checkoutParent(join(base, 'work', 'repo'), home)).toEqual([join(base, 'work')]);
    expect(checkoutParent(join(tmpdir(), 'repo'), home)).toEqual([]);
    // a link to the temp folder is judged by where it leads (macOS /var/folders -> /private/var/folders)
    symlinkSync(realpathSync(tmpdir()), join(base, 'tmp-link'));
    expect(checkoutParent(join(base, 'tmp-link', 'repo'), home)).toEqual([]);
    expect(checkoutParent(join(home, '..', 'home', 'repo'), join(base, 'home'))).toEqual([]);
  });
});

describe('toolReadRoots', () => {
  test('reads Relay-managed AI tool installs and Node by its real folder, never the whole disk', () => {
    const base = realpathSync(mkdtempSync(join(homedir(), '.relay-tools-')));
    dirs.push(base);
    mkdirSync(join(base, 'opt', 'node', 'bin'), { recursive: true });
    writeFileSync(join(base, 'opt', 'node', 'bin', 'node'), '');
    mkdirSync(join(base, 'bin'));
    symlinkSync(join(base, 'opt', 'node', 'bin', 'node'), join(base, 'bin', 'node'));
    const home = join(base, 'home');
    expect(toolReadRoots({ RELAY_TOOLS: '/srv/tools' }, home, join(base, 'bin', 'node'), '/app')).toEqual([
      '/app', join(base, 'opt', 'node'), '/srv/tools', join(home, '.relay', 'tools'), join(home, '.npm-global'),
    ]);
    expect(toolReadRoots({ RELAY_INSTALL_DIR: '/opt/relay' }, home, '/relay-missing/node', '/app')).toEqual(['/app', '/opt/relay/tools', join(home, '.npm-global')]);
  });
});
