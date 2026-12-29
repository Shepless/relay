import { spawnSync, type SpawnSyncReturns } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, dirname, isAbsolute, join } from 'node:path';
import { accessOf, PROVIDER_HOME_ENTRIES, type SandboxPolicy } from '@relay-v3/contract';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { effectivePolicy, LANDLOCK_PL, readableRoots, realSandboxHost, sandboxCommand, type SandboxHost } from './launcher';
import { boundedRun, probeSandbox, type BoxRun } from './probe';

const tree: Record<string, string[]> = { '/': ['bin', 'etc', 'home', 'tmp'], '/home': ['u', 'other'], '/home/u': ['.ssh', 'work', 'proj'], '/home/u/proj': ['a'] };
const fakeHost = (over: Partial<SandboxHost> = {}): SandboxHost => ({
  platform: 'linux', arch: 'x64', realpath: (p) => p, readdir: (p) => tree[p] ?? [], tmpdir: () => '/tmp',
  systemBinary: (n) => `/usr/bin/${n}`, landlockAbi: () => 3, ...over,
});
const policy = { protect: ['/home/u'], read: ['/home/u/proj'], write: ['/home/u/work'] };
const homeComplement = ['/bin', '/etc', '/home/other', '/tmp'];

describe('readableRoots', () => {
  it('grants the complement of a protected Home two levels down', () => {
    expect(readableRoots(['/home/u'], fakeHost())).toEqual(homeComplement);
    expect(readableRoots([], fakeHost())).toEqual(['/']);
  });
  it('never opens a protected folder for nested roots, trailing slashes or a protected root', () => {
    expect(readableRoots(['/home/u', '/home/u/proj'], fakeHost())).toEqual(homeComplement);
    expect(readableRoots(['/home/u/proj', '/home/u/'], fakeHost())).toEqual(homeComplement);
    expect(readableRoots(['/home/u', '/'], fakeHost())).toEqual([]);
  });
  it('drops a child whose link target is inside or above a protected root', () => {
    const links: Record<string, string> = { '/lib': '/home', '/home/alias': '/home/u/work', '/bin': '/usr/bin' };
    const host = fakeHost({
      readdir: (p) => ({ ...tree, '/': ['bin', 'lib', 'home'], '/home': ['u', 'alias'] })[p] ?? [],
      realpath: (p) => links[p] ?? p,
    });
    expect(readableRoots(['/home/u'], host)).toEqual(['/bin']);
  });
});

describe('effectivePolicy', () => {
  it('adds the OS writable folders and drops missing roots', () => {
    const host = fakeHost({ realpath: (p) => (p === '/gone' ? null : p) });
    const out = effectivePolicy({ protect: ['/home/u', '/gone'], read: [], write: ['/tmp'] }, host);
    expect(out.protect).toEqual(['/home/u']);
    expect(out.write).toEqual(['/tmp', '/var/tmp', '/dev', '/proc']);
  });
  it('grants only the job account temp folder on macOS, not its neighbours', () => {
    const out = effectivePolicy({ protect: [], read: [], write: [] }, fakeHost({ platform: 'darwin', tmpdir: () => '/private/var/folders/ab/xyz/T' }));
    expect(accessOf(out, '/private/var/folders/ab/xyz/T/job')).toBe('write');
    expect(accessOf(out, '/private/var/folders/ab/xyz/C/cache')).toBe('read');
  });
});

describe('sandboxCommand', () => {
  it('builds Linux args with the arch prctl number, no shell, and every job variable held back from the launcher for the target', () => {
    const jobEnv = { PATH: '/bin', PERL5OPT: '-Mx', LD_AUDIT: '/x/a.so', LD_PRELOAD: '/x/p.so', GLIBC_TUNABLES: 't', GCONV_PATH: '/x', GONE: undefined };
    const x64 = sandboxCommand(policy, '/bin/sh', ['-c', 'a b; c'], jobEnv, fakeHost());
    expect(x64?.file).toBe('/usr/bin/perl');
    expect(Object.keys(x64?.env ?? {}).every((key) => /^RELAY_SANDBOX_ENV_\d+$/.test(key))).toBe(true);
    expect(Object.values(x64?.env ?? {}).sort()).toEqual(['GCONV_PATH=/x', 'GLIBC_TUNABLES=t', 'LD_AUDIT=/x/a.so', 'LD_PRELOAD=/x/p.so', 'PATH=/bin', 'PERL5OPT=-Mx']);
    expect(x64?.args).toEqual(['-e', LANDLOCK_PL, '--', '157', ...homeComplement.flatMap((p) => ['r', p]), 'r', '/home/u/proj', 'w', '/home/u/work', '--', '/bin/sh', '-c', 'a b; c']);
    expect(sandboxCommand(policy, '/bin/sh', [], {}, fakeHost({ arch: 'arm64' }))?.args[3]).toBe('167');
  });
  it('returns null when the host cannot box', () => {
    expect(sandboxCommand(policy, 'x', [], {}, fakeHost({ landlockAbi: () => 1 }))).toBeNull();
    expect(sandboxCommand(policy, 'x', [], {}, fakeHost({ systemBinary: () => null }))).toBeNull();
    expect(sandboxCommand(policy, 'x', [], {}, fakeHost({ platform: 'win32' }))).toBeNull();
  });
  it('passes macOS paths as parameters and allows metadata after the protect denial', () => {
    const cmd = sandboxCommand({ protect: ['/Users/u; (allow default)'], read: [], write: ['/Users/u/w'] }, '/bin/ls', ['-l'], { PERL5OPT: '-Mx' }, fakeHost({ platform: 'darwin' }));
    expect(cmd?.file).toBe('/usr/bin/sandbox-exec');
    expect(cmd?.env).toEqual({ PERL5OPT: '-Mx' });
    expect(cmd?.args.slice(0, 4)).toEqual(['-D', 'P0=/Users/u; (allow default)', '-D', 'W0=/Users/u/w']);
    const profile = cmd?.args[cmd.args.indexOf('-p') + 1] ?? '';
    expect(profile).not.toContain('/Users');
    const order = ['(deny file-read* (subpath (param "P0")))', '(allow file-read-metadata)', '(allow file-read* file-write* (subpath (param "W0")))'].map((rule) => profile.indexOf(rule));
    expect(order.every((at) => at >= 0)).toBe(true);
    expect(order).toEqual([...order].sort((x, y) => x - y));
    expect(cmd?.args.slice(-2)).toEqual(['/bin/ls', '-l']);
  });
});

const perl = realSandboxHost.systemBinary('perl');
// A box cannot be stacked: inside a job's own box (RELAY_SANDBOX=1) the nested launch exits 126.
const live = process.env.RELAY_SANDBOX === '1' ? false : process.platform === 'linux'
  ? perl !== null && realSandboxHost.landlockAbi(perl) >= 2
  : process.platform === 'darwin' && realSandboxHost.systemBinary('sandbox-exec') !== null;

/** Runs with a finite timeout; SIGKILL because a child may ignore SIGTERM and spawnSync would wait on it. A spawn error or killed child fails the test. */
function runBounded(file: string, args: readonly string[], env: NodeJS.ProcessEnv): SpawnSyncReturns<string> {
  const out = spawnSync(file, [...args], { encoding: 'utf8', env, timeout: 30_000, killSignal: 'SIGKILL' });
  expect(out.error).toBeUndefined();
  expect(out.signal).toBeNull();
  return out;
}

function runBoxed(box: SandboxPolicy, file: string, args: readonly string[], env: NodeJS.ProcessEnv = process.env): SpawnSyncReturns<string> {
  const cmd = sandboxCommand(effectivePolicy(box), file, args, env);
  if (!cmd) throw new Error('no launcher');
  return runBounded(cmd.file, cmd.args, cmd.env);
}

// The scratch lives under Home, not a temp folder, because temp folders are always writable.
describe.skipIf(!live)('real box enforcement', () => {
  let scratch = '';
  beforeAll(() => { scratch = realpathSync(mkdtempSync(join(homedir(), '.relay-box-'))); });
  afterAll(() => rmSync(scratch, { recursive: true, force: true }));

  it('writes in write roots, hides protected files through nested roots and links, keeps read roots read-only, passes exit codes', () => {
    const box = join(scratch, 'box');
    const [work, ro, inner, lib] = [join(box, 'work'), join(box, 'ro'), join(box, 'inner'), join(scratch, 'lib')];
    for (const dir of [work, ro, inner, lib]) mkdirSync(dir, { recursive: true });
    writeFileSync(join(box, 'secret'), 's'); writeFileSync(join(ro, 'f'), 'r');
    symlinkSync(box, join(scratch, 'alias'));
    // A Perl module that would leave a marker in the protected folder if the launcher loaded it before confinement.
    const marker = join(box, 'marker');
    writeFileSync(join(lib, 'RelayMarker.pm'), `open(my $f, '>', ${JSON.stringify(marker)}) and print {$f} 'ran'; 1;\n`);
    const run = (script: string, env?: NodeJS.ProcessEnv) => runBoxed({ protect: [box, inner], read: [ro], write: [work] }, '/bin/sh', ['-c', script], env);

    expect(run(`echo hi > '${work}/o'`).status).toBe(0);
    expect(readFileSync(join(work, 'o'), 'utf8')).toBe('hi\n');
    expect(run(`cat '${box}/secret'`).status).not.toBe(0);
    expect(run(`cat '${scratch}/alias/secret'`).status).not.toBe(0);
    expect(run(`cat '${ro}/f'`).status).toBe(0);
    expect(run(`echo x > '${ro}/g'`).status).not.toBe(0);
    expect(existsSync(join(ro, 'g'))).toBe(false);
    expect(run(`cd '${work}' && pwd -P`).stdout.trim()).toBe(work);
    // Node's child pipes are sockets, which cannot be reopened, so stderr goes to a file reached through /proc/self/fd.
    expect(run(`exec 2>'${work}/err'; echo e > /dev/stderr`).status).toBe(0);
    expect(readFileSync(join(work, 'err'), 'utf8')).toBe('e\n');
    expect(run('exit 7').status).toBe(7);
    const perlEnv = run('printf %s "$PERL5OPT|$RELAY_SANDBOX_ENV_0"', { ...process.env, PERL5LIB: lib, PERL5OPT: '-MRelayMarker' });
    expect(perlEnv.stdout).toBe('-MRelayMarker|');
    expect(existsSync(marker)).toBe(false);
  });

  it('the machine probe runs its real check here, finds the box enforced and leaves no folder behind', async () => {
    const probes = () => readdirSync(scratch).filter((name) => name.startsWith('.relay-sandbox-probe-'));
    expect(await probeSandbox({ home: scratch })).toEqual(process.platform === 'darwin'
      ? { level: 'available', mechanism: 'seatbelt' }
      : expect.objectContaining({ level: 'available', mechanism: 'landlock' }));
    expect(probes()).toEqual([]);

    // The same check run with no box around it, so each protected operation really succeeds: neither may go unreported.
    const real = boundedRun();
    const unboxed = (before: (root: string) => void): BoxRun => async (file, args, env, timeoutMs) => {
      const job = args.lastIndexOf('/bin/sh');
      if (job < 0) return real(file, args, env, timeoutMs);
      before(String(args.at(-1)));
      return real('/bin/sh', args.slice(job + 1), { PATH: '/usr/bin:/bin' }, timeoutMs);
    };
    expect(await probeSandbox({ home: scratch, run: unboxed(() => undefined) }))
      .toEqual({ level: 'unavailable', problem: 'The safety box did not hide a protected folder from a job.' });
    // without the protected file to read, only the write into the protected folder is left to give the leak away
    expect(await probeSandbox({ home: scratch, run: unboxed((root) => rmSync(join(root, 'protected', 'secret'))) }))
      .toEqual({ level: 'unavailable', problem: 'The safety box let a job write into a protected folder.' });
    expect(probes()).toEqual([]);
  });

  // Each installed, signed-in tool must still read its sign-in from a swapped Home that only links its read-only sign-in
  // folders. Every run gets the same bare environment, so no credential or config-folder override (CODEX_HOME,
  // CLAUDE_CONFIG_DIR, API keys) can stand in for the folder table.
  const STATUS = {
    claude: { args: ['auth', 'status'], signedIn: /"loggedIn":\s*true/ },
    codex: { args: ['login', 'status'], signedIn: /Logged in/ },
    agy: { args: ['login', '--status'], signedIn: /Signed in as/ },
  } as const;
  const pathDirs = (process.env.PATH ?? '').split(delimiter).filter((dir) => isAbsolute(dir) && existsSync(dir));
  const bareEnv = (home: string): NodeJS.ProcessEnv => ({ PATH: pathDirs.join(delimiter), HOME: home });
  it.for(Object.keys(STATUS) as (keyof typeof STATUS)[])('%s reports signed in inside a box', { timeout: 90_000 }, (tool, { skip }) => {
    const { args, signedIn } = STATUS[tool];
    const binary = pathDirs.map((dir) => join(dir, tool)).find((path) => existsSync(path));
    if (!binary) return skip(`${tool} is not installed`);
    const isSignedIn = (out: SpawnSyncReturns<string>) => out.status === 0 && signedIn.test(out.stdout + out.stderr);
    if (!isSignedIn(runBounded(binary, args, bareEnv(homedir())))) return skip(`${tool} is not signed in outside the box`);

    const table = PROVIDER_HOME_ENTRIES[tool];
    const declared = ((process.platform === 'darwin' ? table.darwinEntries : undefined) ?? table.entries)
      .filter((entry) => existsSync(join(homedir(), entry)));
    // The tool's launcher shims look up node on PATH and run native files next to themselves.
    const read = [...declared.map((entry) => join(homedir(), entry)), ...pathDirs, dirname(dirname(realpathSync(binary)))];
    const boxed = (home: string) => runBoxed({ protect: [homedir()], read, write: [home] }, binary, args, bareEnv(home));

    const emptyHome = join(scratch, `empty-${tool}`);
    mkdirSync(emptyHome, { recursive: true });
    if (isSignedIn(boxed(emptyHome))) return skip(`${tool} signs in from a source outside its Home folders, so the folder table is not what is being proved`);

    const boxHome = join(scratch, `home-${tool}`);
    mkdirSync(boxHome, { recursive: true });
    for (const entry of declared) {
      mkdirSync(dirname(join(boxHome, entry)), { recursive: true });
      symlinkSync(join(homedir(), entry), join(boxHome, entry));
    }
    const out = boxed(boxHome);
    expect(out.status, out.stdout + out.stderr).toBe(0);
    expect(out.stdout + out.stderr).toMatch(signedIn);
  });
});
