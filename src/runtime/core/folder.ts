import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { GitResult, GitRunner } from '../git/Git';
import { fitMessage, subjectOf } from './commitMessage';

/**
 * The project folder under the new core (docs/plans/relay-core.md, rule 1): Relay's main copy of the project, which
 * always equals what is merged. These are the few things Relay does in it, each one git command or two, each safe to
 * run again: put it right (a merge or rebase somebody left half way, another branch checked out), take Relay's own
 * leftovers out of its index, and commit what was changed in it outside Relay. Nothing here asks anybody anything.
 */

/** Every git command of Relay's in a project runs none of the project's hooks: what they check belongs in its tests. */
export const NO_HOOKS = ['-c', 'core.hooksPath=/dev/null'];
/** A git that runs none of the project's hooks, whatever it is asked: what the new core does in a project goes through one. */
export function hookless(git: GitRunner): GitRunner {
  return { run: (cwd, args, options) => git.run(cwd, args[0] === NO_HOOKS[0] && args[1] === NO_HOOKS[1] ? args : [...NO_HOOKS, ...args], options) };
}

/** Relay's own name on a commit it makes for itself, never signed (signing can ask for a passphrase). */
export const AS_RELAY = ['-c', 'user.name=Relay', '-c', 'user.email=relay@relay.local', '-c', 'commit.gpgsign=false'];
/** What Relay's commit of outside changes is called, on every project; and its subject, as it is written in a project with no rule of its own for a scope. */
export const OUTSIDE_MESSAGE = 'Changes made outside Relay';
export const OUTSIDE_SUBJECT = subjectOf('chore', OUTSIDE_MESSAGE);
/** A checkout of a large project can take a while. */
const SLOW = { timeoutMs: 10 * 60_000 };

/** What git said when it refused, in a line: its first error, else its first line. */
export function gitSaid(result: Pick<GitResult, 'stdout' | 'stderr'>): string {
  const lines = `${result.stderr}\n${result.stdout}`.split('\n').map((line) => line.trim()).filter(Boolean);
  const said = lines.find((line) => /^(error|fatal):/i.test(line)) ?? lines[0] ?? 'git gave no reason';
  return `${said.replace(/^(error|fatal):\s*/i, '').replace(/\.$/, '').slice(0, 300)}.`;
}

const text = async (git: GitRunner, cwd: string, args: string[]): Promise<string> => {
  const result = await git.run(cwd, args);
  return result.code === 0 ? result.stdout.trim() : '';
};

/** The folder's git directory, as a full path. */
export async function gitDirOf(git: GitRunner, folder: string): Promise<string | undefined> {
  return (await text(git, folder, ['rev-parse', '--absolute-git-dir'])) || undefined;
}

/** What is changed in a folder and not committed: tracked changes, staged changes and files git does not ignore. */
export async function uncommitted(git: GitRunner, folder: string): Promise<string[]> {
  const status = await git.run(folder, ['status', '--porcelain', '-z', '--untracked-files=all']);
  const entries = status.stdout.split('\0').filter(Boolean);
  const files: string[] = [];
  for (let at = 0; at < entries.length; at++) {
    files.push(entries[at].slice(3));
    // (a rename or copy is followed by its old name, which is not a file of its own)
    if (/^[RC]|^.[RC]/.test(entries[at])) {
      at++;
    }
  }
  return files;
}

/**
 * Keeps the folder's files exactly as they are now as a commit of Relay's own, under `refs/relay/kept/…`, before
 * Relay undoes something there (a half-made merge, a move cut short). Made with an index of its own, so the folder,
 * its index and its branch are not touched. Returns the ref, or undefined when the files are what is committed
 * already (nothing to keep).
 */
export async function keep(given: GitRunner, folder: string, why: string, now = Date.now()): Promise<string | undefined> {
  const git = hookless(given);
  const head = await text(git, folder, ['rev-parse', '-q', '--verify', 'HEAD']);
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-keep-'));
  try {
    const env = { GIT_INDEX_FILE: path.join(scratch, 'index') };
    if (head && (await git.run(folder, ['read-tree', head], { env })).code !== 0) {
      return undefined;
    }
    await git.run(folder, ['add', '-A', '--ignore-errors'], { env, ...SLOW });
    const made = (await git.run(folder, ['write-tree'], { env })).stdout.trim();
    if (!made || (head && made === (await text(git, folder, ['rev-parse', `${head}^{tree}`])))) {
      return undefined;
    }
    const commit = (await git.run(folder, [...AS_RELAY, 'commit-tree', made, ...(head ? ['-p', head] : []), '-m', `Relay: the folder as it was before ${why}`])).stdout.trim();
    if (!commit) {
      return undefined;
    }
    const ref = `refs/relay/kept/${now}-${commit.slice(0, 7)}`;
    return (await git.run(folder, ['update-ref', ref, commit])).code === 0 ? ref : undefined;
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
}

/** A git operation somebody left half way in a folder, and the command that gives it up. */
const HALF_WAY: [marker: string, what: string, abort: string[]][] = [
  ['rebase-merge', 'a rebase', ['rebase', '--abort']],
  ['rebase-apply', 'a rebase', ['rebase', '--abort']],
  ['MERGE_HEAD', 'a merge', ['merge', '--abort']],
  ['CHERRY_PICK_HEAD', 'a cherry-pick', ['cherry-pick', '--abort']],
  ['REVERT_HEAD', 'a revert', ['revert', '--abort']],
];

export interface PutRight {
  /** What was done, each in a plain sentence; empty when the folder was right already. */
  did: string[];
  /** Where the folder's files as they were found are kept, when anything was undone. */
  kept?: string;
  /** Why it could not be put right, when it could not. */
  problem?: string;
}

/**
 * Puts the project folder right before a merge: on its main branch, with no git operation left half way.
 *
 * - A merge, rebase, cherry-pick or revert left under way is given up (`git merge --abort` and the like). The files
 *   as they were found are kept first (`keep`), so nothing somebody was in the middle of is lost.
 * - Another branch checked out, or a single commit with no branch: `git checkout <main>`. What is uncommitted comes
 *   along when git can carry it; when it cannot, it is committed where it is (on that branch, or on a branch made
 *   for it, `relay/kept-…`) as "Changes made outside Relay", and then main is checked out. Commits on no branch get
 *   a branch, so they are not lost either.
 */
export async function putRight(given: GitRunner, folder: string, main: string): Promise<PutRight> {
  const git = hookless(given);
  const did: string[] = [];
  let kept: string | undefined;
  const gitDir = await gitDirOf(git, folder);
  if (!gitDir) {
    return { did, problem: 'the project folder is not in git' };
  }
  for (const [marker, what, abort] of HALF_WAY) {
    if (!fs.existsSync(path.join(gitDir, marker))) {
      continue;
    }
    kept ??= await keep(git, folder, `Relay gave up ${what} left half way`);
    let gone = await git.run(folder, [...NO_HOOKS, ...abort], SLOW);
    if (gone.code !== 0 && fs.existsSync(path.join(gitDir, marker))) {
      // (git would not give it up its own way: the index and files go back to what is committed, which `keep` has a copy of)
      gone = await git.run(folder, [...NO_HOOKS, 'reset', '--merge'], SLOW);
      if (fs.existsSync(path.join(gitDir, marker))) {
        await git.run(folder, [...NO_HOOKS, 'reset', '--hard'], SLOW);
        fs.rmSync(path.join(gitDir, marker), { recursive: true, force: true });
      }
    }
    did.push(`Gave up ${what} that was left half way in the folder`);
  }
  if ((await git.run(folder, ['rev-parse', '-q', '--verify', `refs/heads/${main}`])).code !== 0) {
    return { did, kept, problem: `the project has no branch named ${main} any more` };
  }
  const branch = await text(git, folder, ['symbolic-ref', '-q', '--short', 'HEAD']);
  if (branch === main) {
    return { did, kept };
  }
  const head = await text(git, folder, ['rev-parse', '-q', '--verify', 'HEAD']);
  let from = branch;
  if (!branch && head && !(await text(git, folder, ['for-each-ref', '--contains', head, '--format=%(refname)', 'refs/heads']))) {
    // (commits on no branch: given one, so leaving them loses nothing)
    from = `relay/kept-${head.slice(0, 7)}`;
    await git.run(folder, ['branch', '-f', from, head]);
    did.push(`Kept the commit that was checked out with no branch as the branch ${from}`);
  }
  let moved = await git.run(folder, [...NO_HOOKS, 'checkout', '-q', main], SLOW);
  if (moved.code !== 0 && (await uncommitted(git, folder)).length) {
    // What is uncommitted cannot come along: it is committed where it is, then main is checked out
    kept ??= await keep(git, folder, `Relay returned it to ${main}`);
    if (!branch) {
      from = from || `relay/kept-${(head || 'work').slice(0, 7)}`;
      await git.run(folder, [...NO_HOOKS, 'checkout', '-q', '-B', from], SLOW);
    }
    await git.run(folder, ['add', '-A', '--ignore-errors'], SLOW);
    const committed = await git.run(folder, [...NO_HOOKS, ...AS_RELAY, 'commit', '--no-verify', '-q', '-m', (await fitMessage(git, folder, { type: 'chore', title: OUTSIDE_MESSAGE })).message], SLOW);
    if (committed.code === 0) {
      did.push(`Committed what was uncommitted on ${from} there, as "${OUTSIDE_MESSAGE}"`);
    }
    moved = await git.run(folder, [...NO_HOOKS, 'checkout', '-q', main], SLOW);
  }
  if (moved.code !== 0) {
    return { did, kept, problem: `the project folder could not be returned to ${main}: ${gitSaid(moved)}` };
  }
  did.push(from ? `Returned the folder from the branch ${from} to ${main}; ${from} is kept` : `Returned the folder to ${main}`);
  return { did, kept };
}

/**
 * Entries under `.relay/` left staged in the project's index after Relay's records moved out of it (the move's
 * `git rm --cached` was refused where an entry differed from both the commit and the file: tiktok, 2026-11-29).
 * They are Relay's own leftovers, not anybody's work: taken out of the index, files untouched. Only when the
 * commit checked out no longer holds `.relay/` (the move's commit is made); returns how many were taken out.
 */
export async function unstageRelay(given: GitRunner, folder: string): Promise<number> {
  const git = hookless(given);
  const staged = (await git.run(folder, ['ls-files', '-z', '--', '.relay'])).stdout.split('\0').filter(Boolean);
  if (!staged.length) {
    return 0;
  }
  const head = await text(git, folder, ['rev-parse', '-q', '--verify', 'HEAD']);
  if (!head || (await text(git, folder, ['ls-tree', '-r', '--name-only', head, '--', '.relay']))) {
    return 0;
  }
  // (`-f` with `--cached` only ever touches the index: without it git refuses an entry that differs from both the commit and the file)
  const gone = await git.run(folder, ['rm', '-r', '-q', '-f', '--cached', '--ignore-unmatch', '--', '.relay']);
  return gone.code === 0 ? staged.length : 0;
}

export interface OutsideCommit {
  /** The commit Relay made, in full and short. */
  commit: string;
  short: string;
  files: string[];
  /** New files that were not committed, each with why: it looks like a secret, or it is larger than 20 MB. */
  left?: { file: string; why: 'secret' | 'large' }[];
}

/**
 * Commits what was changed in the project folder outside Relay (another tool, the running product): tracked
 * changes, staged changes and new files git does not ignore, in one commit on the branch checked out, named
 * "Changes made outside Relay", with the files listed. Relay's name, no hooks, never asked first. Undefined when
 * there is nothing to commit; a problem when something could not be committed.
 */
export async function commitOutside(given: GitRunner, folder: string): Promise<OutsideCommit | { problem: string } | undefined> {
  const git = hookless(given);
  if (!(await uncommitted(git, folder)).length) {
    return undefined;
  }
  // A new file that looks like a secret (`.env`, a key, credentials) or is larger than 20 MB is never committed by
  // Relay: it is left where it is, and named in the repository's own `.git/info/exclude`, so it neither stops the
  // merge nor is committed by the next one. Said with the commit (`left`)
  const untracked = (await git.run(folder, ['ls-files', '--others', '--exclude-standard', '-z'], SLOW)).stdout.split('\0').filter(Boolean);
  const left = untracked.flatMap((file) => ((why) => (why ? [{ file, why }] : []))(leftOut(folder, file)));
  if (left.length) {
    const gitDir = await gitDirOf(git, folder);
    const common = gitDir ? (await text(git, folder, ['rev-parse', '--git-common-dir'])) || gitDir : '';
    if (common) {
      const exclude = path.join(path.resolve(folder, common), 'info', 'exclude');
      fs.mkdirSync(path.dirname(exclude), { recursive: true });
      const had = fs.existsSync(exclude) ? fs.readFileSync(exclude, 'utf8') : '';
      fs.writeFileSync(exclude, `${had}${had && !had.endsWith('\n') ? '\n' : ''}${left.map((one) => `/${one.file.replace(/([*?[\\\]!#])/g, '\\$1')}`).join('\n')}\n`);
    }
    if (!(await uncommitted(git, folder)).length) {
      return undefined;
    }
  }
  await git.run(folder, ['add', '-A', '--ignore-errors'], SLOW);
  const files = (await git.run(folder, ['diff', '--cached', '--name-only', '-z'])).stdout.split('\0').filter(Boolean);
  if (files.length) {
    const listed = files.slice(0, 50).map((file) => `- ${file}`);
    const body = [...listed, ...(files.length > listed.length ? [`- and ${files.length - listed.length} more`] : [])].join('\n');
    // (its subject is a Conventional Commit's, held to the project's own rule like every commit of Relay's: `fitMessage`)
    const committed = await git.run(folder, [...NO_HOOKS, ...AS_RELAY, 'commit', '--no-verify', '-q', '-m', (await fitMessage(git, folder, { type: 'chore', title: OUTSIDE_MESSAGE, body, files })).message], SLOW);
    if (committed.code !== 0) {
      return { problem: `what was changed in the folder outside Relay could not be committed: ${gitSaid(committed)}` };
    }
  }
  const still = await uncommitted(git, folder);
  if (still.length) {
    return { problem: `${still.length === 1 ? 'a file' : `${still.length} files`} in the folder could not be committed (${still.slice(0, 3).join(', ')}${still.length > 3 ? ', …' : ''})` };
  }
  if (!files.length) {
    return undefined;
  }
  const commit = await text(git, folder, ['rev-parse', 'HEAD']);
  return { commit, short: commit.slice(0, 7), files, ...(left.length ? { left } : {}) };
}

/** What Relay kept of a folder before it undid something there (`keep`) is kept this long. */
const KEPT_DAYS = 14;

/** Removes the `refs/relay/kept/…` of a project that are older than two weeks (their name begins with when they were made). Returns how many went. */
export async function pruneKept(given: GitRunner, folder: string, now = Date.now()): Promise<number> {
  const git = hookless(given);
  const listed = await git.run(folder, ['for-each-ref', '--format=%(refname)', 'refs/relay/kept']);
  let gone = 0;
  for (const ref of listed.code === 0 ? listed.stdout.split('\n').map((line) => line.trim()).filter(Boolean) : []) {
    const made = Number(/^refs\/relay\/kept\/(\d+)-/.exec(ref)?.[1] ?? NaN);
    if (Number.isFinite(made) && now - made > KEPT_DAYS * 24 * 60 * 60_000 && (await git.run(folder, ['update-ref', '-d', ref])).code === 0) {
      gone++;
    }
  }
  return gone;
}

/** A new file that is not to be committed by Relay as an outside change: it looks like a secret, or it is larger than 20 MB. */
export const OUTSIDE_MAX_BYTES = 20 * 1024 * 1024;
export function leftOut(folder: string, file: string): 'secret' | 'large' | undefined {
  const name = path.posix.basename(file.replace(/\\/g, '/'));
  if ((/^\.env(\..+)?$/.test(name) && name !== '.env.example') || /\.(pem|key)$/i.test(name) || /^id_rsa/.test(name) || /credentials.*\.json$/i.test(name)) {
    return 'secret';
  }
  try {
    return fs.statSync(path.join(folder, file)).size > OUTSIDE_MAX_BYTES ? 'large' : undefined;
  } catch {
    return undefined;
  }
}
