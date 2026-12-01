import type { GitCommit, GitCommitDetail, GitAction, GitActivityView, GitLeftover, SliceChanges } from '../../shared/contracts/git';
import { mergedChanges } from './changes';
import type { RuntimeLog, StoreCore } from '../store/StoreCore';
import type { Worktrees } from '../worktrees/Worktrees';
import type { GitRunner } from './Git';

/** What a stash of Relay's is called (see Worktrees.merge): only these are ever tidied away. */
const RELAY_STASH = /: Relay: your changes to /;

export interface GitActivityDeps {
  core: StoreCore;
  git: GitRunner;
  log: RuntimeLog;
  worktrees: () => Worktrees | undefined;
  /** A job's state, or undefined when there is no such job. Only a copy whose job is over is ever a leftover. */
  runState: (runId: string) => string | undefined;
  /** What a job was for, in a line, and the agent whose chat it was run from. */
  runInfo?: (runId: string) => { title: string; agent: string | null } | undefined;
}

/**
 * Everything Relay does with git, recorded so the user can see it (Library › Git), and what it left
 * behind. What is certainly safe to remove goes by itself, and is recorded: a stash of the user's
 * changes that is exactly what their files hold now, and a finished job's copy that holds nothing.
 */
export class GitActivity {
  constructor(private readonly deps: GitActivityDeps) {}

  record(entry: { repoRoot: string; place: GitAction['place']; kind: string; outcome?: GitAction['outcome']; text: string; detail?: string | null; ref?: string | null; runId?: string | null; worktreeId?: string | null; /** Who it was done for: an agent's name, 'relay' (the default) or 'owner'. */ actor?: string }): void {
    const inserted = this.deps.core.run(
      'INSERT INTO git_actions (at, repo_root, place, kind, outcome, text, detail, ref, run_id, worktree_id, actor) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      this.deps.core.clock.now(),
      entry.repoRoot,
      entry.place,
      entry.kind,
      entry.outcome ?? 'done',
      entry.text,
      entry.detail ?? null,
      entry.ref ?? null,
      entry.runId ?? null,
      entry.worktreeId ?? null,
      entry.actor ?? 'relay',
    );
    // (screens showing git are told at once: a row the user just acted on goes away straight away)
    this.deps.core.emit({ table: 'git_actions', op: 'insert', id: String(inserted.lastInsertRowid), ...(entry.runId ? { runId: entry.runId } : {}) });
  }

  /** What Relay did with git for one job, oldest first. */
  forRun(runId: string): GitAction[] {
    return this.deps.core.all<GitAction>('SELECT id, at, place, kind, outcome, text, detail, ref, run_id AS runId, worktree_id AS worktreeId FROM git_actions WHERE run_id = ? ORDER BY at, id', runId);
  }

  list(repoRoot: string, limit = 200): GitAction[] {
    return this.deps.core.all<GitAction>(
      'SELECT id, at, place, kind, outcome, text, detail, ref, run_id AS runId, worktree_id AS worktreeId FROM git_actions WHERE repo_root = ? ORDER BY at DESC, id DESC LIMIT ?',
      repoRoot,
      limit,
    );
  }

  /** What a merge brought into the project, line by line. */
  async merged(cwd: string, merge: string): Promise<SliceChanges | null> {
    return mergedChanges(this.deps.git, (await this.repoOf(cwd)) ?? cwd, merge);
  }

  /** The project's git root for a folder in it, or undefined outside git. */
  async repoOf(cwd: string): Promise<string | undefined> {
    const top = await this.deps.git.run(cwd, ['rev-parse', '--show-toplevel']);
    return top.code === 0 ? top.stdout.trim() : undefined;
  }

  /**
   * The shape of the project's branches, read from git itself: the latest commits of the branch checked
   * out and of every milestone's and slice's branch, newest first, each with its parents. A merge has two:
   * the branch it is on, and the branch that was merged into it.
   */
  async graph(cwd: string, limit = 150): Promise<GitCommit[]> {
    const repoRoot = await this.repoOf(cwd);
    if (!repoRoot) {
      return [];
    }
    const log = await this.deps.git.run(repoRoot, ['log', '--date-order', `-n${limit}`, '--format=%H%x1f%P%x1f%ct%x1f%s%x1f%D', 'HEAD', '--branches=milestone/*', '--branches=slice/*']);
    if (log.code !== 0) {
      return [];
    }
    return log.stdout
      .split('\n')
      .filter(Boolean)
      .map((line) => {
        const [hash, parents, at, subject, refs] = line.split('\x1f');
        return {
          hash,
          parents: parents ? parents.split(' ') : [],
          at: Number(at) * 1000,
          subject: subject ?? '',
          // ("HEAD -> main, milestone/m4": the branches, the one checked out first)
          ...(/(^|, )HEAD( -> |,|$)/.test(refs ?? '') ? { head: true } : {}),
          refs: (refs ?? '').split(', ').map((ref) => ref.replace(/^HEAD -> /, '')).filter((ref) => ref && ref !== 'HEAD' && !ref.startsWith('tag: ') && !ref.includes('/HEAD') && !ref.startsWith('origin/')),
        };
      });
  }

  /** What one commit changed: its files with the lines added and removed. A merge is measured against the branch it is on: what it brought in. */
  async commit(cwd: string, hash: string): Promise<GitCommitDetail | undefined> {
    const repoRoot = await this.repoOf(cwd);
    if (!repoRoot || !/^[0-9a-f]{7,40}$/.test(hash)) {
      return undefined;
    }
    const said = await this.deps.git.run(repoRoot, ['show', '-s', '--format=%H%x1f%P%x1f%ct%x1f%s%x1f%b', hash]);
    if (said.code !== 0) {
      return undefined;
    }
    const [full, parents, at, subject, body] = said.stdout.split('\x1f');
    const first = parents ? parents.split(' ')[0] : undefined;
    const changed = first ? await this.deps.git.run(repoRoot, ['diff', '--numstat', first, full]) : await this.deps.git.run(repoRoot, ['show', '--numstat', '--format=', full]);
    const files = (changed.code === 0 ? changed.stdout : '')
      .split('\n')
      .filter(Boolean)
      .map((line) => {
        const [added, removed, ...rest] = line.split('\t');
        // (a file that is not text has "-" for both)
        return { path: rest.join('\t'), added: /^\d+$/.test(added) ? Number(added) : null, removed: /^\d+$/.test(removed) ? Number(removed) : null };
      });
    return { hash: full, subject: subject ?? '', body: (body ?? '').trim(), at: Number(at) * 1000, merge: !!parents && parents.includes(' '), files };
  }

  /** Library › Git for the project a folder is in: tidied first, so what is shown as left behind is what needs the user. */
  async view(cwd: string): Promise<GitActivityView> {
    const repoRoot = await this.repoOf(cwd);
    if (!repoRoot) {
      return { repoRoot: null, branch: null, leftovers: [], actions: [] };
    }
    const { remainingStashes, remainingCopies } = await this.tidyWithRemaining(repoRoot);
    const branch = await this.deps.git.run(repoRoot, ['symbolic-ref', '-q', '--short', 'HEAD']);
    const changed = (await this.deps.git.run(repoRoot, ['status', '--porcelain'])).stdout.split('\n').filter((line) => line.length > 3).length;
    const copies = this.deps.worktrees()?.list().filter((copy) => copy.state === 'ready' && copy.repoRoot === repoRoot).length ?? 0;
    return { repoRoot, branch: branch.code === 0 ? branch.stdout.trim() : null, changed, copies, leftovers: await this.leftovers(repoRoot, { stashes: remainingStashes, copies: remainingCopies }), actions: this.list(repoRoot) };
  }

  /** What Relay left behind in this project: stashes of the user's changes, and copies of finished jobs. */
  async leftovers(repoRoot: string, prefetched?: { stashes: Awaited<ReturnType<GitActivity['stashes']>>; copies: Awaited<ReturnType<GitActivity['idleCopies']>> }): Promise<GitLeftover[]> {
    const out: GitLeftover[] = [];
    for (const stash of prefetched?.stashes ?? (await this.stashes(repoRoot))) {
      out.push({ kind: 'stash', id: stash.sha, at: stash.at, title: `Your changes to ${plural(stash.files.length, 'file')}, in git's stash`, text: stash.differs.length ? `${plural(stash.differs.length, 'file')} differ from yours now` : 'The same as your files now', files: stash.files, differs: stash.differs });
    }
    for (const copy of prefetched?.copies ?? (await this.idleCopies(repoRoot))) {
      // Said so that it can be judged without opening anything: what the job was, how it ended, and the files its work is in
      const info = copy.runId ? this.deps.runInfo?.(copy.runId) : undefined;
      const state = copy.runId ? this.deps.runState(copy.runId) : undefined;
      const ended = state === 'stopped' ? 'was stopped' : state === 'failed' ? 'failed' : 'ended';
      const changed = copy.empty ? undefined : await this.deps.worktrees()?.diff(copy.id);
      const files = changed?.ok ? changed.value.map((file) => file.path) : [];
      out.push({
        kind: 'copy',
        id: copy.id,
        at: copy.createdAt,
        title: info ? `Work from "${info.title}"${info.agent ? `, a job of ${info.agent}'s` : ''}` : 'Work from a job that is over',
        text: copy.empty
          ? 'Its copy of the project holds nothing that is not in your project. It is safe to remove'
          : `The job ${ended} before its work was added to your project, so the work is only in the job's own copy${files.length ? `: ${plural(files.length, 'file')}` : ''}. Removing the copy throws it away`,
        files,
        differs: [],
        runId: copy.runId,
      });
    }
    return out;
  }

  /**
   * Removes what is certainly safe to remove, and records it: a stash of Relay's that is exactly what the
   * user's files hold now, and a finished job's copy with nothing in it. Returns how many went.
   */
  async tidy(repoRoot: string): Promise<number> {
    return (await this.tidyWithRemaining(repoRoot)).gone;
  }

  private async tidyWithRemaining(repoRoot: string): Promise<{ gone: number; remainingStashes: Awaited<ReturnType<GitActivity['stashes']>>; remainingCopies: Awaited<ReturnType<GitActivity['idleCopies']>> }> {
    let gone = 0;
    const remainingStashes: Awaited<ReturnType<GitActivity['stashes']>> = [];
    for (const stash of await this.stashes(repoRoot)) {
      if (!stash.differs.length && (await this.drop(repoRoot, stash.sha, true)) === null) {
        gone++;
      } else {
        remainingStashes.push(stash);
      }
    }
    const worktrees = this.deps.worktrees();
    const remainingCopies: Awaited<ReturnType<GitActivity['idleCopies']>> = [];
    for (const copy of await this.idleCopies(repoRoot)) {
      if (copy.empty && worktrees && (await worktrees.remove(copy.id, { byItself: true })).ok) {
        gone++;
      } else {
        remainingCopies.push(copy);
      }
    }
    if (gone) {
      this.deps.log.info('git.tidied', { removed: gone });
    }
    return { gone, remainingStashes, remainingCopies };
  }

  /**
   * For each job still under way in this project (its copy ready), what adding its work would do to the
   * user's uncommitted edits: a dry run, nothing touched. Only jobs that share a file with those edits.
   */
  async previews(repoRoot: string): Promise<{ worktreeId: string; runId: string | null; jobFiles: number; yours: { path: string; state: 'combines' | 'overlaps' | 'same' }[] }[]> {
    const worktrees = this.deps.worktrees();
    const out: { worktreeId: string; runId: string | null; jobFiles: number; yours: { path: string; state: 'combines' | 'overlaps' | 'same' }[] }[] = [];
    for (const copy of worktrees?.list().filter((candidate) => candidate.state === 'ready' && candidate.repoRoot === repoRoot && !!candidate.runId && this.deps.runState(candidate.runId) === 'active') ?? []) {
      const preview = await worktrees?.preview(copy.id);
      if (preview?.yours.length) {
        out.push({ worktreeId: copy.id, runId: copy.runId, ...preview });
      }
    }
    return out;
  }

  /** Drops one stash of Relay's. Null when it went; else why not. */
  async drop(repoRoot: string, sha: string, byItself = false): Promise<string | null> {
    // (in the line of git work on this project that merges use: a merge's own stash can never land between the look-up and the drop)
    const worktrees = this.deps.worktrees();
    return worktrees ? worktrees.exclusive(repoRoot, () => this.dropNow(repoRoot, sha, byItself)) : this.dropNow(repoRoot, sha, byItself);
  }

  private async dropNow(repoRoot: string, sha: string, byItself: boolean): Promise<string | null> {
    const stash = (await this.stashes(repoRoot)).find((candidate) => candidate.sha === sha);
    if (!stash) {
      // (gone already, by an earlier click or by itself: what was asked for is done)
      const gone = this.deps.core.get<{ id: number }>("SELECT id FROM git_actions WHERE repo_root = ? AND kind = 'dropped' AND ref = ? LIMIT 1", repoRoot, sha);
      return gone ? null : 'That is not one of the stashes Relay made, or it is gone already.';
    }
    // (dropped by its place in the list, looked up again just now and checked to be this very stash: a stash made
    // since, by a merge setting the owner's changes aside, moves every place by one, and the wrong one would go)
    const ref = await this.refNow(repoRoot, sha);
    if (!ref) {
      return 'It could not be found in the list of stashes just now, so nothing was dropped.';
    }
    const dropped = await this.deps.git.run(repoRoot, ['stash', 'drop', ref]);
    if (dropped.code !== 0) {
      return `git would not drop it: ${dropped.stderr.trim().split('\n')[0] || 'no reason given'}`;
    }
    this.record({
      repoRoot,
      place: 'checkout',
      kind: 'dropped',
      text: byItself ? `Dropped a stash of your changes to ${plural(stash.files.length, 'file')} by itself: it was exactly what your files hold now` : `Dropped a stash of your changes to ${plural(stash.files.length, 'file')}, as you asked`,
      detail: stash.files.join(', '),
      ref: sha,
    });
    return null;
  }

  /** A stash's place in the list now (`stash@{n}`), checked to be this stash; undefined when it is not there. */
  private async refNow(repoRoot: string, sha: string): Promise<string | undefined> {
    const listed = await this.deps.git.run(repoRoot, ['stash', 'list', '--format=%H']);
    const index = listed.code === 0 ? listed.stdout.split('\n').indexOf(sha) : -1;
    if (index < 0) {
      return undefined;
    }
    const ref = `stash@{${index}}`;
    const now = await this.deps.git.run(repoRoot, ['rev-parse', '-q', '--verify', ref]);
    return now.code === 0 && now.stdout.trim() === sha ? ref : undefined;
  }

  /** A stash of Relay's as a patch, to read. */
  async stashPatch(repoRoot: string, sha: string): Promise<string | undefined> {
    if (!(await this.stashes(repoRoot)).some((candidate) => candidate.sha === sha)) {
      return undefined;
    }
    return (await this.deps.git.run(repoRoot, ['stash', 'show', '-p', '--include-untracked', sha])).stdout;
  }

  /** Relay's own stashes in the project, each with its files and which of them differ from the user's now. */
  private async stashes(repoRoot: string): Promise<{ sha: string; ref: string; at: number; files: string[]; differs: string[] }[]> {
    const { git } = this.deps;
    const listed = await git.run(repoRoot, ['stash', 'list', '--format=%H%x09%ct%x09%gs']);
    if (listed.code !== 0) {
      return [];
    }
    const out: { sha: string; ref: string; at: number; files: string[]; differs: string[] }[] = [];
    for (const [index, line] of listed.stdout.split('\n').filter(Boolean).entries()) {
      const [sha, seconds, subject] = line.split('\t');
      if (!sha || !RELAY_STASH.test(subject ?? '')) {
        continue;
      }
      const tracked = (await git.run(repoRoot, ['stash', 'show', '--name-only', sha])).stdout.split('\n').filter(Boolean);
      const hasUntracked = (await git.run(repoRoot, ['rev-parse', '-q', '--verify', `${sha}^3`])).code === 0;
      const untracked = hasUntracked ? (await git.run(repoRoot, ['ls-tree', '-r', '--name-only', `${sha}^3`])).stdout.split('\n').filter(Boolean) : [];
      // (a file differs when the user's copy is not exactly the stash's: git compares the stash with the files on disk)
      const differs = tracked.length ? (await git.run(repoRoot, ['diff', '--name-only', sha, '--', ...tracked])).stdout.split('\n').filter(Boolean) : [];
      for (const file of untracked) {
        const mine = await git.run(repoRoot, ['hash-object', '--', file]);
        const theirs = await git.run(repoRoot, ['rev-parse', '-q', '--verify', `${sha}^3:${file}`]);
        if (mine.code !== 0 || mine.stdout.trim() !== theirs.stdout.trim()) {
          differs.push(file);
        }
      }
      out.push({ sha, ref: `stash@{${index}}`, at: Number(seconds) * 1000, files: [...tracked, ...untracked], differs });
    }
    return out;
  }

  /** Copies of this project whose job is over (or gone), and whether each holds nothing of its own. */
  private async idleCopies(repoRoot: string): Promise<{ id: string; branch: string; runId: string | null; createdAt: number; empty: boolean }[]> {
    const worktrees = this.deps.worktrees();
    if (!worktrees) {
      return [];
    }
    const out: { id: string; branch: string; runId: string | null; createdAt: number; empty: boolean }[] = [];
    for (const copy of worktrees.list().filter((candidate) => candidate.state === 'ready' && candidate.repoRoot === repoRoot && !!candidate.runId && !!this.deps.runState(candidate.runId) && this.deps.runState(candidate.runId) !== 'active')) {
      out.push({ id: copy.id, branch: copy.branch, runId: copy.runId, createdAt: copy.createdAt, empty: !(await worktrees.hasUnmergedWork(copy.id)) });
    }
    return out;
  }
}

function plural(count: number, word: string): string {
  return `${count} ${word}${count === 1 ? '' : 's'}`;
}
