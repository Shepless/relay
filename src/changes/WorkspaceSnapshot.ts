import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as nodePath from 'node:path';

import { log } from '../utils/Logger';

/** Larger files are left out of snapshots (and so never reported). */
const MAX_FILE_BYTES = 5 * 1024 * 1024;
/** Workspaces with more new files than this in one go are not snapshotted. */
const MAX_NEW_FILES = 20_000;

/** Never worth snapshotting, also outside git repositories (where no .gitignore applies). */
const DEFAULT_EXCLUDES = [
  'node_modules/', 'bower_components/', '.venv/', 'venv/', '__pycache__/', '*.pyc', '.DS_Store',
  '.next/', '.nuxt/', '.turbo/', '.parcel-cache/', '.cache/', '.gradle/', '.vscode-test/', 'coverage/',
];

/** Run git against the shadow repository of a work tree; `input` goes to its stdin. */
function git(gitDir: string, root: string, args: string[], input?: string): Promise<Buffer> {
  return run(shadowEnv(gitDir, root), root, args, input);
}

/**
 * Run git against the work tree's own repository (read only: no optional locks, so it never
 * blocks the user's own git commands).
 */
function realGit(root: string, args: string[], input?: string): Promise<Buffer> {
  return run(realGitEnv(), root, args, input);
}

/**
 * The environment for the work tree's own repository: no inherited repository overrides, and
 * never the network or a prompt (a partial clone would otherwise fetch a missing blob).
 */
function realGitEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, GIT_OPTIONAL_LOCKS: '0', GIT_NO_LAZY_FETCH: '1', GIT_TERMINAL_PROMPT: '0' };
  for (const key of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_OBJECT_DIRECTORY', 'GIT_ALTERNATE_OBJECT_DIRECTORIES', 'GIT_COMMON_DIR']) {
    delete env[key];
  }
  return env;
}

function run(env: NodeJS.ProcessEnv, root: string, args: string[], input?: string): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const child = execFile('git', [
      // Exact bytes and no side effects: no eol conversion, fsmonitor, auto gc or path quoting
      '-c', 'core.autocrlf=false', '-c', 'core.safecrlf=false', '-c', 'core.fsmonitor=false',
      '-c', 'core.quotepath=false', '-c', 'gc.auto=0',
      ...args,
    ], {
      cwd: root,
      env,
      maxBuffer: 256 * 1024 * 1024,
      encoding: 'buffer',
    }, (err, stdout, stderr) => {
      if (err) { reject(Object.assign(err, { stderr: stderr.toString('utf8') })); } else { resolve(stdout); }
    });
    child.stdin?.end(input ?? '');
  });
}

/** The commit checked out in the work tree's own repository; undefined without one (or no repository). */
async function realHead(root: string): Promise<string | undefined> {
  try {
    return (await realGit(root, ['rev-parse', '-q', '--verify', 'HEAD^{commit}'])).toString('utf8').trim() || undefined;
  } catch {
    return undefined;
  }
}

/** Text of `rel` in commit `head` of the work tree's own repository: null when absent, undefined when not text. */
async function committedText(root: string, head: string, rel: string): Promise<string | null | undefined> {
  try {
    return asText(await realGit(root, ['cat-file', 'blob', `${head}:${rel}`]));
  } catch {
    return null;
  }
}

/** The work tree's own repository around `cwd` and its checked-out commit; undefined outside a repository or before its first commit. */
export async function gitRepoHead(cwd: string): Promise<{ root: string; head: string } | undefined> {
  const root = await gitRoot(cwd);
  const head = root ? await realHead(root) : undefined;
  return root && head ? { root, head } : undefined;
}

/** Text of `rel` (forward slashes, relative to `root`) in commit `head`: null when absent, undefined when not text. */
export function gitCommittedText(root: string, head: string, rel: string): Promise<string | null | undefined> {
  return committedText(root, head, rel);
}

function shadowEnv(gitDir: string, root: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, GIT_DIR: gitDir, GIT_WORK_TREE: root, GIT_OPTIONAL_LOCKS: '0' };
  for (const key of ['GIT_INDEX_FILE', 'GIT_OBJECT_DIRECTORY', 'GIT_ALTERNATE_OBJECT_DIRECTORIES', 'GIT_COMMON_DIR']) {
    delete env[key];
  }
  return env;
}

function gitRoot(cwd: string): Promise<string | undefined> {
  return new Promise(resolve => {
    execFile('git', ['rev-parse', '--show-toplevel'], { cwd, env: realGitEnv(), encoding: 'utf8' }, (err, out) => {
      resolve(err ? undefined : out.trim() || undefined);
    });
  });
}

/** UTF-8 text of a file's bytes; undefined for binary or non-UTF-8 content. */
function asText(buf: Buffer): string | undefined {
  if (buf.length > MAX_FILE_BYTES || buf.includes(0)) { return undefined; }
  const text = buf.toString('utf8');
  return Buffer.byteLength(text, 'utf8') === buf.length && Buffer.from(text, 'utf8').equals(buf) ? text : undefined;
}

async function readText(path: string): Promise<string | null | undefined> {
  try {
    return asText(await fs.readFile(path));
  } catch {
    return null; // missing
  }
}

/** gitignore pattern matching exactly one path. */
function exactPattern(rel: string): string {
  return '/' + rel.replace(/[\\*?[\]!#]/g, c => '\\' + c).replace(/^ /, '\\ ');
}

export interface TurnFileChange {
  path: string;
  /** Content before the turn; null when the file did not exist. */
  before: string | null;
  /** Content after the turn; null when the file was deleted. */
  after: string | null;
}

/**
 * Snapshots of the workspace taken before and after agent turns, to find
 * files an agent changed without an edit tool call (shell commands such as
 * `sed -i`, the agent's own patch tooling, scripts).
 *
 * Uses a private "shadow" git repository in the extension's storage whose
 * work tree is the workspace: it works with or without a git repository,
 * never touches the user's repository, honors .gitignore files, stores exact
 * bytes (no eol conversion) and only rehashes files that changed.
 */
export class WorkspaceSnapshots {
  /** Serializes git commands per shadow repository (they share one index). */
  private queues = new Map<string, Promise<unknown>>();
  private disabled = new Set<string>();
  private failures = new Map<string, number>();
  private collected = new Set<string>();

  constructor(private readonly storageDir: string) {}

  /** Snapshot of the work tree containing `cwd`; undefined when unavailable (no git, too large). */
  async take(cwd: string): Promise<WorkspaceSnapshot | undefined> {
    const repoRoot = await gitRoot(cwd);
    const root = repoRoot ?? cwd;
    if (this.disabled.has(root)) { return undefined; }
    const gitDir = nodePath.join(this.storageDir, 'snapshots', createHash('sha1').update(root).digest('hex').slice(0, 16) + '.git');
    try {
      const tree = await this.serial(gitDir, async () => {
        // (snapshots of one repo run one at a time: a lock here was left by a window that was closed mid-snapshot)
        await fs.rm(nodePath.join(gitDir, 'index.lock'), { force: true });
        await this.ensureRepo(gitDir, root);
        return this.writeTree(gitDir, root);
      });
      this.failures.delete(root);
      // (with the repository's commit: files the agent commits during the turn are not its pending changes)
      return new WorkspaceSnapshot(tree, root, gitDir, this, repoRoot ? { head: await realHead(root) } : undefined);
    } catch (e: any) {
      // Off for this session only after repeated failures (one may be a passing problem)
      const n = (this.failures.get(root) ?? 0) + 1;
      this.failures.set(root, n);
      log(`workspace snapshot unavailable for ${root} (${n}): ${e?.message ?? e}`);
      if (n >= 3) { this.disabled.add(root); }
      return undefined;
    }
  }

  /** @internal Tree of the work tree's current state. */
  async writeTree(gitDir: string, root: string): Promise<string> {
    await this.excludeLargeNewFiles(gitDir, root);
    await this.dropIgnored(gitDir, root);
    for (let attempt = 0; ; attempt++) {
      try {
        await git(gitDir, root, ['add', '-A', '--ignore-errors']);
        break;
      } catch (e: any) {
        // Nested repositories without a commit abort `git add`; leave them out and retry
        const nested = [...String(e?.stderr ?? '').matchAll(/'([^']+)' does not have a commit checked out/g)].map(m => m[1].replace(/\/$/, ''));
        if (!nested.length || attempt >= 3) { break; } // keep whatever was staged
        await fs.appendFile(nodePath.join(gitDir, 'info', 'exclude'), nested.map(exactPattern).join('\n') + '\n');
      }
    }
    return (await git(gitDir, root, ['write-tree'])).toString('utf8').trim();
  }

  /** @internal */
  serial<T>(gitDir: string, fn: () => Promise<T>): Promise<T> {
    const run = (this.queues.get(gitDir) ?? Promise.resolve()).then(fn, fn);
    this.queues.set(gitDir, run.catch(() => undefined));
    return run;
  }

  private async ensureRepo(gitDir: string, root: string): Promise<void> {
    try {
      await fs.access(nodePath.join(gitDir, 'HEAD'));
    } catch {
      await fs.mkdir(gitDir, { recursive: true });
      await git(gitDir, root, ['init', '-q']);
      const info = nodePath.join(gitDir, 'info');
      await fs.mkdir(info, { recursive: true });
      await fs.writeFile(nodePath.join(info, 'exclude'), DEFAULT_EXCLUDES.join('\n') + '\n');
      // Highest precedence: store every file byte for byte, whatever .gitattributes says
      await fs.writeFile(nodePath.join(info, 'attributes'), '* -text -filter -ident\n');
      log(`workspace snapshot: created shadow repository for ${root}`);
    }
    if (!this.collected.has(gitDir)) {
      // Snapshot trees are unreferenced; let git drop old ones now and then
      this.collected.add(gitDir);
      void this.serial(gitDir, () => git(gitDir, root, ['-c', 'gc.auto=6700', 'gc', '--auto', '--quiet', '--prune=2.days.ago'])).catch(() => undefined);
    }
  }

  /**
   * Unstage files the shadow index still tracks although they are ignored now (a .gitignore
   * added or extended since they were snapshotted): `git add -A` keeps tracking them, so
   * moving or deleting them would show as the agent's deletions. Files the work tree's own
   * repository tracks stay (ignored there too, but committed on purpose).
   */
  private async dropIgnored(gitDir: string, root: string): Promise<void> {
    // (best effort: an older git without these options snapshots as before)
    await this.unstageIgnored(gitDir, root).catch(e => log(`workspace snapshot: ignored files left in: ${e?.message ?? e}`));
  }

  private async unstageIgnored(gitDir: string, root: string): Promise<void> {
    const ignored = (await git(gitDir, root, ['ls-files', '-c', '-i', '--exclude-standard', '-z'])).toString('utf8').split('\0').filter(Boolean);
    if (!ignored.length) { return; }
    // (the repository's own ignored-but-committed files; none outside a repository)
    const tracked = new Set(await realGit(root, ['ls-files', '-c', '-i', '--exclude-standard', '-z'])
      .then(out => out.toString('utf8').split('\0').filter(Boolean), () => [] as string[]));
    const drop = ignored.filter(rel => !tracked.has(rel));
    if (!drop.length) { return; }
    log(`workspace snapshot: ${drop.length} ignored file(s) no longer snapshotted`);
    // (-f: without it git refuses a file changed since it was staged, here one written in the same
    // turn it became ignored; with --cached it touches the shadow index only, never the file)
    await git(gitDir, root, ['--literal-pathspecs', 'rm', '--cached', '-f', '-q', '-r', '--ignore-unmatch', '--pathspec-from-file=-', '--pathspec-file-nul'], drop.join('\0'));
  }

  /** Keep big files (logs, media, archives) out of the shadow repository. */
  private async excludeLargeNewFiles(gitDir: string, root: string): Promise<void> {
    const out = (await git(gitDir, root, ['ls-files', '--others', '--exclude-standard', '-z'])).toString('utf8');
    const files = out.split('\0').filter(Boolean);
    if (files.length > MAX_NEW_FILES) {
      throw new Error(`${files.length} files to snapshot (limit ${MAX_NEW_FILES})`);
    }
    const large: string[] = [];
    // (a few at a time: thousands of stats at once can run out of file handles)
    await mapLimit(files, 32, async rel => {
      try {
        if ((await fs.stat(nodePath.join(root, rel))).size > MAX_FILE_BYTES) { large.push(rel); }
      } catch { /* vanished */ }
    });
    if (large.length) {
      await fs.appendFile(nodePath.join(gitDir, 'info', 'exclude'), large.map(exactPattern).join('\n') + '\n');
    }
  }
}

export class WorkspaceSnapshot {
  constructor(
    private readonly tree: string,
    private readonly root: string,
    private readonly gitDir: string,
    private readonly owner: WorkspaceSnapshots,
    /** The work tree's own repository when it has one, and its commit when the snapshot was taken. */
    private readonly repo?: { head?: string },
  ) {}

  /** The work tree's own repository and the commit it was on when the snapshot was taken (none outside a repository). */
  get repoAtStart(): { root: string; head: string } | undefined {
    return this.repo?.head ? { root: this.root, head: this.repo.head } : undefined;
  }

  /**
   * Text files whose content differs from the snapshot. When the work tree's repository moved
   * to another commit meanwhile (the agent ran `git commit`), a file whose content is the new
   * commit's is not a pending change, and one changed again since counts from the committed
   * content (Undo goes back to the commit, not before it).
   */
  async changes(): Promise<TurnFileChange[]> {
    const { gitDir, root } = this;
    const entries = await this.owner.serial(gitDir, async () => {
      const now = await this.owner.writeTree(gitDir, root);
      if (now === this.tree) { return []; }
      const out = (await git(gitDir, root, ['diff-tree', '-r', '-z', '--no-renames', '--name-status', this.tree, now])).toString('utf8');
      const fields = out.split('\0').filter(Boolean);
      const result: Array<{ status: string; rel: string }> = [];
      for (let i = 0; i + 1 < fields.length; i += 2) { result.push({ status: fields[i], rel: fields[i + 1] }); }
      return result;
    });
    const head = this.repo ? await realHead(root) : undefined;
    const ignoredNow = await this.ignored(entries.filter(e => e.status === 'D').map(e => e.rel));

    const changes: TurnFileChange[] = [];
    // (16 git processes at most at a time, whatever the number of changed files)
    await mapLimit(entries, 16, async ({ status, rel }) => {
      const path = nodePath.join(root, ...rel.split('/'));
      let before = status === 'A' ? null : await this.blobText(rel);
      const after = await readText(path);
      if (before === undefined || after === undefined || before === after) { return; }
      if (head && head !== this.repo?.head) {
        const committed = await committedText(root, head, rel);
        if (committed === undefined) { return; } // committed as binary: nothing to show
        if (committed !== null) {
          if (committed === after) { return; } // committed as it is now
          before = committed;
        } else if (after === null && this.repo?.head && await committedText(root, this.repo.head, rel) !== null) {
          return; // removed in the commit (git rm)
        }
      }
      // A file ignored now (snapshotted before the .gitignore said so): the shadow index dropped
      // it, so it shows as deleted whether or not it is still on disk. Not a change either way.
      if (ignoredNow.has(rel)) { return; }
      changes.push({ path, before, after });
    });
    return changes.sort((a, b) => a.path.localeCompare(b.path));
  }

  /** Of `rels`, those the work tree's .gitignore files (and the shadow's excludes) ignore now. */
  private async ignored(rels: string[]): Promise<Set<string>> {
    if (!rels.length) { return new Set(); }
    // (exit status 1: none ignored)
    const out = await git(this.gitDir, this.root, ['check-ignore', '-z', '--no-index', '--stdin'], rels.join('\0') + '\0').catch(() => Buffer.alloc(0));
    return new Set(out.toString('utf8').split('\0').filter(Boolean));
  }

  private async blobText(rel: string): Promise<string | undefined> {
    try {
      return asText(await git(this.gitDir, this.root, ['cat-file', 'blob', `${this.tree}:${rel}`]));
    } catch {
      return undefined; // e.g. a submodule entry
    }
  }
}

/** Run `fn` over `items`, at most `limit` at a time. */
async function mapLimit<T>(items: T[], limit: number, fn: (item: T) => Promise<void>): Promise<void> {
  let next = 0;
  const worker = async () => { while (next < items.length) { const item = items[next++]; await fn(item); } };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
}
