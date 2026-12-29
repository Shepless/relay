// The job box's policy, environment and launch. Unit tests inject a host (no OS enforcement needed); one real-OS test
// proves native Git and the hidden folders under an enforced box where this machine supports one.
import { accessOf, concurrencyHints } from '@relay-v3/contract';
import { realSandboxHost, type SandboxHost } from '@relay-v3/storage/sandbox';
import { spawnSync } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { canEnforce } from './box.fixture';
import { boxTempRoot } from './job-box';
import { boxedLaunch, openBox, sweepBoxTemp, type BoxPlace, type BoxSite, type JobBox } from './box';

// no always-writable folders, so the temp dir the tests live in does not open everything
const POLICY_HOST: SandboxHost = { ...realSandboxHost, platform: 'win32', tmpdir: () => '/nonexistent-relay' };
// an enforcing host as far as launch building goes (nothing is run)
const ENFORCING: SandboxHost = { ...realSandboxHost, platform: 'linux', arch: 'x64', tmpdir: () => '/nonexistent-relay', systemBinary: () => '/usr/bin/perl', landlockAbi: () => 3 };

const dirs: string[] = [];
afterEach(() => {
  vi.unstubAllEnvs();
  dirs.splice(0).forEach((d) => rmSync(d, { recursive: true, force: true }));
});

interface Fixture { base: string; site: BoxSite; common: string; wt: string; work: string }
function fixture(under = tmpdir()): Fixture {
  const base = realpathSync(mkdtempSync(join(under, 'relay-box-')));
  dirs.push(base);
  const make = (...parts: string[]) => { const p = join(base, ...parts); mkdirSync(p, { recursive: true }); return p; };
  const data = make('data');
  const common = make('repo', '.git');
  make('repo', '.git', 'objects'); make('repo', '.git', 'refs', 'heads'); make('repo', '.git', 'logs');
  const wt = make('repo', '.git', 'worktrees', 'w1');
  const work = make('work');
  const site: BoxSite = {
    homeDir: join(data, 'home'), tempRoot: join(data, 'tmp'), gitConfigPath: join(data, 'state', 'gitconfig'),
    gitIdentity: { name: 'Owner "O"', email: 'o@example.test' },
    realHome: make('home'), dataRoot: data, secretRoots: [join(data, 'global.db'), join(data, 'secrets')], sessionRoot: join(data, 'runtime'),
    protect: [make('other')], read: [make('tools')], projectRecords: [make('data', 'records'), make('data', 'uploads')], hostEnv: {},
  };
  return { base, site, common, wt, work };
}
const build = (f: Fixture, over: Partial<BoxPlace> = {}): BoxPlace =>
  ({ workDir: f.work, writable: true, git: { commonDir: f.common, worktreeDir: f.wt, branch: 'relay/s1/r1' }, ...over });
function open(f: Fixture, place: BoxPlace, host = POLICY_HOST): JobBox {
  const box = openBox(f.site, place, host);
  if (!box.boxed) throw new Error(box.reason);
  return box;
}

describe('policy', () => {
  test('a build job writes its worktree, scratch Home and own branch folder only; the rest stays hidden or read-only', () => {
    const f = fixture();
    writeFileSync(join(f.work, '.git'), 'gitdir: /etc'); // a decoy the job could rewrite: never read
    const { policy: p } = open(f, build(f));
    const at = (path: string) => accessOf(p, path);
    expect([f.work, f.site.homeDir, join(f.common, 'objects'), f.wt, join(f.common, 'refs/heads/relay/s1'), join(f.common, 'logs/refs/heads/relay/s1')].map((x) => at(`${x}/x`))).toEqual(Array(6).fill('write'));
    expect([join(f.common, 'config'), join(f.common, 'hooks/pre-commit'), join(f.common, 'refs/heads/main'), join(f.common, 'refs/heads/relay/s2/r'), join(f.common, 'refs/heads/relay/x'), join(f.base, 'tools/x')].map(at))
      .toEqual(['read', 'read', 'read', 'read', 'read', 'read']);
    expect([join(f.site.realHome, '.ssh/id_ed25519'), join(f.site.realHome, '.aws/credentials'), join(f.site.dataRoot, 'global.db'), join(f.site.dataRoot, 'records/a.md'), join(f.base, 'other/x')].map(at))
      .toEqual(['none', 'none', 'none', 'none', 'none']);
    expect(at('/etc/passwd')).toBe('read');
    expect(p.write).not.toContain('/etc');
  });

  test('read-only and staging jobs get Git read-only with no folder made, on main or a detached HEAD', () => {
    const f = fixture();
    for (const git of [{ ...build(f).git!, branch: 'main' }, { ...build(f).git!, branch: null }]) {
      for (const place of [{ workDir: f.work, writable: false, git }, { workDir: f.work, writable: true, stagingDir: join(f.base, 'stage'), git }]) {
        mkdirSync(join(f.base, 'stage'), { recursive: true });
        const { policy: p } = open(f, place);
        expect([f.common, f.wt].map((x) => accessOf(p, `${x}/x`))).toEqual(['read', 'read']);
        expect(accessOf(p, `${f.work}/x`)).toBe('read');
        expect(accessOf(p, `${place.stagingDir}/x`)).toBe(place.stagingDir === undefined ? 'read' : 'write');
      }
    }
    expect(existsSync(join(f.common, 'refs/heads/relay'))).toBe(false);
  });

  test('only a slice-scoped 3-segment branch gets branch folders; a milestone branch gets none', () => {
    const f = fixture();
    open(f, build(f, { git: { commonDir: f.common, worktreeDir: f.wt, branch: 'relay/milestone-m1' } }));
    open(f, build(f, { git: { commonDir: f.common, worktreeDir: f.wt, branch: 'relay/../x/y' } }));
    expect(existsSync(join(f.common, 'refs/heads/relay'))).toBe(false);
  });

  test('an unknown AI tool opens no box and touches no disk', () => {
    const f = fixture();
    const result = openBox(f.site, build(f, { provider: 'copilot' }), POLICY_HOST);
    expect(result).toMatchObject({ boxed: false, reason: expect.stringContaining('copilot') });
    expect([f.site.homeDir, f.site.tempRoot, f.site.gitConfigPath].map(existsSync)).toEqual([false, false, false]);
  });

  test('an AI step reads its project records and program and writes its own sign-in; a check gets none of them', () => {
    const f = fixture();
    mkdirSync(join(f.site.realHome, '.local/bin'), { recursive: true });
    writeFileSync(join(f.site.realHome, '.local/bin/agy'), '#!/bin/sh\n');
    mkdirSync(join(f.site.realHome, '.gemini')); mkdirSync(join(f.site.realHome, '.config/antigravity'), { recursive: true });
    const exe = join(f.site.realHome, '.local/bin/agy');
    const box = open(f, build(f, { provider: 'agy', executable: exe }));
    expect([`${f.site.projectRecords[0]}/a.md`, `${f.site.projectRecords[1]}/b.png`, exe, join(f.site.realHome, '.gemini/x'), join(f.site.realHome, '.config/antigravity/x')].map((x) => accessOf(box.policy, x)))
      .toEqual(['read', 'read', 'read', 'write', 'write']);
    expect(box.links.map(([, link]) => link)).toEqual([join(f.site.homeDir, '.gemini'), join(f.site.homeDir, '.config/antigravity')]);
    const check = open(f, build(f));
    expect(accessOf(check.policy, `${f.site.projectRecords[0]}/a.md`)).toBe('none');
    const own = join(f.site.realHome, '.claude/local/claude');
    const local = join(f.work, 'bin/claude');
    for (const executable of [own, local]) {
      mkdirSync(join(executable, '..'), { recursive: true });
      writeFileSync(executable, '#!/bin/sh\n', { mode: 0o755 });
    }
    const start = (executable: string) => {
      const job = open(f, build(f, { provider: 'claude', executable }));
      boxedLaunch(job, { file: executable, args: [], env: {}, cwd: f.work }, ENFORCING);
      return accessOf(job.policy, executable);
    };
    expect(() => start(own)).toThrow(/cannot keep .*local.*claude.*writable/);
    expect(start(local)).toBe('write');
  });

  test('a sign-in override is read from trusted env only, granted without a link, and refused around Home, Relay storage or another tool', () => {
    const f = fixture();
    const own = join(f.base, 'claude-cfg'); mkdirSync(own);
    mkdirSync(join(f.site.realHome, '.claude'));
    const site = { ...f.site, hostEnv: { CLAUDE_CONFIG_DIR: own } };
    for (const ok of [openBox(site, build(f, { provider: 'claude' }), POLICY_HOST) as JobBox, open(f, build(f, { provider: 'claude', subscriptionEnv: { CLAUDE_CONFIG_DIR: own } }))]) {
      expect([accessOf(ok.policy, `${own}/x`), ok.env.CLAUDE_CONFIG_DIR, ok.links]).toEqual(['write', own, []]);
    }
    // back on the default sign-in, the next launch links the default folder again
    expect(open(f, build(f, { provider: 'claude' })).links).toEqual([[join(f.site.realHome, '.claude'), join(f.site.homeDir, '.claude')]]);
    const codexHome = join(f.base, 'codex-work'); // another tool's configured sign-in
    const withCodex = { ...site, hostEnv: { ...site.hostEnv, CODEX_HOME: codexHome } };
    for (const bad of [join(f.site.dataRoot, 'secrets'), join(f.site.realHome, '.codex'), join(f.site.realHome, '.ssh'), join(f.site.realHome, '.config/gh'), codexHome, f.site.realHome, f.base, '/']) {
      mkdirSync(bad, { recursive: true });
      const box = openBox(withCodex, build(f, { provider: 'claude', subscriptionEnv: { CLAUDE_CONFIG_DIR: bad } }), POLICY_HOST) as JobBox;
      expect(box.env.CLAUDE_CONFIG_DIR, bad).toBeUndefined();
      expect([accessOf(box.policy, join(f.site.realHome, '.ssh/id')), accessOf(box.policy, join(f.site.dataRoot, 'global.db'))], bad).toEqual(['none', 'none']);
    }
  });

  test('a default sign-in folder that links into Relay storage, a credential folder or another tool is neither granted nor linked', () => {
    const f = fixture();
    mkdirSync(join(f.site.dataRoot, 'secrets'));
    mkdirSync(join(f.site.realHome, '.codex'));
    const cloud = join(f.base, 'cloud');
    mkdirSync(cloud);
    symlinkSync(cloud, join(f.site.realHome, '.aws'));
    const codexHome = join(f.base, 'codex-work');
    mkdirSync(codexHome);
    symlinkSync(join(f.site.dataRoot, 'secrets'), join(f.site.realHome, '.gemini'));
    symlinkSync(join(f.site.realHome, '.aws'), join(f.site.realHome, '.config'));
    const site = { ...f.site, hostEnv: { CODEX_HOME: codexHome } };
    const check = open({ ...f, site }, build(f));
    expect([cloud, codexHome].map((path) => accessOf(check.policy, path))).toEqual(['none', 'none']);
    const codex = open({ ...f, site }, build(f, { provider: 'codex' }));
    expect(accessOf(codex.policy, codexHome)).toBe('write');
    expect(() => boxedLaunch(codex, { file: 'sh', args: [], env: {}, cwd: f.work }, ENFORCING)).not.toThrow();
    for (const [target, provider] of [[join(f.site.realHome, '.codex'), 'claude'], [codexHome, 'claude'], [join(f.site.realHome, '.aws'), 'claude'], [null, 'agy']] as const) {
      rmSync(join(f.site.realHome, '.claude'), { force: true });
      if (target !== null) symlinkSync(target, join(f.site.realHome, '.claude'));
      const box = openBox(site, build(f, { provider }), POLICY_HOST) as JobBox;
      expect(box.links, provider).toEqual([]);
      const denied = [join(f.site.dataRoot, 'secrets/k'), join(f.site.realHome, '.codex/auth.json'), join(cloud, 'credentials'), join(codexHome, 'auth.json')];
      expect(denied.map((x) => accessOf(box.policy, x)), String(target)).toEqual(['none', 'none', 'none', 'none']);
    }
  });

  test('extra grants are refused around or inside the databases and secrets, hidden folders, and what must stay read-only', () => {
    const f = fixture();
    expect(() => openBox(f.site, build(f, { extraWrite: [join(f.site.dataRoot, 'secrets', 'k')] }), POLICY_HOST)).toThrow(/databases or secrets/);
    expect(() => openBox(f.site, build(f, { extraRead: [f.site.dataRoot] }), POLICY_HOST)).toThrow(/databases or secrets/);
    expect(() => openBox(f.site, build(f, { extraRead: ['rel'] }), POLICY_HOST)).toThrow(/relative/);
    mkdirSync(join(f.common, 'hooks'));
    const refused = [
      { extraRead: [f.site.realHome] }, { extraRead: [join(f.site.realHome, '.ssh')] }, { extraRead: [join(f.base, 'other')] }, { extraRead: [f.base] },
      { extraRead: [f.site.sessionRoot] }, { extraWrite: [f.site.projectRecords[0]!] }, { extraWrite: [f.site.gitConfigPath] }, { extraWrite: [join(f.common, 'hooks')] }, { extraWrite: [join(f.common, 'config')] },
    ];
    for (const extra of refused) {
      expect(() => openBox(f.site, build(f, extra), POLICY_HOST), JSON.stringify(extra)).toThrow(/safety box refused/);
    }
    expect(existsSync(f.site.tempRoot)).toBe(false); // refused before any folder is made
    const session = join(f.site.sessionRoot, 's1');
    const siblingSession = join(f.site.sessionRoot, 's2');
    mkdirSync(siblingSession, { recursive: true });
    const recipe = join(f.base, 'recipe-cache');
    mkdirSync(join(session, 'out'), { recursive: true });
    mkdirSync(recipe);
    const redirected = join(session, 'redirected');
    symlinkSync(siblingSession, redirected);
    // the default layout keeps the data root inside Home: the own session is still granted, the rest of Home is not
    for (const site of [f.site, { ...f.site, realHome: f.base }]) {
      const sessionDirs = [session];
      for (const extra of [{ extraRead: [session] }, { sessionDirs, extraRead: [siblingSession] }, { sessionDirs, extraWrite: [siblingSession] }, { sessionDirs, extraRead: [redirected] }]) {
        expect(() => openBox(site, build(f, extra), POLICY_HOST)).toThrow(/safety box refused/);
      }
      const box = openBox(site, build(f, { sessionDirs, extraRead: [session], extraWrite: [join(session, 'out')] }), POLICY_HOST) as JobBox;
      expect([accessOf(box.policy, `${session}/recipe`), accessOf(box.policy, `${session}/out/x`)]).toEqual(['read', 'write']);
      const sibling = join(site.dataRoot, 'project-2', 'runtime', 's1');
      mkdirSync(sibling, { recursive: true });
      expect(() => openBox(site, build(f, { sessionDirs, extraRead: [sibling] }), POLICY_HOST)).toThrow(/safety box refused/);
    }
    expect(accessOf(open(f, build(f, { extraWrite: [recipe] })).policy, `${recipe}/x`)).toBe('write');
    expect(() => openBox({ ...f.site, realHome: f.base }, build(f, { extraWrite: [recipe] }), POLICY_HOST)).toThrow(/safety box refused/);
  });

  test('a listed secret stays hidden wherever it really lives, and one under a writable temp folder refuses the launch', () => {
    const f = fixture();
    const shared = join(f.base, 'shared-tmp');
    mkdirSync(join(shared, 'secrets'), { recursive: true });
    symlinkSync(join(shared, 'secrets'), join(f.site.dataRoot, 'secrets'));
    expect(accessOf(open(f, build(f)).policy, join(shared, 'secrets/k'))).toBe('none');
    const box = open(f, build(f), { ...POLICY_HOST, tmpdir: () => shared });
    const records = open({ ...f, site: { ...f.site, projectRecords: [shared] } }, build(f, { provider: 'claude' }));
    expect(() => boxedLaunch(records, { file: 'sh', args: [], env: {}, cwd: f.work }, ENFORCING)).toThrow(/cannot keep .*secrets/);
    expect(() => boxedLaunch(box, { file: 'sh', args: [], env: { PATH: '/usr/bin:/bin' }, cwd: f.work }, ENFORCING)).toThrow(/cannot keep .*secrets/);
  });

  test('an enforced launch is refused when a writable temp folder holds protected or read-only folders', () => {
    const f = fixture();
    const host = { ...ENFORCING, tmpdir: () => f.base }; // a host TMPDIR around Relay's data and the checkout
    const box = open(f, build(f), host);
    expect(() => boxedLaunch(box, { file: 'sh', args: [], env: { PATH: '/usr/bin:/bin' }, cwd: f.work }, host)).toThrow(/The safety box cannot keep .* out of reach/);
    expect(boxedLaunch(box, { file: 'sh', args: [], env: {}, cwd: f.work }, { ...host, platform: 'win32' }).file).toBe('sh');
  });
});

describe('environment and cleanup', () => {
  test('scratch Home, a unique temp folder and Relay\'s own gitconfig; temp removal is idempotent and never throws', () => {
    const f = fixture();
    const [a, b] = [open(f, build(f)), open(f, build(f))];
    expect(a.env.HOME).toBe(f.site.homeDir);
    expect(a.env.XDG_CACHE_HOME).toBe(join(f.site.homeDir, '.cache'));
    expect(a.env.TMPDIR).not.toBe(b.env.TMPDIR);
    expect(a.env.GIT_CONFIG_GLOBAL).toBe(f.site.gitConfigPath);
    expect(accessOf(a.policy, f.site.gitConfigPath)).toBe('read');
    expect(readFileSync(f.site.gitConfigPath, 'utf8')).toBe('[safe]\n\tdirectory = *\n[user]\n\tname = "Owner \\"O\\""\n\temail = "o@example.test"\n');
    a.release();
    rmSync(b.env.TMPDIR!, { recursive: true });
    expect(() => { a.release(); b.release(); }).not.toThrow();
    expect(existsSync(a.env.TMPDIR!)).toBe(false);
    open(f, build(f));
    sweepBoxTemp(f.site.tempRoot);
    expect(readdirSync(f.site.tempRoot)).toEqual([]);
    expect(() => sweepBoxTemp(join(f.base, 'nowhere'))).not.toThrow();
  });
});

describe('boxedLaunch', () => {
  test('a host that cannot enforce gets the launch back untouched, quoted interpreter arguments included', () => {
    const f = fixture();
    const box = open(f, build(f));
    const env = { PATH: '/bin', AWS_SECRET_ACCESS_KEY: 'k', SSH_AUTH_SOCK: '/s', HOME: '/home/real' };
    const launch = { file: 'node', args: ['-e', 'a b "c d"', '--', '#!/usr/bin/env -S x'], env, cwd: f.work };
    const out = boxedLaunch(box, launch, { ...POLICY_HOST, platform: 'win32' });
    expect(out).toEqual({ file: 'node', args: launch.args, env });
    expect(out.env).toBe(env);
    const changing = { ...ENFORCING, landlockAbi: vi.fn(() => 0).mockReturnValueOnce(3) };
    expect(boxedLaunch(box, launch, changing).file).toBe('/usr/bin/perl');
    expect(boxedLaunch(box, launch, changing)).toEqual(out);
    const file = join(f.site.realHome, 'hidden');
    expect(boxedLaunch(box, { ...launch, file }, changing)).toEqual({ ...out, file });
  });

  test('an enforced launch keeps safe and authorized variables and drops ambient credentials, sockets and proxy passwords', () => {
    const f = fixture();
    vi.stubEnv('AWS_SECRET_ACCESS_KEY', 'aws');
    vi.stubEnv('RELAY_ACCESS_TOKEN', 'tok');
    vi.stubEnv('DATABASE_URL', 'postgres://u:p@h/db');
    vi.stubEnv('HTTPS_PROXY', 'http://user:pw@proxy:8080');
    vi.stubEnv('http_proxy', 'http://proxy:8080');
    vi.stubEnv('ALL_PROXY', 'user:pw@proxy:1080');
    vi.stubEnv('RELAY_DATABASE_URL', 'postgres://relay');
    vi.stubEnv('RELAY_TOOLS', '/tools');
    vi.stubEnv('SSH_AUTH_SOCK', '/agent');
    vi.stubEnv('LANG', 'C.UTF-8');
    vi.stubEnv('MAKEFLAGS', 'DEPLOY_TOKEN=mk -j8');
    vi.stubEnv('VITEST_MAX_WORKERS', '2'); // inherited, and equal to the cap the wrapper sets
    const box = open(f, build(f));
    const env = { ...process.env, MY_PROJECT_TOKEN: 'p', PATH: process.env.PATH, NODE_ENV: 'test' };
    const wrap = vi.fn((file: string, args: readonly string[], seen: NodeJS.ProcessEnv) => ({ file, args, env: { ...seen, ...concurrencyHints(2, undefined, seen) } }));
    const out = boxedLaunch(box, { file: process.execPath, args: ['-v'], env, cwd: f.work, authorized: { MY_PROJECT_TOKEN: 'p', NODE_ENV: 'test' }, wrap }, ENFORCING);
    expect(out.file).toBe('/usr/bin/perl');
    expect(wrap).toHaveBeenCalledOnce();
    const job = Object.fromEntries(Object.entries(out.env).filter(([k]) => k.startsWith('RELAY_SANDBOX_ENV_')).map(([, v]) => v!.split(/=(.*)/s).slice(0, 2)));
    expect(job).toMatchObject({ MY_PROJECT_TOKEN: 'p', LANG: 'C.UTF-8', http_proxy: 'http://proxy:8080', RELAY_TOOLS: '/tools', RELAY_SANDBOX: '1', HOME: f.site.homeDir, TMPDIR: box.env.TMPDIR, MAKEFLAGS: '-j2', VITEST_MAX_WORKERS: '2' });
    for (const gone of ['AWS_SECRET_ACCESS_KEY', 'RELAY_ACCESS_TOKEN', 'RELAY_DATABASE_URL', 'DATABASE_URL', 'HTTPS_PROXY', 'ALL_PROXY', 'SSH_AUTH_SOCK']) expect(job).not.toHaveProperty(gone);
  });

  test('an enforced launch of a program in a hidden folder is refused, relative commands resolved against cwd', () => {
    const f = fixture();
    const hidden = join(f.site.realHome, 'bin');
    mkdirSync(hidden);
    writeFileSync(join(hidden, 'tool'), '#!/bin/sh\n', { mode: 0o755 });
    writeFileSync(join(f.work, 'run'), `#!${join(hidden, 'tool')}\n`, { mode: 0o755 });
    const box = open(f, build(f));
    const launch = (file: string) => () => boxedLaunch(box, { file, args: [], env: { PATH: '/usr/bin' }, cwd: f.work }, ENFORCING);
    expect(launch(join(hidden, 'tool'))).toThrow(/hides/);
    expect(launch('./run')).toThrow(/hides/);
    expect(launch('sh')).not.toThrow();
    // the child's own lookup: relative PATH entries from its cwd, skipping non-executables; a FIFO is never opened
    mkdirSync(join(f.work, 'rel'));
    writeFileSync(join(f.work, 'rel', 'run'), `#!${join(hidden, 'tool')}\n`, { mode: 0o755 });
    writeFileSync(join(hidden, 'sh'), '', { mode: 0o644 });
    const withPath = (file: string, path: string) => () => boxedLaunch(box, { file, args: [], env: { PATH: path }, cwd: f.work }, ENFORCING);
    expect(withPath('run', 'rel:/usr/bin')).toThrow(/hides/);
    expect(withPath('sh', `${hidden}:/usr/bin:/bin`)).not.toThrow();
    // an empty PATH entry is cwd: a visible program there wins over a hidden one of the same name later on PATH
    writeFileSync(join(f.work, 'tool'), '#!/bin/sh\n', { mode: 0o755 });
    expect(withPath('tool', `:${hidden}`)).not.toThrow();
    expect(withPath('tool', `${hidden}:`)).toThrow(/hides/);
    spawnSync('mkfifo', [join(f.work, 'pipe')]);
    expect(withPath('./pipe', '/usr/bin')).not.toThrow();
    expect(() => boxedLaunch(box, { file: join(hidden, 'tool'), args: [], env: {}, cwd: f.work }, { ...ENFORCING, platform: 'win32' })).not.toThrow();
  });
});

// Real OS enforcement, in the user's Home (outside /tmp, which a box always leaves open); skipped where none is available.
const real = canEnforce() && !homedir().startsWith(tmpdir()) ? homedir() : null;
describe.skipIf(real === null)('inside a real OS box', () => {
  let f: Fixture;
  const git = (cwd: string, ...args: string[]) => spawnSync('git', ['-c', 'init.defaultBranch=main', ...args], { cwd, encoding: 'utf8', env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null', GIT_AUTHOR_NAME: 'T', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 'T', GIT_COMMITTER_EMAIL: 't@t' } });
  beforeEach(() => {
    f = fixture(real!);
    const repo = join(f.base, 'repo');
    rmSync(repo, { recursive: true });
    mkdirSync(repo);
    git(repo, 'init', '-q'); git(repo, 'commit', '-q', '--allow-empty', '-m', 'base');
    rmSync(f.work, { recursive: true });
    git(repo, 'worktree', 'add', '-q', '-b', 'relay/s1/r1', f.work);
    writeFileSync(join(f.site.realHome, 'secret'), 's');
    mkdirSync(join(f.site.realHome, '.ssh'));
    writeFileSync(join(f.site.realHome, '.ssh', 'id_ed25519'), 'k');
    writeFileSync(join(f.site.dataRoot, 'global.db'), 'db');
  });

  function run(script: string, over: Partial<BoxPlace> = {}) {
    const common = join(f.base, 'repo', '.git');
    const place = build(f, { git: { commonDir: common, worktreeDir: join(common, 'worktrees', readdirSync(join(common, 'worktrees'))[0]!), branch: 'relay/s1/r1' }, ...over });
    const box = openBox(f.site, place) as JobBox;
    const out = boxedLaunch(box, { file: 'sh', args: ['-c', script], env: { PATH: process.env.PATH }, cwd: f.work });
    const result = spawnSync(out.file, [...out.args], { cwd: f.work, env: out.env, encoding: 'utf8' });
    box.release();
    return result;
  }

  test('hides Home and Relay data, and native Git commits to its own branch only, in a worktree and a nested repo', () => {
    const hidden = run(`cat "${join(f.site.realHome, 'secret')}"; cat "${join(f.site.dataRoot, 'global.db')}"; ls "${join(f.site.realHome, '.ssh')}"`);
    expect(hidden.stdout).toBe('');
    expect(hidden.status).not.toBe(0);
    // Landlock says EACCES, Seatbelt EPERM
    expect(hidden.stderr).toMatch(/(?:denied|not permitted)/i);
    const script = [
      'echo x > f && git add f && git commit -qm t && git rev-parse --abbrev-ref HEAD',
      'git init -q -b main nested && git -C nested commit -q --allow-empty -m n && git -C nested rev-parse --abbrev-ref HEAD',
      'git update-ref refs/heads/main HEAD 2>/dev/null && echo MOVED-MAIN',
      'git config user.x y 2>/dev/null && echo CONFIGURED',
      'echo > "$(git rev-parse --git-common-dir)/hooks/pre-commit" 2>/dev/null && echo HOOKED',
    ].join('; ');
    const result = run(script);
    expect(result.stdout.trim().split('\n')).toEqual(['relay/s1/r1', 'main']);
    expect(git(join(f.base, 'repo'), 'rev-parse', 'refs/heads/main').stdout).not.toBe(git(f.work, 'rev-parse', 'HEAD').stdout);
    expect(lstatSync(join(f.work, 'nested')).isDirectory()).toBe(true);
  });

  test('writes Home, its cache and the job temp folder, but not the read-only tools folder, and cannot read the protected sibling folder', () => {
    writeFileSync(join(f.base, 'other', 'note'), 'n');
    const result = run([
      'echo a > "$HOME/w" && echo HOME-OK',
      'mkdir -p "$XDG_CACHE_HOME" && echo a > "$XDG_CACHE_HOME/w" && echo CACHE-OK',
      'echo a > "$TMPDIR/w" && echo TMP-OK',
      `echo a > "${join(f.base, 'tools', 'w')}" 2>/dev/null && echo TOOLS-WRITTEN`,
      `cat "${join(f.base, 'other', 'note')}" 2>/dev/null && echo OTHER-READ`,
    ].join('; '));
    expect(result.stdout.trim().split('\n')).toEqual(['HOME-OK', 'CACHE-OK', 'TMP-OK']);
  });
});

describe('nested safety-box handling', () => {
  test('the job temp root stays short enough for a 50-byte Unix socket suffix, and a nested box is never enforced', () => {
    // Linux's own temp folder, not this host's (a Mac's or an outer box's is longer)
    vi.stubEnv('TMPDIR', '/tmp');
    vi.stubEnv('TMP', undefined);
    vi.stubEnv('TEMP', undefined);
    const jobTmp = join(boxTempRoot('/data/projects/p1'), 'job-AbCdEf');
    expect(Buffer.byteLength(jobTmp) + 1 + 50).toBeLessThan(107);
    vi.stubEnv('RELAY_SANDBOX', '1');
    expect(canEnforce()).toBe(false);
    vi.unstubAllEnvs();
  });
});
