import { execFile, execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

/**
 * The longest an engine's stop waits for its last records commit. Whatever is not committed by then is committed by
 * the next start (`RecordsCommitter.start` commits anything uncommitted), so nothing is lost by giving up.
 */
export const RECORDS_STOP_LIMIT_MS = 3_000;

/**
 * The longest an engine waits for its runtime to stop (`state.quit` in main.ts), past which it leaves
 * the rest as a crash would and releases its lock. `freezeAll` (src/runtime/sessions/sessionClose.ts) usually takes
 * at most 9 s (stop signal 2 s + last output 2 s per chat, in parallel, then chats still starting 5 s), but its
 * unraced waits can take longer: a runner's session close up to 8 s (`AcpAdapter.close`) and its processes up to
 * 5 s per signal round (`ProcessRegistry.closeSession`, SIGTERM 3 s + SIGKILL 2 s, browsers after), about 27 s in
 * all. Bounding it here makes the engine's worst case this number, whatever those steps do.
 */
export const ENGINE_FREEZE_LIMIT_MS = 15_000;

/** Waits for `work` at most `limitMs`: true when it settled in time. What it was doing goes on, unwaited. */
export async function settledWithin(work: Promise<unknown>, limitMs: number): Promise<boolean> {
  let limit: ReturnType<typeof setTimeout> | undefined;
  const gaveUp = Symbol('gave up');
  const timedOut = new Promise<typeof gaveUp>((resolve) => (limit = setTimeout(() => resolve(gaveUp), limitMs)));
  try {
    return (await Promise.race([work.then(() => true, () => true), timedOut])) !== gaveUp;
  } finally {
    clearTimeout(limit);
  }
}

/**
 * A project's records kept outside it (docs/plans/relay-app.md, A.4b): `~/.relay/projects/<id>/records/`, its own
 * git repository, written only by Relay. The project's git then holds only the product.
 */
const RELAY_AUTHOR = ['-c', 'user.name=Relay', '-c', 'user.email=relay@relay.local', '-c', 'commit.gpgsign=false'];

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
}

async function gitAsync(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await execFileAsync('git', args, { cwd, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });
  return stdout;
}

/** The records folder, as a git repository of its own (made the first time). */
export function ensureRecordsRepo(dir: string): void {
  fs.mkdirSync(dir, { recursive: true });
  if (!fs.existsSync(path.join(dir, '.git'))) {
    git(dir, ['init', '-q', '-b', 'main']);
  }
}

/** Commits whatever changed in the records, with this message. False when nothing had changed. */
export function commitRecords(dir: string, message: string): boolean {
  git(dir, ['add', '-A']);
  if (!git(dir, ['status', '--porcelain']).trim()) {
    return false;
  }
  git(dir, [...RELAY_AUTHOR, 'commit', '-q', '-m', message]);
  return true;
}

async function commitRecordsAsync(dir: string, message: string): Promise<boolean> {
  await gitAsync(dir, ['add', '-A']);
  if (!(await gitAsync(dir, ['status', '--porcelain'])).trim()) {
    return false;
  }
  await gitAsync(dir, [...RELAY_AUTHOR, 'commit', '-q', '-m', message]);
  return true;
}

/** What changed since the last commit, as the files' names: what a commit's message says when nobody gave one. */
async function changedNamesAsync(dir: string): Promise<string[]> {
  return (await gitAsync(dir, ['status', '--porcelain', '--untracked-files=all']))
    .split('\n')
    .filter(Boolean)
    .map((line) => line.slice(3).trim());
}

/**
 * Commits the records a moment after they settle, whoever wrote them (the agents' tools, the owner's screens).
 * Runs git asynchronously on a serialized queue so it never blocks the engine thread.
 */
export class RecordsCommitter {
  private timer: ReturnType<typeof setTimeout> | undefined;
  private watcher: fs.FSWatcher | undefined;
  private queue: Promise<unknown> = Promise.resolve();
  private stopped = false;

  constructor(private readonly dir: string, private readonly log: { warn(event: string, facts?: unknown): void } = { warn: () => undefined }, private readonly settleMs = 1000) {}

  start(): void {
    this.stopped = false;
    ensureRecordsRepo(this.dir);
    try {
      this.watcher = fs.watch(this.dir, { recursive: true }, (_event, name) => {
        if (name && !String(name).split(path.sep).includes('.git')) {
          this.soon();
        }
      });
    } catch (error) {
      this.log.warn('records.watch_failed', { message: String(error) });
    }
    if (fs.readdirSync(this.dir).some((entry) => entry !== '.git')) {
      void this.commitNow();
    }
  }

  soon(): void {
    if (this.stopped) {
      return;
    }
    clearTimeout(this.timer);
    this.timer = setTimeout(() => void this.commitNow(), this.settleMs);
  }

  commitNow(note?: string): Promise<boolean> {
    const next = this.queue.then(async () => {
      try {
        const names = await changedNamesAsync(this.dir);
        if (!names.length) {
          return false;
        }
        return await commitRecordsAsync(this.dir, note ?? `Relay: updated ${names.length === 1 ? names[0] : `${names.length} files (${names.slice(0, 3).join(', ')}${names.length > 3 ? ', …' : ''})`}`);
      } catch (error) {
        this.log.warn('records.commit_failed', { message: String(error) });
        return false;
      }
    });
    this.queue = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  /** Stops watching and commits what is left, waiting at most `limitMs`: the next start commits whatever this did not. */
  async stop(limitMs = RECORDS_STOP_LIMIT_MS): Promise<void> {
    this.stopped = true;
    clearTimeout(this.timer);
    this.timer = undefined;
    this.watcher?.close();
    this.watcher = undefined;
    if (!(await settledWithin(this.commitNow(), limitMs))) {
      this.log.warn('records.stop_gave_up', { limitMs });
    }
  }
}

/**
 * Moves a project's records out of it, into Relay's own folder (A.4b), without touching anything of the owner's:
 *
 * 1. The records are copied into Relay's folder and committed there, once. From then on Relay uses that copy.
 * 2. The project gets one commit, made only while it is in an ordinary state (a branch checked out, no merge, rebase
 *    or cherry-pick under way; otherwise it is tried again on the next start): `.relay/` no longer tracked, and a
 *    `.relay/` line in `.gitignore`. The commit is built from the project's last commit on an index of its own, so
 *    nothing the owner staged or changed goes into it, and none of the project's hooks run.
 * 3. The owner's own index and `.gitignore` are brought to match, keeping what they had staged or edited.
 * 4. Only then is `.relay/` taken off the disk (`removeLeftoverRecords`): a file another tool wrote in it since is
 *    moved into the records under `kept-from-project/` first and named in `kept`, so the folder always goes.
 */
export function moveRecordsOutOfProject(project: string, dir: string): { moved: true; files: number; /** Files of the project's `.relay/` the records did not hold, now kept in them under `kept-from-project/`. */ kept?: string[] } | { moved: false; reason: string } {
  const source = path.join(project, '.relay');
  ensureRecordsRepo(dir);
  const imported = (() => {
    try {
      git(dir, ['rev-parse', '-q', '--verify', 'HEAD']);
      return true;
    } catch {
      return false;
    }
  })();
  if (!fs.existsSync(source)) {
    return { moved: false, reason: imported ? 'moved already' : 'no .relay folder' };
  }
  // 1. Into Relay's folder, once (a move cut short before: Relay's copy is the one in use since, so it is kept)
  if (!imported) {
    copyRecordsTree(source, dir);
    const head = tryGit(project, ['rev-parse', '--short', 'HEAD'])?.trim() || 'no commit yet';
    commitRecords(dir, `Imported from the project at ${head}`);
  }
  const files = git(dir, ['ls-files']).split('\n').filter(Boolean).length;

  // 2. The project's one commit, only in an ordinary state
  const inGit = tryGit(project, ['rev-parse', '--is-inside-work-tree'])?.trim() === 'true';
  if (inGit) {
    const gitDir = path.resolve(project, git(project, ['rev-parse', '--git-dir']).trim());
    const busy = ['MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'rebase-merge', 'rebase-apply'].find((name) => fs.existsSync(path.join(gitDir, name)));
    const branch = tryGit(project, ['symbolic-ref', '-q', 'HEAD'])?.trim();
    const head = tryGit(project, ['rev-parse', '-q', '--verify', 'HEAD'])?.trim();
    if (busy || !branch || !head) {
      return { moved: false, reason: busy ? 'a merge or rebase is under way in the project; tried again on the next start' : !branch ? 'no branch is checked out in the project; tried again on the next start' : 'the project has no commit yet; tried again on the next start' };
    }
    const tracked = git(project, ['ls-tree', '-r', '--name-only', 'HEAD', '--', '.relay']).trim().length > 0;
    const line = '# Relay keeps its records outside the project\n.relay/\n';
    const withLine = (text: string) => (/^\/?\.relay\/?\s*$/m.test(text) ? text : `${text}${text && !text.endsWith('\n') ? '\n' : ''}${line}`);
    const headIgnore = tryGit(project, ['show', 'HEAD:.gitignore']) ?? '';
    const ignoreAfter = withLine(headIgnore);
    if (tracked || ignoreAfter !== headIgnore) {
      const index = path.join(gitDir, 'relay-move-index');
      const env = { ...process.env, GIT_INDEX_FILE: index };
      try {
        gitWith(project, ['read-tree', head], env);
        if (tracked) {
          gitWith(project, ['rm', '-r', '-q', '--cached', '--', '.relay'], env);
        }
        if (ignoreAfter !== headIgnore) {
          const blob = gitWith(project, ['hash-object', '-w', '--stdin'], process.env, ignoreAfter).trim();
          gitWith(project, ['update-index', '--add', '--cacheinfo', `100644,${blob},.gitignore`], env);
        }
        const tree = gitWith(project, ['write-tree'], env).trim();
        const commit = gitWith(project, ['commit-tree', tree, '-p', head, '-m', MOVED_SUBJECT], { ...process.env, GIT_AUTHOR_NAME: 'Relay', GIT_AUTHOR_EMAIL: 'relay@relay.local', GIT_COMMITTER_NAME: 'Relay', GIT_COMMITTER_EMAIL: 'relay@relay.local' }).trim();
        // (only if the branch is still where it was: nothing of the owner's is ever written over)
        git(project, ['update-ref', '-m', MOVED_SUBJECT, branch, commit, head]);
      } finally {
        fs.rmSync(index, { force: true });
      }
      // 3. The owner's own index and .gitignore, to match: what they staged or edited is kept, with the same two changes
      // (`-f`: without it git refuses an entry that differs from both the commit and the file, and leaves them ALL
      // staged; with `--cached` it only ever touches the index. What is left anyway is looked for at every start)
      if (tracked) {
        tryGit(project, ['rm', '-r', '-q', '-f', '--cached', '--ignore-unmatch', '--', '.relay']);
      }
      if (ignoreAfter !== headIgnore) {
        const staged = tryGit(project, [`show`, ':.gitignore']);
        const stagedAfter = withLine(staged ?? '');
        const blob = gitWith(project, ['hash-object', '-w', '--stdin'], process.env, stagedAfter).trim();
        git(project, ['update-index', '--add', '--cacheinfo', `100644,${blob},.gitignore`]);
        const file = path.join(project, '.gitignore');
        const onDisk = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
        if (withLine(onDisk) !== onDisk) {
          fs.writeFileSync(file, withLine(onDisk));
        }
      }
    }
  }

  // 4. Off the disk, last of all, and only what the records hold
  const left = removeLeftoverRecords(project, dir);
  if (left.removed && imported) {
    commitRecords(dir, 'Restored project records from .relay/');
  }
  return left.removed ? { moved: true, files, ...(left.kept.length ? { kept: left.kept } : {}) } : { moved: false, reason: `the project's .relay/ is kept: ${left.reason}` };
}

/** The one commit Relay makes in a project as its records leave it: a Conventional Commit subject, like every commit of Relay's in a project. */
const MOVED_SUBJECT = "chore: move Relay's records out of the project";

/** Relay's own settings files at the top of a project's records: what a copy needs, how the product is run, remote boxes, the project's settings. Kept up by Relay, never written as a record of the work. */
const OWN_SETTINGS = new Set(['worktrees.json', 'run.json', 'remotes.json', 'settings.json']);
/** What a file manager or an older Relay left there that is nobody's. */
const NOBODYS = new Set(['.DS_Store', '.gitignore']);
/** Where a file found in a project's `.relay/` that Relay's records do not hold is kept, in the records. */
export const KEPT_FROM_PROJECT = 'kept-from-project';
const isAgentFile = (rel: string) => /^agents\/[^/]+\.agent\.md$/i.test(rel);

/** Copies `.relay/` into `records/`, dereferencing valid symlinks and skipping `.git` and `NOBODYS`. */
function copyRecordsTree(fromDir: string, toDir: string, seen = new Set<string>()): void {
  let real: string;
  try {
    real = fs.realpathSync(fromDir);
  } catch {
    return;
  }
  if (seen.has(real)) {
    return;
  }
  seen.add(real);
  fs.mkdirSync(toDir, { recursive: true });
  for (const entry of fs.readdirSync(fromDir, { withFileTypes: true })) {
    if (entry.name === '.git' || NOBODYS.has(entry.name)) {
      continue;
    }
    const from = path.join(fromDir, entry.name);
    const to = path.join(toDir, entry.name);
    let stat: fs.Stats;
    try {
      stat = fs.statSync(from);
    } catch {
      continue; // (dangling symlink: nothing on disk to copy)
    }
    if (stat.isDirectory()) {
      copyRecordsTree(from, to, seen);
    } else if (stat.isFile()) {
      fs.copyFileSync(from, to);
    }
  }
}

/**
 * Takes a `.relay/` folder off the project's disk once Relay's own copy of the records is in use. It always goes
 * (rule 1: Relay keeps nothing of its own in the project), and nothing in it is lost:
 *
 * - a file the records have, the same or newer there: removed, there is nothing to lose;
 * - one of Relay's own settings files (`OWN_SETTINGS`) that is not in the records or was written after the records'
 *   copy (an older Relay still writes them in the project: tiktok's `worktrees.json`, 2026-11-30): the newer one is
 *   taken into the records, where this Relay reads it. It is never a reason to keep the folder;
 * - anything else the records do not have, or that was written after the records' copy (another tool wrote there
 *   since the move): moved into the records under `kept-from-project/`, and named in `kept` for a note to the owner.
 *
 * Not before Relay has its own copy of the records: that is the one case the folder stays.
 */
export function removeLeftoverRecords(project: string, dir: string): { removed: true; kept: string[] } | { removed: false; reason: string } {
  const source = path.join(project, '.relay');
  if (!fs.existsSync(source)) {
    return { removed: true, kept: [] };
  }
  if (!recordsImported(dir)) {
    return { removed: false, reason: 'Relay has no copy of the records yet' };
  }
  const kept: string[] = [];
  const walk = (folder: string): void => {
    for (const entry of fs.readdirSync(folder, { withFileTypes: true })) {
      const from = path.join(folder, entry.name);
      if (entry.name === '.git') {
        continue;
      }
      let stat: fs.Stats | undefined;
      try {
        stat = fs.statSync(from);
      } catch {
        continue; // (dangling symlink: nothing on disk to lose)
      }
      if (stat.isDirectory()) {
        walk(from);
        continue;
      }
      if (!stat.isFile()) {
        continue;
      }
      const rel = path.relative(source, from).split(path.sep).join('/');
      const mine = path.join(dir, rel);
      const mineExists = fs.existsSync(mine);
      let safe = false;
      try {
        safe = NOBODYS.has(entry.name) || (mineExists && (fs.readFileSync(mine).equals(fs.readFileSync(from)) || stat.mtimeMs <= fs.statSync(mine).mtimeMs));
      } catch {
        safe = false;
      }
      if (safe) {
        continue;
      }
      const restoreDirectly = OWN_SETTINGS.has(rel) || (isAgentFile(rel) && !mineExists);
      const to = restoreDirectly ? mine : path.join(dir, KEPT_FROM_PROJECT, rel);
      fs.mkdirSync(path.dirname(to), { recursive: true });
      fs.copyFileSync(from, to);
      if (!restoreDirectly) {
        kept.push(rel);
      }
    }
  };
  walk(source);
  fs.rmSync(source, { recursive: true, force: true });
  return { removed: true, kept };
}

/** Relay's own copy of a project's records has been made (its folder holds a commit). */
export function recordsImported(dir: string): boolean {
  return fs.existsSync(path.join(dir, '.git')) && tryGit(dir, ['rev-parse', '-q', '--verify', 'HEAD']) !== undefined;
}

/** A git command's output, or undefined when it fails. */
function tryGit(cwd: string, args: string[]): string | undefined {
  try {
    return git(cwd, args);
  } catch {
    return undefined;
  }
}

/** A git command with its own environment, and text given to it to read. */
function gitWith(cwd: string, args: string[], env: NodeJS.ProcessEnv, input?: string): string {
  return execFileSync('git', args, { cwd, env, input, encoding: 'utf8', stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'] });
}
