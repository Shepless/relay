// Test-only: never imported by a program. A throwaway git repository on `main` and helpers to commit into it.
import type { SqlConnection } from '@relay-v3/storage';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { Worktrees } from '../index';
import type { InstallOptions } from './worktree-setup';

export const sh = (cwd: string, ...args: string[]): string => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();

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

/** A folder holding `repo/` (a repository on `main` with one commit) and `worktrees/`; `cleanup` deletes it all. */
export function tempRepo(): { root: string; repo: string; cleanup: () => void } {
  const root = mkdtempSync(join(tmpdir(), 'relay-git-'));
  const repo = join(root, 'repo');
  mkdirSync(repo);
  sh(repo, 'init', '--quiet', '-b', 'main');
  sh(repo, 'config', 'user.name', 'Relay Test');
  sh(repo, 'config', 'user.email', 'test@relay.invalid');
  sh(repo, 'config', 'commit.gpgsign', 'false');
  commit(repo, { 'shared.txt': 'one\ntwo\nthree\n' }, 'initial');
  return { root, repo, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

export function testWorktrees(conn: SqlConnection, root: string, repo: string, install: InstallOptions = {}): Worktrees {
  return new Worktrees(conn, { repoDir: repo, mainBranch: 'main', worktreeRoot: join(root, 'worktrees') }, () => 1, install);
}
