import { openProjectDatabase, readOnboarding, readProjectChecks } from '@relay-v3/storage';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, expect, test } from 'vitest';
import { projectDataDir } from '../http/layout';
import { addProjectHandlers } from './add-project';
import { controlStore } from './fixture';
import { stagedClones } from './staged-clones';

let dir = '';
const restored: (() => void)[] = [];
afterEach(() => {
  restored.splice(0).forEach((restore) => restore());
  rmSync(dir, { recursive: true, force: true });
});

const commit = (root: string, ...args: string[]) => execFileSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', ...args], { cwd: root });

function repo(name: string, files: Record<string, string> = {}, tracked: string[] = []): string {
  const root = join(dir, name);
  execFileSync('git', ['init', '--quiet', '-b', 'main', root]);
  for (const [file, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, file)), { recursive: true });
    writeFileSync(join(root, file), text);
  }
  if (tracked.length > 0) commit(root, 'add', ...tracked);
  commit(root, 'commit', '--quiet', '--allow-empty', '-m', 'x');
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

test('inspect reports branches, gitignored .env files, AI docs and legacy .relay/, and list flags added and legacy repositories', async () => {
  const { handlers } = setup();
  const root = repo('shop', {
    '.gitignore': '.env\n.env.local\n', '.env': 'A=1', '.env.production': 'NOT=ignored', '.env.example': 'A=', 'apps/web/.env.local': 'B=1', 'apps/web/package.json': '{"scripts":{"test":"x"}}', 'api/.env.test': 'C=1',
    'CLAUDE.md': '# rules', '.relay/rules.md': 'old', '.relay/knowledge/a.md': 'k',
  }, ['api/.env.test']);
  commit(root, 'branch', 'dev');
  expect((await handlers['global.projects.browse']({ op: 'inspect', path: root })).inspection).toMatchObject({
    branches: ['dev', 'main'], envFiles: ['.env', 'apps/web/.env.local'], aiDocFiles: ['CLAUDE.md'],
    detectedChecks: [{ cwd: 'apps/web', command: 'npm test' }],
    legacyRelay: { rulesFile: true, releaseFile: false, knowledgeCount: 1, files: ['knowledge/a.md', 'rules.md'] },
  });
  await handlers['global.projects.add']({ op: 'folder', path: root });
  const listed = await handlers['global.projects.browse']({ op: 'list', path: dir });
  expect(listed.entries.find((entry) => entry.name === 'shop')).toMatchObject({ isGitRepo: true, alreadyAdded: true, hasLegacyRelay: true });
  expect(await handlers['global.projects.browse']({ op: 'list', path: root })).toMatchObject({ alreadyAdded: true, hasLegacyRelay: true });
});

test('inspect reads the environment file without running its setup, and checks are tried only where the project can run', async () => {
  const { store, home } = setup();
  const governor = { withHostTestSlot: <T>(run: (budget: never) => Promise<T>) => run(undefined as never) };
  const handlers = addProjectHandlers({ store, home, governor, machine: { os: 'linux', arch: 'x64' } });
  const ran = join(dir, 'ran');
  const root = repo('ios', { 'package.json': `{"scripts":{"test":"touch '${ran}'"}}`, 'setup.sh': `touch '${ran}'` });
  const inspect = async () => (await handlers['global.projects.browse']({ op: 'inspect', path: root })).inspection;
  const declare = (value: object) => writeFileSync(join(root, 'relay.environment.json'), JSON.stringify({ version: 1, ...value }));
  expect((await inspect())?.environment).toBeUndefined();

  for (const elsewhere of [{ os: ['darwin'] }, { os: ['linux'], arch: ['arm64'] }]) {
    declare({ ...elsewhere, setup: 'setup.sh' });
    const found = await inspect();
    expect(found?.environment).toEqual({ status: 'valid', ...elsewhere, setup: 'setup.sh' });
    expect(await handlers['global.projects.browse']({ op: 'trial', path: root, checks: found?.detectedChecks ?? [] })).toMatchObject({ trials: [] });
  }
  expect(existsSync(ran)).toBe(false);

  declare({ os: ['plan9'] });
  expect((await inspect())?.environment).toMatchObject({ status: 'invalid', reason: expect.stringContaining('os') });
  rmSync(join(root, 'relay.environment.json'));
  writeFileSync(join(dir, 'outside.json'), '{"version":1,"os":["linux"]}');
  symlinkSync(join(dir, 'outside.json'), join(root, 'relay.environment.json'));
  expect((await inspect())?.environment).toEqual({ status: 'invalid', reason: 'relay.environment.json must be a regular file' });
});

test('add expands ~ and writes the reviewed setup into the new project before answering', async () => {
  const { handlers, home, store } = setup();
  const saved = process.env['HOME'];
  restored.push(() => { process.env['HOME'] = saved; });
  process.env['HOME'] = dir;
  const root = repo('shop', { '.gitignore': '.env\n', '.env': 'A=1', '.env.local': 'NOT=ignored', 'AGENTS.md': 'Be plain.', 'web/x': '', '.relay/rules.md': 'old' });
  const { projectId } = await handlers['global.projects.add']({
    op: 'folder', path: '~/shop',
    setup: { targetBranch: 'main', checks: [{ cwd: 'web', command: 'npm test' }], copyEnvFiles: true, importAiDoc: 'AGENTS.md', legacyRelayMode: 'modernize', enableArchitecture: true, startOnboarding: true },
  });
  const conn = openProjectDatabase(join(projectDataDir(home, projectId as string), 'project.db'));
  try {
    expect(conn.db.prepare('SELECT target_branch AS branch, house_rules AS rules, architecture_enabled AS arch FROM project_settings').get()).toEqual({ branch: 'main', rules: 'Be plain.', arch: 1 });
    expect(readProjectChecks(conn)).toEqual([{ cwd: 'web', command: 'npm test' }]);
    expect(conn.db.prepare('SELECT local_files_json AS files, legacy_setup AS legacy FROM project_settings').get()).toEqual({ files: '[".env"]', legacy: 'imported' });
    expect(readOnboarding(conn)).toMatchObject({ mode: 'paused', state: { legacyChoice: 'modernize', startOnboarding: true } });
  } finally {
    conn.db.close();
  }
  expect(store.projects.get(projectId as string)).toMatchObject({ path: root, summary: { architectureEnabled: true } });
});

test('a setup the repository refuses adds nothing', async () => {
  const { handlers, store } = setup();
  const root = repo('shop', { '.relay/rules.md': 'old', 'AGENTS.md': 'new' });
  writeFileSync(join(dir, 'secret'), 's');
  symlinkSync(join(dir, 'secret'), join(root, 'CLAUDE.md'));
  const before = store.projects.count();
  for (const [bad, reason] of [
    [{ targetBranch: 'nope' }, 'no local branch'], [{ checks: [{ cwd: 'gone', command: 'x' }] }, 'no folder gone'], [{ importAiDoc: 'CLAUDE.md' as const }, 'no CLAUDE.md'],
    [{ importAiDoc: 'AGENTS.md' as const, legacyRelayMode: 'keep' as const }, 'one source of House rules'],
  ] as const) {
    await expect(handlers['global.projects.add']({ op: 'folder', path: root, setup: { ...bad, ...('checks' in bad ? { checks: [...bad.checks] } : {}) } })).rejects.toThrow(reason);
  }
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
  expect(staged.inspection).toMatchObject({ detectedChecks: [{ cwd: '.', command: 'go test ./...' }] });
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
