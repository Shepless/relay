// Test-only: never imported by a program. A throwaway git repository on `main` and helpers to commit into it.
import type { SqlConnection } from '@relay-v3/storage';
import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { Worktrees } from '../index';
import { visitGuardChanges, type GuardChange } from './guard-input';
import type { WorkspaceOptions } from '../execution/setup-runner';
import { runCommand, type RunCommand } from './github';


export const sh = (cwd: string, ...args: string[]): string => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();

/** Every change a guardrail check is shown, collected for a test to look at. */
export async function guardInput(repo: string, from: string, to: string, signal: AbortSignal = new AbortController().signal) {
  const changes: GuardChange[] = [];
  const result = await visitGuardChanges(repo, from, to, signal, (change) => { changes.push(change); });
  return result.complete ? { ...result, changes } : result;
}

/** Writes `files` in `dir` and commits them there. */
export function commit(dir: string, files: Record<string, string>, message = 'change'): string {
  for (const [name, body] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, name)), { recursive: true });
    writeFileSync(join(dir, name), body);
  }
  sh(dir, 'add', '-A');
  sh(dir, 'commit', '--quiet', '-m', message);
  return sh(dir, 'rev-parse', 'HEAD');
}

export const read = (dir: string, name: string): string | null =>
  existsSync(join(dir, name)) ? readFileSync(join(dir, name), 'utf8') : null;

/**
 * Points git at no user or system config (Apple Git ships its own), for this process and every git it or the engine
 * spawns, until the returned restore.
 */
function isolateGitConfig(): () => void {
  const saved = ['GIT_CONFIG_GLOBAL', 'GIT_CONFIG_SYSTEM'].map((key) => [key, process.env[key]] as const);
  for (const [key] of saved) process.env[key] = '/dev/null';
  return () => {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  };
}

const starters: { seeded?: string; empty?: string } = {};

/** Builds a starter repository once per worker process, deleted when the process exits. */
function buildStarter(slot: 'seeded' | 'empty', setup: (repo: string) => void): string {
  const cached = starters[slot];
  if (cached) return cached;
  const restore = isolateGitConfig();
  try {
    const repo = join(realpathSync(mkdtempSync(join(tmpdir(), 'relay-git-starter-'))), 'repo');
    mkdirSync(repo);
    setup(repo);
    process.on('exit', () => rmSync(join(repo, '..'), { recursive: true, force: true }));
    starters[slot] = repo;
    return repo;
  } finally {
    restore();
  }
}

const starterRepo = (): string =>
  buildStarter('seeded', (repo) => {
    sh(repo, 'init', '--quiet', '-b', 'main');
    sh(repo, 'config', 'user.name', 'Relay Test');
    sh(repo, 'config', 'user.email', 'test@relay.invalid');
    sh(repo, 'config', 'commit.gpgsign', 'false');
    commit(repo, { 'shared.txt': 'one\ntwo\nthree\n' }, 'initial');
  });

/** Copies an initialized, commit-less repository on `main` into the new folder `dest`. */
export function copyEmptyGitRepo(dest: string): void {
  const empty = buildStarter('empty', (repo) => void sh(repo, 'init', '--quiet', '-b', 'main'));
  cpSync(empty, dest, { recursive: true });
}

/**
 * A folder holding `repo/` (a repository on `main` with one commit) and `worktrees/`, with git's inherited config shut
 * out; `cleanup` deletes it all and restores the environment.
 */
export function tempRepo(): { root: string; repo: string; cleanup: () => void } {
  const restore = isolateGitConfig();
  // canonical, as git reports worktree paths: macOS's temp folder is behind a link
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'relay-git-')));
  const repo = join(root, 'repo');
  cpSync(starterRepo(), repo, { recursive: true });
  const cleanup = (): void => {
    rmSync(root, { recursive: true, force: true });
    restore();
  };
  return { root, repo, cleanup };
}

export function testWorktrees(conn: SqlConnection, root: string, repo: string, install: Pick<WorkspaceOptions, 'lease' | 'onLaunch'> = {}, toolsRoot?: string): Worktrees {
  return new Worktrees(conn, { repoDir: repo, mainBranch: 'main', worktreeRoot: join(root, 'worktrees'), ...(toolsRoot ? { toolsRoot } : {}) }, () => 1, install);
}

type CommandResult = Awaited<ReturnType<RunCommand>>;

/** A bare `origin` for the repository, holding its `main`. */
export function addOrigin(root: string, repo: string): string {
  const origin = join(root, 'origin.git');
  sh(root, 'init', '--bare', '--quiet', '-b', 'main', origin);
  sh(repo, 'remote', 'add', 'origin', origin);
  sh(repo, 'push', '--quiet', 'origin', 'main');
  return origin;
}

/** Another person pushes a commit on top of `origin`'s `branch`, then the repository fetches it (unless `fetch` is false). Returns that commit. */
export function colleaguePush(root: string, repo: string, origin: string, branch: string, fetch = true): string {
  const clone = join(root, 'colleague');
  sh(root, 'clone', '--quiet', '--branch', branch, origin, clone);
  sh(clone, 'config', 'user.name', 'Colleague');
  sh(clone, 'config', 'user.email', 'colleague@relay.invalid');
  const tip = commit(clone, { 'theirs.txt': 'theirs' }, 'colleague work');
  sh(clone, 'push', '--quiet', 'origin', branch);
  if (fetch) sh(repo, 'fetch', '--quiet', 'origin');
  return tip;
}

/**
 * A `RunCommand` that runs `git` for real (so pushes reach the bare `origin`), except that `remote get-url origin` names a
 * GitHub URL, and answers `gh` from `reply` (each call's arguments joined by spaces; unanswered calls fail). `calls` records both.
 */
export function fakeGitHub(reply: (args: string) => CommandResult | undefined): { run: RunCommand; calls: string[] } {
  const calls: string[] = [];
  const run: RunCommand = (command, args, cwd, input) => {
    const line = args.join(' ');
    calls.push(`${command} ${line}`);
    if (command === 'git') return line === 'remote get-url origin' ? Promise.resolve({ ok: true, stdout: 'git@github.com:o/r.git\n' }) : runCommand(command, args, cwd, input);
    return Promise.resolve(reply(line) ?? { ok: false, reason: `unexpected gh ${line}` });
  };
  return { run, calls };
}
