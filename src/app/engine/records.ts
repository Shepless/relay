import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';

/**
 * A project's records kept outside it (docs/plans/relay-app.md, A.4b): `~/.relay/projects/<id>/records/`, its own
 * git repository, written only by Relay. The project's git then holds only the product.
 */
const RELAY_AUTHOR = ['-c', 'user.name=Relay', '-c', 'user.email=relay@relay.local', '-c', 'commit.gpgsign=false'];

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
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

/** What changed since the last commit, as the files' names: what a commit's message says when nobody gave one. */
function changedNames(dir: string): string[] {
  return git(dir, ['status', '--porcelain', '--untracked-files=all'])
    .split('\n')
    .filter(Boolean)
    .map((line) => line.slice(3).trim());
}

/**
 * Commits the records a moment after they settle, whoever wrote them (the agents' tools, the owner's screens).
 * The message names the files; who and why are added with each step's record in stage 3 (C.2).
 */
export class RecordsCommitter {
  private timer: ReturnType<typeof setTimeout> | undefined;
  private watcher: fs.FSWatcher | undefined;

  constructor(private readonly dir: string, private readonly log: { warn(event: string, facts?: unknown): void } = { warn: () => undefined }, private readonly settleMs = 1000) {}

  start(): void {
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
    this.commitNow();
  }

  soon(): void {
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.commitNow(), this.settleMs);
  }

  commitNow(note?: string): boolean {
    try {
      const names = changedNames(this.dir);
      if (!names.length) {
        return false;
      }
      return commitRecords(this.dir, note ?? `Relay: updated ${names.length === 1 ? names[0] : `${names.length} files (${names.slice(0, 3).join(', ')}${names.length > 3 ? ', …' : ''})`}`);
    } catch (error) {
      this.log.warn('records.commit_failed', { message: String(error) });
      return false;
    }
  }

  stop(): void {
    clearTimeout(this.timer);
    this.watcher?.close();
    this.commitNow();
  }
}

/**
 * Moves a project's `.relay/` into its records, once (A.4b):
 * 1. its files, committed or not, are copied in and committed there, naming the project commit they came from;
 * 2. the project gets one commit that removes `.relay/` and adds it to `.gitignore`, touching nothing else the
 *    owner has staged or changed;
 * 3. the project's earlier history of `.relay/` stays in its own git log.
 * Returns what was done, or why nothing was.
 */
export function moveRecordsOutOfProject(project: string, dir: string): { moved: true; files: number } | { moved: false; reason: string } {
  const source = path.join(project, '.relay');
  if (!fs.existsSync(source)) {
    return { moved: false, reason: 'no .relay folder' };
  }
  ensureRecordsRepo(dir);
  const hasCommits = (() => {
    try {
      git(dir, ['rev-parse', '-q', '--verify', 'HEAD']);
      return true;
    } catch {
      return false;
    }
  })();
  if (hasCommits) {
    return { moved: false, reason: 'the records already hold this project’s files' };
  }
  fs.cpSync(source, dir, { recursive: true, filter: (from) => path.basename(from) !== '.git' });
  const head = (() => {
    try {
      return git(project, ['rev-parse', '--short', 'HEAD']).trim();
    } catch {
      return 'no commit yet';
    }
  })();
  commitRecords(dir, `Imported from the project at ${head}`);
  const files = git(dir, ['ls-files']).split('\n').filter(Boolean).length;

  // The project: .relay/ out of git and off the disk, and ignored from now on
  const tracked = git(project, ['ls-files', '--', '.relay']).trim().length > 0;
  if (tracked) {
    git(project, ['rm', '-r', '-q', '--cached', '--', '.relay']);
  }
  fs.rmSync(source, { recursive: true, force: true });
  const ignore = path.join(project, '.gitignore');
  const ignored = fs.existsSync(ignore) ? fs.readFileSync(ignore, 'utf8') : '';
  if (!/^\/?\.relay\/?\s*$/m.test(ignored)) {
    fs.writeFileSync(ignore, `${ignored}${ignored && !ignored.endsWith('\n') ? '\n' : ''}# Relay keeps its records outside the project\n.relay/\n`);
  }
  git(project, ['add', '--', '.gitignore']);
  git(project, [...RELAY_AUTHOR, 'commit', '-q', '-m', 'Relay: moved its records out of the project', '--', '.gitignore', ...(tracked ? ['.relay'] : [])]);
  return { moved: true, files };
}
