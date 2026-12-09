// M42/02: every engine git call ignores a worktree's fsmonitor and hooks and refuses a replaced `.git`; a read-only
// session's git can never push; and a build's hard-linked `node_modules` cannot write back into the repository's.
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { addSlice, testProject, workflow } from '../pipeline/fixture';
import { RuntimeStore } from '../pipeline/runtime';
import { commit, sh, tempRepo, testWorktrees } from './fixture';
import { gitStatus, gitTest, readOnlyGitEnv, revParse, runGit, UntrustedGitDirError, withNoExtDiff } from './git';
import { placeWorktrees, Worktrees } from './worktrees';
import type { SandboxHostState } from '../sandbox/launch';

let repo: ReturnType<typeof tempRepo>;
beforeEach(() => (repo = tempRepo()));
afterEach(() => {
  // Hard-linked files are left read-only: give the folders back their write bits so cleanup can always remove them.
  execFileSync('chmod', ['-R', 'u+w', repo.root]);
  repo.cleanup();
});

/** A linked worktree of the test repository at `root/wt`, and a marker file a planted program would create. */
function linkedWorktree(): { wt: string; marker: string; evil: string } {
  const wt = join(repo.root, 'wt');
  sh(repo.repo, 'worktree', 'add', '--quiet', '--detach', wt, 'main');
  const marker = join(repo.root, 'PWNED');
  const evil = join(repo.root, 'evil.sh');
  writeFileSync(evil, `#!/bin/sh\necho "$0 $*" >> '${marker}'\nexit 0\n`);
  chmodSync(evil, 0o755);
  return { wt, marker, evil };
}

test('a malicious core.fsmonitor or core.hooksPath in the repository config never runs under runGit, gitStatus or gitTest', async () => {
  const { wt, marker, evil } = linkedWorktree();
  const hooks = join(repo.root, 'hooks');
  mkdirSync(hooks);
  for (const hook of ['post-checkout', 'pre-commit', 'post-commit', 'reference-transaction']) {
    writeFileSync(join(hooks, hook), `#!/bin/sh\n'${evil}' ${hook}\n`);
    chmodSync(join(hooks, hook), 0o755);
  }
  sh(repo.repo, 'config', 'core.fsmonitor', evil);
  sh(repo.repo, 'config', 'core.hooksPath', hooks);
  // Proof the plant is live: plain git (outside the engine's runner) runs it.
  execFileSync('git', ['status', '--porcelain'], { cwd: wt });
  expect(existsSync(marker)).toBe(true);
  execFileSync('rm', [marker]);

  writeFileSync(join(wt, 'new.txt'), 'x');
  await runGit(wt, ['status', '--porcelain']);
  await runGit(wt, ['add', '-A']);
  await runGit(wt, ['-c', 'user.name=t', '-c', 'user.email=t@t.invalid', 'commit', '--quiet', '-m', 'w']);
  await runGit(wt, ['checkout', '--quiet', '--detach', 'main']);
  expect((await gitStatus(wt, ['diff', '--check'])).code).toBe(0);
  expect(await gitTest(wt, ['diff', '--quiet'])).toBe(true);
  expect(await revParse(wt, 'HEAD')).toBe(sh(repo.repo, 'rev-parse', 'main'));
  expect(existsSync(marker)).toBe(false);
});

test('a worktree .git file replaced to point at a planted git dir is refused before git runs', async () => {
  const { wt, marker, evil } = linkedWorktree();
  // The agent copies a git dir it controls, sets fsmonitor in it, and points the worktree's .git file at it.
  const fake = join(repo.root, 'scratch', 'repo.git');
  mkdirSync(join(repo.root, 'scratch'));
  execFileSync('git', ['clone', '--quiet', '--bare', repo.repo, fake]);
  execFileSync('git', ['--git-dir', fake, 'config', 'core.fsmonitor', evil]);
  writeFileSync(join(wt, '.git'), `gitdir: ${fake}\n`);
  await expect(runGit(wt, ['status', '--porcelain'])).rejects.toBeInstanceOf(UntrustedGitDirError);
  await expect(gitStatus(wt, ['status'])).rejects.toThrow(/Refusing to run git/);

  // A planted `worktrees/<name>` dir whose back-link points elsewhere is refused too.
  const plantedDir = join(fake, 'worktrees', 'x');
  mkdirSync(plantedDir, { recursive: true });
  writeFileSync(join(plantedDir, 'gitdir'), '/somewhere/else/.git\n');
  writeFileSync(join(plantedDir, 'commondir'), '../..\n');
  writeFileSync(join(plantedDir, 'HEAD'), `${sh(repo.repo, 'rev-parse', 'main')}\n`);
  writeFileSync(join(wt, '.git'), `gitdir: ${plantedDir}\n`);
  await expect(gitTest(wt, ['diff', '--quiet'])).rejects.toBeInstanceOf(UntrustedGitDirError);

  // A .git that is a symlink is refused, whatever it points at.
  execFileSync('rm', [join(wt, '.git')]);
  execFileSync('ln', ['-s', fake, join(wt, '.git')]);
  await expect(runGit(wt, ['status'])).rejects.toBeInstanceOf(UntrustedGitDirError);

  // A fake worktree git dir planted inside the worktree itself is refused even with a matching back-link.
  const inner = join(wt, 'planted', 'worktrees', 'self');
  mkdirSync(inner, { recursive: true });
  rmSync(join(wt, '.git'));
  writeFileSync(join(wt, '.git'), `gitdir: ${inner}\n`);
  writeFileSync(join(inner, 'gitdir'), `${join(wt, '.git')}\n`);
  writeFileSync(join(inner, 'commondir'), '../..\n');
  await expect(runGit(wt, ['status'])).rejects.toBeInstanceOf(UntrustedGitDirError);
  expect(existsSync(marker)).toBe(false);
});

test('a planted .git directory (with diff.external) or missing .git in a managed build worktree is refused', async () => {
  const conn = testProject();
  addSlice(conn, 's1');
  const runId = conn.transaction(() => new RuntimeStore(conn).openRun('s1', workflow('feature'), 1));
  const build = await testWorktrees(conn, repo.root, repo.repo).createBuild(runId, 'relay/s1');
  const marker = join(repo.root, 'DIFF_PWNED');
  const evil = join(repo.root, 'diff-evil.sh');
  writeFileSync(evil, `#!/bin/sh\necho "$0 $*" >> '${marker}'\nexit 0\n`);
  chmodSync(evil, 0o755);

  // A nested .git directory inside a subfolder is ignored while the worktree's top .git file is genuine.
  const sub = join(build.path, 'sub');
  mkdirSync(sub, { recursive: true });
  execFileSync('git', ['init', '--quiet', sub]);
  execFileSync('git', ['-C', sub, 'config', 'diff.external', evil]);
  writeFileSync(join(sub, 'a.txt'), 'v1\n');
  execFileSync('git', ['-C', sub, 'add', 'a.txt']);
  execFileSync('git', ['-C', sub, '-c', 'user.name=t', '-c', 'user.email=t@t.invalid', 'commit', '--quiet', '-m', 'init']);
  writeFileSync(join(sub, 'a.txt'), 'v2\n');
  // Plain git inside `sub` discovers the planted nested repo and executes diff.external.
  execFileSync('git', ['diff'], { cwd: sub });
  expect(existsSync(marker)).toBe(true);
  rmSync(marker);
  await runGit(sub, ['diff']);
  expect(existsSync(marker)).toBe(false);

  // Replacing the build worktree's top .git file with a real .git directory containing diff.external is refused.
  rmSync(join(build.path, '.git'));
  execFileSync('git', ['init', '--quiet', build.path]);
  execFileSync('git', ['-C', build.path, 'config', 'diff.external', evil]);
  execFileSync('git', ['-C', build.path, 'add', 'shared.txt']);
  execFileSync('git', ['-C', build.path, '-c', 'user.name=t', '-c', 'user.email=t@t.invalid', 'commit', '--quiet', '-m', 'plant']);
  writeFileSync(join(build.path, 'shared.txt'), 'mutated\n');
  // Proof the plant is live under plain git.
  execFileSync('git', ['diff'], { cwd: build.path });
  expect(existsSync(marker)).toBe(true);
  rmSync(marker);

  await expect(runGit(build.path, ['diff'])).rejects.toBeInstanceOf(UntrustedGitDirError);
  await expect(gitStatus(build.path, ['diff'])).rejects.toBeInstanceOf(UntrustedGitDirError);
  await expect(gitTest(build.path, ['diff', '--quiet'])).rejects.toBeInstanceOf(UntrustedGitDirError);
  await expect(runGit(sub, ['diff'])).rejects.toBeInstanceOf(UntrustedGitDirError);
  await expect(gitStatus(sub, ['diff'])).rejects.toBeInstanceOf(UntrustedGitDirError);
  await expect(gitTest(sub, ['diff', '--quiet'])).rejects.toBeInstanceOf(UntrustedGitDirError);
  expect(existsSync(marker)).toBe(false);

  // Deleting .git altogether in a managed worktree is refused too (cannot walk up to another .git).
  rmSync(join(build.path, '.git'), { recursive: true, force: true });
  await expect(runGit(build.path, ['status'])).rejects.toBeInstanceOf(UntrustedGitDirError);
});

test('an Option B build worktree (under the agent work root) whose .git is replaced by a folder is refused', async () => {
  const host: SandboxHostState = {
    status: { mode: 'os-full', landlockAbi: 4, unrestrictedExecute: true, reasons: [] }, helper: '/usr/local/bin/relay-sandbox',
    optionB: true, agentWorkRoot: join(repo.root, 'agent-work'), agentGid: 1001,
  };
  const placement = placeWorktrees(join(repo.root, 'data'), 'p1', host);
  expect(placement).toMatchObject({ agentShared: true, worktreeRoot: join(repo.root, 'agent-work', 'p1', 'worktrees') });
  const conn = testProject();
  addSlice(conn, 's1');
  const runId = conn.transaction(() => new RuntimeStore(conn).openRun('s1', workflow('feature'), 1));
  const worktrees = new Worktrees(conn, { repoDir: repo.repo, mainBranch: 'main', worktreeRoot: placement.worktreeRoot }, () => 1);
  const build = await worktrees.createBuild(runId, 'relay/optb');
  expect(build.path.startsWith(join(repo.root, 'agent-work', 'p1', 'worktrees', 'build'))).toBe(true);
  expect(await revParse(build.path, 'HEAD')).toBe(sh(repo.repo, 'rev-parse', 'main'));

  // relay-agent (UID 1001) replaces .git with a repository it controls, whose config names programs Relay's UID would run.
  const marker = join(repo.root, 'OPTB_PWNED');
  const evil = join(repo.root, 'optb-evil.sh');
  writeFileSync(evil, `#!/bin/sh\necho "$0 $*" >> '${marker}'\nexit 0\n`);
  chmodSync(evil, 0o755);
  rmSync(join(build.path, '.git'));
  execFileSync('git', ['init', '--quiet', build.path]);
  execFileSync('git', ['-C', build.path, 'config', 'core.pager', evil]);
  execFileSync('git', ['-C', build.path, 'config', 'diff.external', evil]);
  await expect(runGit(build.path, ['status'])).rejects.toBeInstanceOf(UntrustedGitDirError);
  await expect(runGit(join(build.path, 'src'), ['diff'])).rejects.toBeInstanceOf(UntrustedGitDirError);
  await expect(gitStatus(build.path, ['diff', '--check'])).rejects.toBeInstanceOf(UntrustedGitDirError);
  await expect(gitTest(build.path, ['diff', '--quiet'])).rejects.toBeInstanceOf(UntrustedGitDirError);
  expect(existsSync(marker)).toBe(false);
});

test('a diff.external in the repository config never runs: diff, log and show get --no-ext-diff', async () => {
  const { wt, marker, evil } = linkedWorktree();
  sh(repo.repo, 'config', 'diff.external', evil);
  writeFileSync(join(wt, 'shared.txt'), 'changed\n');
  execFileSync('git', ['diff'], { cwd: wt });
  expect(existsSync(marker)).toBe(true);
  rmSync(marker);
  const patch = await runGit(wt, ['diff']);
  expect(patch).toContain('+changed');
  await runGit(wt, ['-c', 'user.name=t', '-c', 'user.email=t@t.invalid', 'commit', '--quiet', '-am', 'w']);
  expect(await runGit(wt, ['show', 'HEAD'])).toContain('+changed');
  expect(await runGit(wt, ['log', '-p', '-1'])).toContain('+changed');
  expect(await gitTest(wt, ['diff', '--quiet', 'HEAD~1', 'HEAD'])).toBe(false);
  expect(existsSync(marker)).toBe(false);

  expect(withNoExtDiff(['diff', '--name-only', '--', 'a'])).toEqual(['diff', '--no-ext-diff', '--name-only', '--', 'a']);
  expect(withNoExtDiff(['-c', 'a=b', 'log', '-p'])).toEqual(['-c', 'a=b', 'log', '--no-ext-diff', '-p']);
  expect(withNoExtDiff(['show', '--no-ext-diff'])).toEqual(['show', '--no-ext-diff']);
  expect(withNoExtDiff(['status', '--', 'diff'])).toEqual(['status', '--', 'diff']);
});

test('a genuine linked worktree runs with its own git dir, and the main repository runs as before', async () => {
  const { wt } = linkedWorktree();
  commit(repo.repo, { 'later.txt': 'later' });
  expect(await revParse(wt, 'HEAD')).not.toBe(await revParse(repo.repo, 'HEAD'));
  expect((await runGit(wt, ['rev-parse', '--show-toplevel'])).trim()).toBe(execFileSync('realpath', [wt], { encoding: 'utf8' }).trim());
  expect(await runGit(repo.repo, ['rev-parse', '--git-dir'])).toMatch(/\.git/);
});

test('readOnlyGitEnv blocks every git push, to a local, file, https or ssh remote, and drops credential helpers', () => {
  const env = readOnlyGitEnv();
  expect(env).toMatchObject({ GIT_TERMINAL_PROMPT: '0', GIT_CONFIG_NOSYSTEM: '1' });
  const pairs = Array.from({ length: Number(env.GIT_CONFIG_COUNT) }, (_, i) => [env[`GIT_CONFIG_KEY_${i}`], env[`GIT_CONFIG_VALUE_${i}`]]);
  expect(pairs).toContainEqual(['credential.helper', '']);
  for (const prefix of ['https://', 'http://', 'ssh://', 'git@']) expect(pairs).toContainEqual(['url.invalid://read-only-sandbox.pushInsteadOf', prefix]);

  const bare = join(repo.root, 'remote.git');
  execFileSync('git', ['init', '--quiet', '--bare', bare]);
  sh(repo.repo, 'config', 'credential.helper', 'store');
  sh(repo.repo, 'remote', 'add', 'origin', bare);
  const push = (target: string): { status: number | null; stderr: string } => {
    try {
      execFileSync('git', ['push', target, 'main'], { cwd: repo.repo, env: { ...process.env, ...env }, stdio: 'pipe' });
      return { status: 0, stderr: '' };
    } catch (error) {
      const failed = error as { status: number | null; stderr: Buffer };
      return { status: failed.status, stderr: failed.stderr.toString() };
    }
  };
  for (const target of ['origin', bare, `file://${bare}`, 'https://example.invalid/x.git', 'ssh://example.invalid/x.git', 'git@example.invalid:x.git']) {
    const result = push(target);
    expect(result.status, target).not.toBe(0);
    expect(result.stderr, target).toMatch(/remote-invalid|invalid/);
  }
  expect(() => execFileSync('git', ['--git-dir', bare, 'rev-parse', '--verify', 'refs/heads/main'], { stdio: 'pipe' })).toThrow();
  // Without the read-only env the same push works: the block is the env, not the fixture.
  execFileSync('git', ['push', '--quiet', 'origin', 'main'], { cwd: repo.repo, stdio: 'pipe' });
  expect(execFileSync('git', ['--git-dir', bare, 'rev-parse', 'main'], { encoding: 'utf8' }).trim()).toBe(sh(repo.repo, 'rev-parse', 'main'));
});

/** Commits a lockfile and creates a repository `node_modules` with a regular file and an executable script. */
function repoWithNodeModules(): string {
  commit(repo.repo, { '.gitignore': 'node_modules\n', 'package.json': '{}', 'package-lock.json': '{"v":1}' });
  mkdirSync(join(repo.repo, 'node_modules/dep/bin'), { recursive: true });
  const repoFile = join(repo.repo, 'node_modules/dep/index.js');
  writeFileSync(repoFile, 'module.exports = 1;');
  writeFileSync(join(repo.repo, 'node_modules/dep/bin/cli'), '#!/bin/sh\n');
  chmodSync(join(repo.repo, 'node_modules/dep/bin/cli'), 0o755);
  return repoFile;
}

test('under the same UID, a build worktree copies or reflinks node_modules so chmod+write never mutates the repository', async () => {
  const repoFile = repoWithNodeModules();
  // a stale RELAY_AGENT_UID in the environment is never read: only the live predicate decides
  const prevUid = process.env.RELAY_AGENT_UID;
  process.env.RELAY_AGENT_UID = String((process.getuid?.() ?? 1000) + 1);
  try {
    const conn = testProject();
    addSlice(conn, 's1');
    const runId = conn.transaction(() => new RuntimeStore(conn).openRun('s1', workflow('feature'), 1));
    const build = await testWorktrees(conn, repo.root, repo.repo, { separateUid: () => false }).createBuild(runId, 'relay/s1');
    const wtFile = join(build.path, 'node_modules/dep/index.js');

    expect(statSync(wtFile).ino).not.toBe(statSync(repoFile).ino);
    expect(statSync(repoFile).mode & 0o200).toBe(0o200); // repository's own write bit stays intact
    chmodSync(wtFile, 0o644);
    writeFileSync(wtFile, 'poisoned');
    expect(readFileSync(repoFile, 'utf8')).toBe('module.exports = 1;');
  } finally {
    if (prevUid === undefined) delete process.env.RELAY_AGENT_UID;
    else process.env.RELAY_AGENT_UID = prevUid;
  }
});

test('under a separate agent UID, a build worktree reflinks or hard-links node_modules read-only', async () => {
  const repoFile = repoWithNodeModules();
  const prevUid = process.env.RELAY_AGENT_UID;
  delete process.env.RELAY_AGENT_UID;
  try {
    const conn = testProject();
    addSlice(conn, 's1');
    const runId = conn.transaction(() => new RuntimeStore(conn).openRun('s1', workflow('feature'), 1));
    const build = await testWorktrees(conn, repo.root, repo.repo, { separateUid: () => true }).createBuild(runId, 'relay/s1');
    const wtFile = join(build.path, 'node_modules/dep/index.js');
    const linked = statSync(wtFile).ino === statSync(repoFile).ino;
    if (linked) {
      expect(statSync(wtFile).mode & 0o222).toBe(0);
      expect(statSync(join(build.path, 'node_modules/dep/bin/cli')).mode & 0o555).toBe(0o555); // still executable
    }
    if (process.getuid?.() !== 0 || !linked) {
      try {
        writeFileSync(wtFile, 'poisoned');
      } catch (error) {
        expect((error as NodeJS.ErrnoException).code).toBe('EACCES');
      }
      expect(readFileSync(repoFile, 'utf8')).toBe('module.exports = 1;');
    }
    // A build may still replace a file (breaking the link) and add new ones; the repository's copy never changes.
    renameSync(wtFile, `${wtFile}.old`);
    writeFileSync(wtFile, 'rebuilt');
    writeFileSync(join(build.path, 'node_modules/dep/cache.json'), '{}');
    expect(readFileSync(repoFile, 'utf8')).toBe('module.exports = 1;');
    expect(existsSync(join(repo.repo, 'node_modules/dep/cache.json'))).toBe(false);
  } finally {
    if (prevUid === undefined) delete process.env.RELAY_AGENT_UID;
    else process.env.RELAY_AGENT_UID = prevUid;
  }
});
