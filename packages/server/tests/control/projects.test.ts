import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync, chmodSync, readdirSync, readFileSync } from 'node:fs';
import { tmpdir, homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { RPC_CATALOG } from '@relay-v3/contract';
import { openProjectDatabase, readOnboarding } from '@relay-v3/storage';
import { afterEach, beforeAll, expect, test, describe, beforeEach, vi } from 'vitest';
import { projectDataDir } from '../../src/http/layout';
import { addProjectHandlers } from '../../src/control/add-project';
import { controlStore } from './fixture';
import { stagedClones } from '../../src/control/staged-clones';
import { expandHome, inspectFolder } from '../../src/control/folder-inspect';
import { cloneRepository, checkRepository, listFolder } from '../../src/control/projects';
import { serve } from '../http/fixture';
import { projectIconRoutes, publicProjectIcon } from '../../src/http/project-icon';
import { systemViews } from '../../src/ws/system-views';
import { projectIconFile, projectIconHandlers } from '../../src/control/project-icon';

describe('add-project', () => {
  let dir = '';
  const restored: (() => void)[] = [];
  afterEach(() => {
    restored.splice(0).forEach((restore) => restore());
    rmSync(dir, { recursive: true, force: true });
  });

  const commit = (root: string, ...args: string[]) => execFileSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', ...args], { cwd: root });

  let starter: string;
  beforeAll(() => {
    starter = mkdtempSync(join(tmpdir(), 'add-project-starter-'));
    execFileSync('git', ['init', '--quiet', '-b', 'main', starter]);
    commit(starter, 'commit', '--quiet', '--allow-empty', '-m', 'initial');
    return () => rmSync(starter, { recursive: true, force: true });
  });

  function repo(name: string, files: Record<string, string> = {}, tracked: string[] = []): string {
    const root = join(dir, name);
    cpSync(starter, root, { recursive: true });
    for (const [file, text] of Object.entries(files)) {
      mkdirSync(dirname(join(root, file)), { recursive: true });
      writeFileSync(join(root, file), text);
    }
    if (tracked.length > 0) {
      commit(root, 'add', ...tracked);
      commit(root, 'commit', '--quiet', '-m', 'x');
    }
    return root;
  }

  function setup() {
    dir = realpathSync(mkdtempSync(join(tmpdir(), 'add-project-')));
    const home = join(dir, 'home');
    mkdirSync(home);
    const store = controlStore({ now: 0 });
    return { store, home, handlers: addProjectHandlers({ store, home, projectsDir: join(dir, 'projects') }) };
  }

  /** Clones of `https://example.test/o/r.git` come from a local repository. */
  function origin(files: Record<string, string> = {}): string {
    const root = repo('origin', files, Object.keys(files));
    const saved = { ...process.env };
    Object.assign(process.env, { GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: `url.${root}.insteadOf`, GIT_CONFIG_VALUE_0: 'https://example.test/o/r.git' });
    restored.push(() => { process.env = saved; });
    return root;
  }
  const URL_ = 'https://example.test/o/r.git';

  test('inspect reports branches, gitignored .env files and legacy .relay/ without instruction files, and list flags added and legacy repositories', async () => {
    const { handlers } = setup();
    const root = repo('shop', {
      '.gitignore': '.env\n.env.local\n', '.env': 'A=1', '.env.production': 'NOT=ignored', '.env.example': 'A=', 'apps/web/.env.local': 'B=1', 'apps/web/package.json': '{"scripts":{"test":"x"}}', 'api/.env.test': 'C=1',
      'CLAUDE.md': '# rules', '.relay/rules.md': 'old', '.relay/knowledge/a.md': 'k',
    }, ['api/.env.test']);
    commit(root, 'branch', 'dev');
    expect((await handlers['global.projects.browse']({ op: 'inspect', path: root })).inspection).toStrictEqual({
      path: root, name: 'shop', branch: 'main', branches: ['dev', 'main'], branchTotal: 2, envFiles: ['.env', 'apps/web/.env.local'], envFileTotal: 2,
      legacyRelay: { releaseFile: false, knowledgeCount: 1, files: ['knowledge/a.md'] },
    });
    await handlers['global.projects.add']({ op: 'folder', path: root });
    const listed = await handlers['global.projects.browse']({ op: 'list', path: dir });
    expect(listed.entries.find((entry) => entry.name === 'shop')).toMatchObject({ isGitRepo: true, alreadyAdded: true, hasLegacyRelay: true });
    expect(await handlers['global.projects.browse']({ op: 'list', path: root })).toMatchObject({ alreadyAdded: true, hasLegacyRelay: true });
  });

  test('inspecting and adding run nothing from the repository and name the project by its folder', async () => {
    const { store, handlers } = setup();
    const ran = join(dir, 'ran');
    const root = repo('ios', { 'package.json': `{"name":"other","scripts":{"test":"touch '${ran}'"}}`, 'setup.sh': `touch '${ran}'`, 'relay.environment.json': JSON.stringify({ version: 1, os: ['darwin'], setup: 'setup.sh' }) });
    const found = (await handlers['global.projects.browse']({ op: 'inspect', path: root })).inspection;
    expect(found).toMatchObject({ name: 'ios' });
    expect(found).not.toHaveProperty('detectedChecks');
    expect(found).not.toHaveProperty('environment');
    await handlers['global.projects.add']({ op: 'folder', path: root });
    expect(store.projects.list().map((project) => project.name)).toContain('ios');
    expect(existsSync(ran)).toBe(false);
  });

  test('add expands ~ and writes the reviewed setup into the new project before answering', async () => {
    const { handlers, home, store } = setup();
    const saved = process.env['HOME'];
    restored.push(() => { process.env['HOME'] = saved; });
    process.env['HOME'] = dir;
    const root = repo('shop', { '.gitignore': '.env\n', '.env': 'A=1', '.env.local': 'NOT=ignored', 'AGENTS.md': 'Be plain.', 'web/x': '', '.relay/release.json': '{}' });
    writeFileSync(join(dir, 'secret'), 's');
    symlinkSync(join(dir, 'secret'), join(root, 'CLAUDE.md'));
    const { projectId } = await handlers['global.projects.add']({
      op: 'folder', path: '~/shop',
      setup: { targetBranch: 'main', copyEnvFiles: true, legacyRelayMode: 'modernize', enableArchitecture: true, startOnboarding: true },
    });
    const conn = openProjectDatabase(join(projectDataDir(home, projectId as string), 'project.db'));
    try {
      expect(conn.db.prepare('SELECT target_branch AS branch, architecture_enabled AS arch FROM project_settings').get()).toEqual({ branch: 'main', arch: 1 });
      expect(conn.db.prepare("SELECT 1 FROM standing_consents WHERE key = 'setup:rules'").get()).toBeUndefined();
      expect(conn.db.prepare('SELECT local_files_json AS files, legacy_setup AS legacy FROM project_settings').get()).toEqual({ files: '[".env"]', legacy: 'imported' });
      expect(readOnboarding(conn)).toMatchObject({ mode: 'paused', state: { legacyChoice: 'modernize', startOnboarding: true } });
    } finally {
      conn.db.close();
    }
    expect(store.projects.get(projectId as string)).toMatchObject({ path: root, summary: { architectureEnabled: true } });
  });

  test('a setup the repository refuses adds nothing', async () => {
    const { handlers, store } = setup();
    const root = repo('shop');
    const before = store.projects.count();
    const input = { op: 'folder' as const, path: root };
    expect(() => RPC_CATALOG['global.projects.add'].input.parse({ ...input, setup: { importAiDoc: 'CLAUDE.md' } })).toThrow('$.setup.importAiDoc: unknown key');
    await expect(handlers['global.projects.add']({ ...input, setup: { targetBranch: 'nope' } })).rejects.toThrow('no local branch');
    expect(store.projects.count()).toBe(before);
  });

  test('past the branch list\'s cap the checked-out branch is still listed, and any local branch can be the target', async () => {
    const { handlers } = setup();
    const root = repo('busy');
    const head = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim();
    const refs = [...Array.from({ length: 201 }, (_, i) => `feature/${i}`), 'zeta'].map((name) => `create refs/heads/${name} ${head}\n`).join('');
    execFileSync('git', ['update-ref', '--stdin'], { cwd: root, input: refs });
    const { inspection } = await handlers['global.projects.browse']({ op: 'inspect', path: root });
    expect(inspection?.branches).toHaveLength(200);
    expect(inspection?.branches).toContain('main');
    expect(inspection?.branches).not.toContain('zeta');
    expect((await handlers['global.projects.add']({ op: 'folder', path: root, setup: { targetBranch: 'zeta' } })).projectId).not.toBeNull();
  });

  test('inspecting a repository never runs its own fsmonitor command', async () => {
    const { handlers } = setup();
    const root = repo('trap', { '.gitignore': '.env\n', '.env': 'A=1' });
    const ran = join(dir, 'ran');
    writeFileSync(join(dir, 'hook.sh'), `#!/bin/sh\ntouch '${ran}'\n`, { mode: 0o755 });
    commit(root, 'config', 'core.fsmonitor', join(dir, 'hook.sh'));
    expect((await handlers['global.projects.browse']({ op: 'inspect', path: root })).inspection?.envFiles).toEqual(['.env']);
    expect(existsSync(ran)).toBe(false);
  });

  test('init takes a branch, and a refused setup leaves the folder ready for another try', async () => {
    const { handlers } = setup();
    const blank = { op: 'init' as const, path: join(dir, 'blank'), branch: 'trunk' };
    await expect(handlers['global.projects.add']({ ...blank, setup: { targetBranch: 'main' } })).rejects.toThrow('no local branch');
    await handlers['global.projects.add']({ ...blank, setup: { targetBranch: 'trunk' } });
    expect(execFileSync('git', ['branch', '--show-current'], { cwd: join(dir, 'blank'), encoding: 'utf8' }).trim()).toBe('trunk');
  });

  test('a staged clone is inspected without being added, and only such a clone can be discarded', async () => {
    const { handlers, store, home } = setup();
    origin({ 'go.mod': 'module m\n' });
    const before = store.projects.count();
    const staged = await handlers['global.projects.browse']({ op: 'clone', url: URL_ });
    expect(staged.inspection).toMatchObject({ name: 'r' });
    expect(store.projects.count()).toBe(before);

    const own = repo('mine');
    await expect(handlers['global.projects.browse']({ op: 'discardClone', path: own })).rejects.toThrow('not a clone');
    await handlers['global.projects.browse']({ op: 'discardClone', path: staged.path });
    expect([existsSync(staged.path), existsSync(own)]).toEqual([false, true]);

    const again = await handlers['global.projects.browse']({ op: 'clone', url: URL_ });
    const { projectId } = await handlers['global.projects.add']({ op: 'folder', path: again.path });
    // added with no reviewed setup, it still never imports a committed legacy setup on its first start
    const conn = openProjectDatabase(join(projectDataDir(home, projectId as string), 'project.db'));
    try {
      expect(conn.db.prepare('SELECT local_files_json AS files, legacy_setup AS legacy FROM project_settings').get()).toEqual({ files: '[]', legacy: 'imported' });
    } finally {
      conn.db.close();
    }
    await expect(handlers['global.projects.browse']({ op: 'discardClone', path: again.path })).rejects.toThrow('not a clone');
    expect(existsSync(again.path)).toBe(true);
  });

  test('abandoned clones are removed after a day, across restarts, but never a folder remade at the same path', async () => {
    const { home } = setup();
    let at = 0;
    const clones = () => stagedClones(home, () => false, () => at);
    const [old, remade] = ['old', 'remade'].map((name) => repo(name)) as [string, string];
    await clones().stage(old);
    await clones().stage(remade);
    // a second folder made while the first still exists cannot share its inode
    const other = repo('other');
    rmSync(remade, { recursive: true });
    execFileSync('mv', [other, remade]);
    at = 24 * 60 * 60_000;
    await clones().sweep();
    expect([existsSync(old), existsSync(remade)]).toEqual([false, true]);
  });

  describe('folder-inspect', () => {
    let starter: string;
    beforeAll(() => {
      starter = mkdtempSync(join(tmpdir(), 'inspect-starter-'));
      execFileSync('git', ['init', '--quiet', '-b', 'main', starter]);
      execFileSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', 'commit', '--quiet', '--allow-empty', '-m', 'x'], { cwd: starter });
      return () => rmSync(starter, { recursive: true, force: true });
    });

    let dir = '';
    afterEach(() => {
      rmSync(dir, { recursive: true, force: true });
    });

    /** A git repository named `repo` on `main` holding `files`. */
    function repo(files: Record<string, string>): string {
      dir = realpathSync(mkdtempSync(join(tmpdir(), 'inspect-')));
      const root = join(dir, 'repo');
      cpSync(starter, root, { recursive: true });
      for (const [file, text] of Object.entries(files)) {
        mkdirSync(dirname(join(root, file)), { recursive: true });
        writeFileSync(join(root, file), text);
      }
      return root;
    }

    test.each([
      ['package.json', JSON.stringify({ name: 'web-app', scripts: { test: 'y' } })],
      ['Cargo.toml', '[package]\nname = "crate-x"\n'],
      ['README.md', '# nothing'],
    ])('names a repository by its folder, whatever its %s says, and runs nothing from it', async (file, text) => {
      const root = repo({ [file]: text, 'AGENTS.md': '# instructions' });
      expect(await inspectFolder(root)).toStrictEqual({ path: root, name: 'repo', branch: 'main', branches: ['main'], branchTotal: 1, envFiles: [], envFileTotal: 0, legacyRelay: null });
    });

    test('expands ~ against the home folder and refuses a folder that is not a git repository', async () => {
      const root = repo({});
      expect(expandHome('~/repo', dir)).toBe(root);
      expect(expandHome('~', dir)).toBe(dir);
      expect(expandHome('/abs')).toBe('/abs');
      expect((await inspectFolder('~/repo', dir)).path).toBe(root);
      mkdirSync(join(dir, 'plain'));
      await expect(inspectFolder(join(dir, 'plain'))).rejects.toMatchObject({ code: 'notFound', message: `No git repository at ${join(dir, 'plain')}.` });
    });

    test('a long branch or env file list is cut, and says how many there are', async () => {
      const names = Array.from({ length: 70 }, (_, i) => `.env.n${String(i).padStart(2, '0')}`);
      const root = repo({ '.gitignore': '.env*', ...Object.fromEntries(names.map((name) => [name, 'x'])) });
      execFileSync('git', ['update-ref', '--stdin'], { cwd: root, input: Array.from({ length: 220 }, (_, i) => `create refs/heads/b${i} HEAD\n`).join('') });
      const found = await inspectFolder(root);
      expect([found.branches.length, found.branchTotal, found.envFiles.length, found.envFileTotal]).toEqual([200, 221, 64, 70]);
      expect(found.branches[0]).toBe('main');
    });
  });
});

describe('projects', () => {
  const git = (cwd: string, ...args: string[]): string =>
    execFileSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', ...args], { cwd, encoding: 'utf8' });

  let dir: string;
  let root: string;
  let origin: string;
  const saved = { ...process.env };

  beforeEach(() => {
    dir = realpathSync(mkdtempSync(join(tmpdir(), 'clone-')));
    root = join(dir, 'projects');
    origin = join(dir, 'origin');
    mkdirSync(origin);
    git(origin, 'init', '--quiet', '-b', 'main');
    writeFileSync(join(origin, 'a.txt'), 'a');
    git(origin, 'add', '.');
    git(origin, 'commit', '--quiet', '-m', 'one');
    git(origin, 'branch', 'dev');
    // the allowed remotes are mapped onto the local repository, so no network is touched
    Object.assign(process.env, {
      GIT_CONFIG_COUNT: '2',
      GIT_CONFIG_KEY_0: `url.${origin}.insteadOf`, GIT_CONFIG_VALUE_0: 'https://example.test/o/r.git',
      GIT_CONFIG_KEY_1: `url.${origin}.insteadOf`, GIT_CONFIG_VALUE_1: 'git@example.test:o/r.git',
    });
  });

  afterEach(() => {
    vi.useRealTimers();
    // Restored in place: replacing `process.env` would detach it from the environment child processes inherit.
    for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
    Object.assign(process.env, saved);
    rmSync(dir, { recursive: true, force: true });
  });

  test('clones https and git@ remotes into projectsRoot/<folder>, on the named branch when given', async () => {
    const https = await cloneRepository({ url: 'https://example.test/o/r.git', projectsRoot: root, branch: 'dev' });
    expect(https).toBe(join(root, 'r'));
    expect(git(https, 'rev-parse', '--abbrev-ref', 'HEAD').trim()).toBe('dev');
    const ssh = await cloneRepository({ url: 'git@example.test:o/r.git', projectsRoot: root, folder: 'second' });
    expect(existsSync(join(ssh, 'a.txt'))).toBe(true);
  });

  test.each([
    ['file:///etc/passwd', undefined],
    ['ext::sh -c touch% /tmp/x', undefined],
    ['--upload-pack=touch /tmp/x', undefined],
    ['/local/path', undefined],
    ['https://example.test/o/r.git', '../escape'],
    ['https://example.test/o/r.git', 'a/b'],
  ])('refuses %s with folder %s and leaves nothing behind', async (url, folder) => {
    await expect(cloneRepository({ url, projectsRoot: root, folder })).rejects.toThrow();
    expect(readdirSync(dir)).toEqual(['origin']);
  });

  test('refuses an option-like branch and an existing or dangling-link destination, keeping what is there', async () => {
    const url = 'https://example.test/o/r.git';
    await expect(cloneRepository({ url, projectsRoot: root, branch: '--upload-pack=x' })).rejects.toThrow('not a valid branch');
    await cloneRepository({ url, projectsRoot: root });
    await expect(cloneRepository({ url, projectsRoot: root })).rejects.toThrow('already exists');
    expect(existsSync(join(root, 'r', 'a.txt'))).toBe(true);
    symlinkSync(join(dir, 'missing'), join(root, 'link'));
    await expect(cloneRepository({ url, projectsRoot: root, folder: 'link' })).rejects.toThrow('already exists');
    expect(readdirSync(root).sort()).toEqual(['link', 'r']);
  });

  test('a failed clone removes its folder and never shows credentials', async () => {
    process.env['GIT_CONFIG_COUNT'] = '0';
    const error = await cloneRepository({ url: 'https://user:secret@127.0.0.1:1/o/r.git', projectsRoot: root }).catch((e: Error) => e);
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).not.toContain('secret');
    expect(readdirSync(root)).toEqual([]);
  });

  test('an ssh sign-in failure says Relay cannot prompt and removes its folder', async () => {
    process.env['GIT_CONFIG_COUNT'] = '0';
    process.env['GIT_SSH_COMMAND'] = `sh -c 'echo "Permission denied (publickey)." >&2; exit 255'`;
    await expect(cloneRepository({ url: 'git@example.test:o/r.git', projectsRoot: root })).rejects.toMatchObject({ payload: { reason: 'repository_needs_sign_in' } });
    expect(readdirSync(root)).toEqual([]);
  });

  test('git runs without the sidecar token, though the server holds it', async () => {
    const bin = join(dir, 'bin');
    const dump = join(dir, 'env.txt');
    mkdirSync(bin);
    const realGit = execFileSync('which', ['git'], { encoding: 'utf8' }).trim();
    // a wrapper that records what the child inherited, then runs the real git
    writeFileSync(join(bin, 'git'), `#!/bin/sh\nenv >> '${dump}'\nexec '${realGit}' "$@"\n`, { mode: 0o755 });
    Object.assign(process.env, { PATH: `${bin}:${process.env['PATH']}`, RELAY_DOCKER_TOKEN: 'sentinel-1', updater_token: 'sentinel-2' });

    await cloneRepository({ url: 'https://example.test/o/r.git', projectsRoot: root });

    const seen = readFileSync(dump, 'utf8');
    expect(seen).toContain('GIT_TERMINAL_PROMPT=0');
    expect(seen).not.toMatch(/sentinel-/);
  });

  test('listFolder flags git repositories without running git, and sorts repositories before folders before files', async () => {
    const base = join(dir, 'browse');
    mkdirSync(join(base, 'zeta', '.git'), { recursive: true });
    mkdirSync(join(base, 'alpha'));
    writeFileSync(join(base, 'a.txt'), 'a');
    const listing = await listFolder(base);
    expect(listing).toEqual({
      path: base,
      homeDir: homedir(),
      isGitRepo: false,
      entries: [{ name: 'zeta', isDir: true, isGitRepo: true }, { name: 'alpha', isDir: true, isGitRepo: false }, { name: 'a.txt', isDir: false }],
    });
    expect((await listFolder(join(base, 'zeta'))).isGitRepo).toBe(true);
  });

  test('a clone is stopped once git goes silent, not for taking long while it reports progress', async () => {
    const bin = join(dir, 'bin');
    mkdirSync(bin);
    const script = (body: string): void => writeFileSync(join(bin, 'git'), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
    process.env['PATH'] = `${bin}:${process.env['PATH']}`;
    const url = 'https://example.test/o/r.git';

    // Like the real git, which reports the download only when asked for progress and not also told to be quiet.
    script(`case " $* " in *' --quiet '*|*' -q '*) say=: ;; *' --progress '*) say=printf ;; *) say=: ;; esac
for i in 1 2 3; do while [ ! -e '${dir}'/go$i ]; do sleep 0.01; done; $say 'Receiving objects: %s0%%\\r' $i >&2; : > '${dir}'/said$i; done`);
    // The silence limit runs on a fake clock, moved 500 ms between reports: three silences under the limit, well over it together.
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    let settled = false;
    const slow = cloneRepository({ url, projectsRoot: root, folder: 'slow' }, 600).finally(() => (settled = true));
    for (const i of [1, 2, 3]) {
      await vi.advanceTimersByTimeAsync(500);
      writeFileSync(join(dir, `go${i}`), '');
      // A turn of the event loop reads git's pipe, which was written before the marker appeared.
      do await new Promise(setImmediate);
      while (!settled && !existsSync(join(dir, `said${i}`)));
      await new Promise(setImmediate);
    }
    await slow;
    vi.useRealTimers();

    script('exec sleep 30');
    await expect(cloneRepository({ url, projectsRoot: root, folder: 'hung' }, 600)).rejects.toThrow('Cloning timed out');
    expect(readdirSync(root)).toEqual(['slow']);
  });

  // Captured from Node 22 and git 2.43 on Linux (LC_ALL=C), verbatim.
  const CAPTURED_CLONE_FAILURES: readonly [string, string, string?][] = [
    ["fatal: repository 'https://github.com/relay-nope/missing.git/' not found", 'repository_not_found'],
    ['fatal: Could not resolve host: github.invalid', 'repository_not_found'],
    ["fatal: could not read Username for 'https://github.com': terminal prompts disabled", 'repository_needs_sign_in'],
    ['git@github.com: Permission denied (publickey).\nfatal: Could not read from remote repository.', 'repository_needs_sign_in'],
    ['fatal: Remote branch nope not found in upstream origin', 'repository_not_found', 'nope'],
  ];

  test.each(CAPTURED_CLONE_FAILURES)('a failed clone that git reports as "%s" is explained as %s, with the raw text only in the details', async (stderr, reason, branch) => {
    const bin = join(dir, 'bin');
    mkdirSync(bin);
    writeFileSync(join(bin, 'git'), `#!/bin/sh\ncat >&2 <<'EOF'\n${stderr}\nEOF\nexit 128\n`, { mode: 0o755 });
    process.env['PATH'] = `${bin}:${process.env['PATH']}`;
    const error = await cloneRepository({ url: 'https://example.test/o/r.git', projectsRoot: root, branch }).catch((e: unknown) => e);
    expect(error).toMatchObject({ name: 'ProblemError', payload: { reason, detail: stderr, ...(branch && { params: { branch } }) } });
    expect((error as Error).message).not.toMatch(/fatal|exit|git@/);
    expect(readdirSync(root)).toEqual([]);
  });

  test('a clone that breaks off mid-download shows git\'s error in the details, without the progress before it', async () => {
    const bin = join(dir, 'bin');
    mkdirSync(bin);
    // Captured from git 2.39.5 (LC_ALL=C) with the sending side cut off; repeated progress states left out.
    const printed = "Cloning into 'c2'...\nremote: Enumerating objects: 53, done.        \nremote: Counting objects:  98% (52/53)        \rremote: Counting objects: 100% (53/53), done.        \n"
      + 'remote: Compressing objects: 100% (3/3), done.        \nReceiving objects:   1% (1/53)\rReceiving objects:   3% (2/53)\r';
    const failure = 'fetch-pack: unexpected disconnect while reading sideband packet\nfatal: early EOF\nfatal: fetch-pack: invalid index-pack output';
    writeFileSync(join(dir, 'stderr.txt'), `${printed}${failure}\n`);
    writeFileSync(join(bin, 'git'), `#!/bin/sh\ncat '${join(dir, 'stderr.txt')}' >&2\nexit 128\n`, { mode: 0o755 });
    process.env['PATH'] = `${bin}:${process.env['PATH']}`;
    await expect(cloneRepository({ url: 'https://example.test/o/r.git', projectsRoot: root })).rejects.toMatchObject({ payload: { reason: 'something_went_wrong', detail: failure } });
  });

  test('a missing, unreadable or non-repository folder is explained in plain English, and a missing git is told apart from a missing folder', async () => {
    const missing = join(dir, 'my-ap');
    // `ENOENT: no such file or directory, scandir '<dir>/my-ap'` from node
    await expect(listFolder(missing)).rejects.toMatchObject({ payload: { reason: 'folder_missing', params: { folder: missing } } });
    await expect(checkRepository(missing)).rejects.toMatchObject({ payload: { reason: 'folder_missing' } });

    const plain = join(dir, 'plain');
    mkdirSync(plain);
    await expect(checkRepository(plain)).rejects.toMatchObject({ code: 'notFound', message: `No git repository at ${plain}.` });

    const locked = join(dir, 'locked');
    mkdirSync(locked);
    chmodSync(locked, 0o000);
    try {
      // root reads anything, so the refusal can only be proved for an ordinary user
      if (process.getuid?.() !== 0) await expect(listFolder(locked)).rejects.toMatchObject({ payload: { reason: 'folder_not_allowed', detail: expect.stringContaining('EACCES') } });
    } finally {
      chmodSync(locked, 0o755);
    }

    // `spawn git ENOENT` means a missing git only while the folder exists
    const empty = join(dir, 'no-programs');
    mkdirSync(empty);
    process.env['PATH'] = empty;
    await expect(checkRepository(origin)).rejects.toMatchObject({ payload: { reason: 'git_missing', detail: 'spawn git ENOENT' } });
  });
});

describe('project-icon', () => {
  const png = (tail = 'a'): Buffer => Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from(tail)]);
  const SVG = '<?xml version="1.0"?>\n<!-- brand -->\n<svg xmlns="http://www.w3.org/2000/svg"/>';
  const ICO = Buffer.from([0, 0, 1, 0, 1, 0]);

  let dir = '';
  beforeEach(() => {
    dir = realpathSync(mkdtempSync(join(tmpdir(), 'project-icon-')));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  function write(root: string, files: Record<string, string | Buffer>): string {
    for (const [file, data] of Object.entries(files)) {
      mkdirSync(dirname(join(root, file)), { recursive: true });
      writeFileSync(join(root, file), data);
    }
    return root;
  }

  function setup(files: Record<string, string | Buffer>) {
    const home = join(dir, 'home');
    const repo = write(join(dir, 'repo'), files);
    const store = controlStore({ now: 0 });
    store.projects.add({ id: 'p-r', name: 'R', path: repo, position: 2 });
    const set = projectIconHandlers({ store, home })['global.projects.setIcon'];
    const listed = () => {
      const view = systemViews(store, () => 'cold', () => [], () => [])('projects') as unknown as { value: { projects: { projectId: string; iconUrl?: string | null }[] } };
      return view.value.projects.find((each) => each.projectId === 'p-r')?.iconUrl;
    };
    return { home, repo, store, set, listed };
  }

  test('an icon is set from a repository file or an upload, shown in the projects view, and cleared', async () => {
    const { home, set, listed } = setup({ 'brand/mark.svg': SVG });
    expect(listed()).toBeNull();
    const { iconUrl } = await set({ op: 'set', projectId: 'p-r', path: 'brand/mark.svg' });
    expect(iconUrl).toMatch(/^\/api\/projects\/p-r\/icon\?v=[0-9a-f]{16}$/);
    expect(listed()).toBe(iconUrl);
    expect(readFileSync(projectIconFile(home, 'p-r'), 'utf8')).toBe(SVG);

    const uploaded = await set({ op: 'upload', projectId: 'p-r', data: png().toString('base64'), mime: 'image/png' });
    expect(uploaded.iconUrl).not.toBe(iconUrl);
    const clearing = set({ op: 'clear', projectId: 'p-r' });
    // row and file go together, before anything else can run: an icon saved meanwhile would lose its file
    expect(listed()).toBeNull();
    expect(() => readFileSync(projectIconFile(home, 'p-r'))).toThrow('ENOENT');
    expect((await clearing).iconUrl).toBeNull();
  });

  test('an icon outside the repository, of no allowed type or too large is refused', async () => {
    const { repo, set, listed } = setup({ 'notes.png': 'not an image', 'big.png': png('x'.repeat(256 * 1024)) });
    write(dir, { 'outside.png': png() });
    symlinkSync(join(dir, 'outside.png'), join(repo, 'link.png'));
    for (const [path, reason] of [
      ['../outside.png', 'within the repository'],
      [join(dir, 'outside.png'), 'within the repository'],
      ['link.png', 'leads outside'],
      ['notes.png', 'must be a PNG'],
      ['big.png', 'over 256 KB'],
      ['missing.png', 'no file'],
    ] as const) {
      await expect(set({ op: 'set', projectId: 'p-r', path })).rejects.toThrow(reason);
    }
    await expect(set({ op: 'upload', projectId: 'p-r', data: png().toString('base64'), mime: 'image/svg+xml' })).rejects.toThrow('not image/svg+xml');
    await expect(set({ op: 'upload', projectId: 'p-r', data: '!!', mime: 'image/png' })).rejects.toThrow('base64');
    expect(listed()).toBeNull();
  });

  test('an SVG may open with a doctype, and an unclosed one near the size cap is refused promptly', async () => {
    const { set } = setup({
      'plain.svg': `<!DOCTYPE svg PUBLIC "-//W3C//DTD SVG 1.1//EN" "svg11.dtd" >\n${SVG.slice(SVG.indexOf('<svg'))}`,
      'subset.svg': '<!DOCTYPE svg [ <!ENTITY a "b"> ] >\n<svg/>',
      'slow.svg': `<!DOCTYPE${' '.repeat(250 * 1024)}`,
    });
    for (const path of ['plain.svg', 'subset.svg']) expect((await set({ op: 'set', projectId: 'p-r', path })).iconUrl).not.toBeNull();
    const started = performance.now();
    await expect(set({ op: 'set', projectId: 'p-r', path: 'slow.svg' })).rejects.toThrow('must be a PNG');
    // milliseconds when linear, tens of seconds when quadratic
    expect(performance.now() - started).toBeLessThan(2000);
  });

  test('detection prefers PNG and SVG over .ico across the root and workspace asset folders', async () => {
    const { repo, set, store, home } = setup({ 'favicon.ico': ICO, 'packages/web/public/icon.svg': SVG, 'node_modules/x/public/icon.png': png() });
    const detected = async (): Promise<string | undefined> => {
      await set({ op: 'detect', projectId: 'p-r' });
      return store.projects.get('p-r')?.icon?.mime;
    };
    expect(await detected()).toBe('image/svg+xml');
    write(repo, { 'apps/site/assets/logo.png': png() });
    expect(await detected()).toBe('image/png');
    expect(readFileSync(projectIconFile(home, 'p-r'))).toEqual(png());
  });

  test('adding a project detects its icon, and one with none is added all the same', async () => {
    const home = join(dir, 'home');
    mkdirSync(home);
    const store = controlStore({ now: 0 });
    const add = addProjectHandlers({ store, home })['global.projects.add'];
    const repository = async (name: string, files: Record<string, Buffer>) => {
      const root = join(dir, name);
      execFileSync('git', ['init', '--quiet', '-b', 'main', root]);
      write(root, files);
      const { projectId } = await add({ op: 'folder', path: root });
      return store.projects.get(projectId ?? '')?.icon;
    };
    expect(await repository('with', { 'public/icon.png': png() })).toMatchObject({ mime: 'image/png' });
    expect(await repository('without', { 'public/icon.png': Buffer.from('broken') })).toBeNull();
  });

  test('the icon is served with safe headers, and only a current PNG has a public path', async () => {
    const { home, set, store } = setup({ 'a.svg': SVG, 'a.png': png() });
    const base = await serve(projectIconRoutes(store.projects, home));
    expect((await fetch(`${base}/api/projects/p-r/icon`)).status).toBe(404);

    const svg = await set({ op: 'set', projectId: 'p-r', path: 'a.svg' });
    const current = await fetch(`${base}${svg.iconUrl}`);
    expect(await current.text()).toBe(SVG);
    expect(Object.fromEntries(current.headers)).toMatchObject({
      'content-type': 'image/svg+xml', 'x-content-type-options': 'nosniff', 'content-security-policy': "default-src 'none'; sandbox",
      'cache-control': 'private, max-age=31536000, immutable',
    });
    expect((await fetch(`${base}/api/projects/p-r/icon?v=stale`, { method: 'HEAD' })).headers.get('cache-control')).toBe('no-cache');
    const svgPath = `/icons/project/p-r-${store.projects.get('p-r')?.icon?.version}.png`;
    expect(publicProjectIcon(store.projects, svgPath)).toBeNull();

    await set({ op: 'set', projectId: 'p-r', path: 'a.png' });
    const path = `/icons/project/p-r-${store.projects.get('p-r')?.icon?.version}.png`;
    expect(publicProjectIcon(store.projects, path)).toBe('p-r');
    expect(publicProjectIcon(store.projects, svgPath)).toBeNull();
    const shown = await fetch(`${base}${path}`);
    expect([shown.status, shown.headers.get('content-type'), shown.headers.get('content-security-policy'), shown.headers.get('cache-control')])
      .toEqual([200, 'image/png', null, 'public, max-age=31536000, immutable']);
    expect((await fetch(`${base}${svgPath}`)).status).toBe(404);
  });
});
