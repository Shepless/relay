import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { FileChange } from '../../shared/contracts/changes';
import { relativeInside } from '../../shared/contracts/changes';
import type { GitRunner } from '../git/Git';
import type { LogFacts, RuntimeLog } from '../store/StoreCore';

/** Left out of Relay's own record of a folder that is not in git: what is generated or fetched, not written. */
const NOT_RECORDED = ['node_modules/', '.git/', 'dist/', 'build/', 'out/', 'target/', '.venv/', 'venv/', '__pycache__/', '.next/', '.cache/', '.DS_Store', '*.log'];
/** A folder outside git with more files than this (after the list above) is not recorded. */
const MAX_RECORDED_FILES = 20_000;

let instances = 0;
let home: string | undefined;
/** Where this Relay keeps each folder's index between snapshots: its own, so two Relays never wait on each other's; gone when it closes. */
function indexHome(): string {
  if (!home || !fs.existsSync(home)) {
    const made = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-index-'));
    home = made;
    process.once('exit', () => fs.rmSync(made, { recursive: true, force: true }));
  }
  return home;
}

/**
 * What a run changed, read from git (brief, section 10.1). A snapshot is a git tree of the folder
 * as it is on disk, tracked and untracked files alike, built in a scratch index so the user's own
 * index and working files are never touched. Two snapshots give a diff. There is no file watching
 * and no attribution: a diff is between two states of one folder.
 */
export class Changes {
  private readonly git: GitRunner;
  /** Folders outside git that Relay keeps its own record of, and those it found too large to. */
  private readonly records = new Map<string, Record<string, string> | 'too_large'>();
  private readonly inside = new Map<string, { at: number; yes: boolean }>();
  private readonly prefixes = new Map<string, { at: number; prefix: string }>();
  /** Each folder's snapshots in order: the last one asked for, and one that has not begun yet. */
  private readonly lines = new Map<string, { last: Promise<void>; waiting?: Promise<string | undefined> }>();
  private readonly instance = ++instances;

  /**
   * `recordsHome`: where Relay keeps its own record of folders that are not in git, so that "what
   * changed", undo and the read-only check work the same in every folder. Without it, a folder
   * outside git has no snapshots.
   */
  constructor(
    private readonly real: GitRunner,
    private readonly log: RuntimeLog,
    private readonly recordsHome?: string,
    private readonly maxRecordedFiles = MAX_RECORDED_FILES,
  ) {
    // Every git command below goes through here, so a folder outside git is handled in one place
    this.git = { run: async (cwd, args, options = {}) => this.real.run(cwd, args, { ...options, env: { ...((await this.recordOf(cwd)) ?? {}), ...(options.env ?? {}) } }) };
  }

  /** Why a folder has no snapshots, for saying so plainly: it is in neither git nor Relay's own record. */
  async untracked(folder: string): Promise<'too_large' | 'no_record' | undefined> {
    if (await this.inGit(folder)) {
      return undefined;
    }
    const record = await this.recordOf(folder);
    return record ? undefined : this.records.get(folder) === 'too_large' ? 'too_large' : 'no_record';
  }

  private async inGit(folder: string): Promise<boolean> {
    // (asked before every git command, so the answer is kept for a moment)
    const known = this.inside.get(folder);
    if (known && Date.now() - known.at < 5000) {
      return known.yes;
    }
    const inside = await this.real.run(folder, ['rev-parse', '--is-inside-work-tree']);
    const yes = inside.code === 0 && inside.stdout.trim() === 'true';
    this.inside.set(folder, { at: Date.now(), yes });
    return yes;
  }

  /**
   * For a folder that is not in git: the environment that points git at Relay's own record of it,
   * kept outside the folder (nothing is added to the folder itself). Made on first use. A folder
   * with more files than Relay will copy is left without one.
   */
  private async recordOf(folder: string): Promise<Record<string, string> | undefined> {
    if (!this.recordsHome || (await this.inGit(folder))) {
      return undefined;
    }
    const known = this.records.get(folder);
    if (known) {
      return known === 'too_large' ? undefined : known;
    }
    let real = folder;
    try {
      real = await fs.promises.realpath(folder);
    } catch {
      return undefined;
    }
    const dir = path.join(this.recordsHome, createHash('sha256').update(real).digest('hex').slice(0, 20));
    const env = { GIT_DIR: dir, GIT_WORK_TREE: real };
    try {
      if (!fs.existsSync(path.join(dir, 'HEAD'))) {
        await fs.promises.mkdir(dir, { recursive: true });
        const made = await this.real.run(real, ['init', '-q', '--bare', dir]);
        if (made.code !== 0) {
          return undefined;
        }
        await fs.promises.mkdir(path.join(dir, 'info'), { recursive: true });
        await fs.promises.writeFile(path.join(dir, 'info', 'exclude'), `${NOT_RECORDED.join('\n')}\n`);
      }
      // Counted before anything is copied: a chat opened on a home folder must not copy it all
      const listed = await this.real.run(real, ['ls-files', '--others', '--cached', '--exclude-standard', '-z'], { env, timeoutMs: 30_000 });
      const count = listed.code === 0 ? listed.stdout.split('\0').length - 1 : Number.POSITIVE_INFINITY;
      if (count > this.maxRecordedFiles) {
        this.records.set(folder, 'too_large');
        this.log.warn('changes.folder_too_large', { files: Number.isFinite(count) ? count : -1 });
        return undefined;
      }
    } catch {
      return undefined;
    }
    this.records.set(folder, env);
    return env;
  }

  /**
   * The folder's state as a tree id; undefined when the folder has no snapshots (see `untracked`) or git fails.
   * Snapshots of one folder are taken one after another, and callers that ask while one is still
   * waiting its turn share it: it has not looked at the folder yet, so it is as fresh as their own would be.
   */
  snapshot(folder: string, facts: LogFacts = {}): Promise<string | undefined> {
    const line = this.lines.get(folder) ?? { last: Promise.resolve() };
    this.lines.set(folder, line);
    if (line.waiting) {
      return line.waiting;
    }
    const mine: Promise<string | undefined> = line.last.then(() => {
      line.waiting = undefined;
      return this.snapshotNow(folder, facts);
    });
    line.waiting = mine;
    line.last = mine.then(
      () => undefined,
      () => undefined,
    );
    return mine;
  }

  private async snapshotNow(folder: string, facts: LogFacts): Promise<string | undefined> {
    if (!(await this.inGit(folder)) && !(await this.recordOf(folder))) {
      this.log.info('changes.no_snapshot', facts);
      return undefined;
    }
    // The index is kept between snapshots: git remembers each file's size and time in it, so the
    // next `add` reads only the files that changed since, not every file in the folder
    const kept = path.join(indexHome(), `${this.instance}-${createHash('sha256').update(folder).digest('hex').slice(0, 20)}`);
    const take = async (): Promise<string | undefined> => {
      const env = { GIT_INDEX_FILE: kept };
      if (!fs.existsSync(kept)) {
        // (fails in a repository without commits: the index then starts empty)
        await this.git.run(folder, ['read-tree', 'HEAD'], { env });
      }
      const add = await this.git.run(folder, ['add', '-A', '--', '.'], { env });
      if (add.code !== 0) {
        return undefined;
      }
      const tree = await this.git.run(folder, await this.writeTreeArgs(folder), { env });
      return tree.code === 0 ? tree.stdout.trim() : undefined;
    };
    let tree = await take();
    if (!tree) {
      // (a kept index that git can no longer use, or a lock left by a git that was killed: started again)
      await fs.promises.rm(kept, { force: true });
      await fs.promises.rm(`${kept}.lock`, { force: true });
      tree = await take();
    }
    if (!tree) {
      this.log.info('changes.no_snapshot', facts);
    }
    return tree;
  }

  /** The files that were renamed or moved between a snapshot and the folder as it is now. */
  async renames(folder: string, from: string): Promise<{ from: string; to: string }[]> {
    const now = await this.snapshot(folder);
    if (!now) {
      return [];
    }
    const shown = await this.git.run(folder, ['diff-tree', '-r', '-M', '--diff-filter=R', '--name-status', '-z', from, now]);
    const parts = shown.code === 0 ? shown.stdout.split('\0') : [];
    const out: { from: string; to: string }[] = [];
    // (each rename is three fields: its score, the old path, the new path)
    for (let at = 0; at + 2 < parts.length; at += 3) {
      if (parts[at].startsWith('R')) {
        out.push({ from: parts[at + 1], to: parts[at + 2] });
      }
    }
    return out;
  }

  /** Keeps a snapshot from being pruned by git's garbage collection, under a ref of Relay's own. */
  async pin(folder: string, name: string, tree: string): Promise<void> {
    const commit = await this.git.run(folder, ['commit-tree', tree, '-m', 'relay snapshot'], {
      env: { GIT_AUTHOR_NAME: 'Relay', GIT_AUTHOR_EMAIL: 'relay@localhost', GIT_COMMITTER_NAME: 'Relay', GIT_COMMITTER_EMAIL: 'relay@localhost' },
    });
    if (commit.code === 0) {
      await this.git.run(folder, ['update-ref', `refs/relay/${name}`, commit.stdout.trim()]);
    }
  }

  async unpin(folder: string, name: string): Promise<void> {
    await this.git.run(folder, ['update-ref', '-d', `refs/relay/${name}`]);
  }

  /** Drops cached state and scratch index for a folder that has been removed (e.g. a deleted worktree). */
  forget(folder: string): void {
    this.records.delete(folder);
    this.inside.delete(folder);
    this.prefixes.delete(folder);
    this.lines.delete(folder);
    if (home) {
      const kept = path.join(home, `${this.instance}-${createHash('sha256').update(folder).digest('hex').slice(0, 20)}`);
      void fs.promises.rm(kept, { force: true }).catch(() => undefined);
      void fs.promises.rm(`${kept}.lock`, { force: true }).catch(() => undefined);
    }
  }

  /** The files that differ between two snapshots, with line counts. */
  async diff(folder: string, from: string, to: string): Promise<FileChange[]> {
    if (from === to) {
      return [];
    }
    const [status, counts] = await Promise.all([
      this.git.run(folder, ['diff-tree', '-r', '--no-renames', '--name-status', '-z', from, to]),
      this.git.run(folder, ['diff-tree', '-r', '--no-renames', '--numstat', '-z', from, to]),
    ]);
    if (status.code !== 0 || counts.code !== 0) {
      return [];
    }
    const lines = new Map<string, { added: number | null; removed: number | null }>();
    for (const record of counts.stdout.split('\0')) {
      const match = /^(\d+|-)\t(\d+|-)\t(.+)$/s.exec(record);
      if (match) {
        lines.set(match[3], { added: match[1] === '-' ? null : Number(match[1]), removed: match[2] === '-' ? null : Number(match[2]) });
      }
    }
    const fields = status.stdout.split('\0');
    const changes: FileChange[] = [];
    for (let i = 0; i + 1 < fields.length; i += 2) {
      const file = fields[i + 1];
      const count = lines.get(file) ?? { added: null, removed: null };
      changes.push({ path: file, status: fields[i] === 'A' ? 'added' : fields[i] === 'D' ? 'deleted' : 'modified', ...count });
    }
    return changes.sort((a, b) => a.path.localeCompare(b.path));
  }

  /** A file's text as it was in a snapshot; undefined when the snapshot does not have it. */
  async fileAt(folder: string, tree: string, file: string): Promise<string | undefined> {
    const inside = relativeInside(folder, file);
    if (!inside) {
      return undefined;
    }
    const shown = await this.git.run(folder, ['cat-file', 'blob', `${tree}:${inside}`]);
    return shown.code === 0 ? shown.stdout : undefined;
  }

  /**
   * Undo: puts one file back as it was in the snapshot (removing it when the snapshot does not have
   * it). Refused for a path outside the folder. The user's index is not touched.
   */
  async restoreFile(folder: string, tree: string, file: string): Promise<boolean> {
    const inside = relativeInside(folder, file);
    if (!inside) {
      return false;
    }
    const known = await this.git.run(folder, ['cat-file', '-e', `${tree}:${inside}`]);
    if (known.code !== 0) {
      await fs.promises.rm(path.join(folder, inside), { force: true });
      return true;
    }
    const done = await this.withIndex(folder, tree, async (env) => (await this.git.run(folder, ['checkout-index', '-f', '--', inside], { env })).code === 0);
    return done === true;
  }

  /** Keep: a new snapshot equal to `tree` except that one file is as it is on disk now. */
  async keepFile(folder: string, tree: string, file: string): Promise<string | undefined> {
    const inside = relativeInside(folder, file);
    if (!inside) {
      return undefined;
    }
    return this.withIndex(folder, tree, async (env) => {
      const add = await this.git.run(folder, ['add', '-A', '--', inside], { env });
      if (add.code !== 0) {
        return undefined;
      }
      const written = await this.git.run(folder, await this.writeTreeArgs(folder), { env });
      return written.code === 0 ? written.stdout.trim() : undefined;
    });
  }

  private async writeTreeArgs(folder: string): Promise<string[]> {
    const prefix = await this.prefix(folder);
    return prefix ? ['write-tree', `--prefix=${prefix}`] : ['write-tree'];
  }

  /** The folder's path inside its repository ('' at the top), as `write-tree --prefix` wants it. */
  private async prefix(folder: string): Promise<string> {
    // (asked for every snapshot, so the answer is kept for a moment, as whether the folder is in git is)
    const known = this.prefixes.get(folder);
    if (known && Date.now() - known.at < 5000) {
      return known.prefix;
    }
    const shown = await this.git.run(folder, ['rev-parse', '--show-prefix']);
    if (shown.code !== 0) {
      return '';
    }
    const prefix = shown.stdout.trim();
    this.prefixes.set(folder, { at: Date.now(), prefix });
    return prefix;
  }

  /** Runs `work` with a scratch index, started from `tree`. */
  private async withIndex<T>(folder: string, tree: string, work: (env: Record<string, string>) => Promise<T | undefined>): Promise<T | undefined> {
    // (in git, or in Relay's own record of a folder that is not)
    if (!(await this.inGit(folder)) && !(await this.recordOf(folder))) {
      return undefined;
    }
    const scratch = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'relay-index-'));
    const env = { GIT_INDEX_FILE: path.join(scratch, 'index') };
    try {
      const prefix = await this.prefix(folder);
      const read = await this.git.run(folder, prefix ? ['read-tree', `--prefix=${prefix}`, tree] : ['read-tree', tree], { env });
      if (read.code !== 0) {
        return undefined;
      }
      return await work(env);
    } finally {
      await fs.promises.rm(scratch, { recursive: true, force: true });
    }
  }
}
