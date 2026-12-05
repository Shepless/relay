import * as fs from 'node:fs';
import * as path from 'node:path';
import type { FileChange } from '../../shared/contracts/changes';
import type { Worktree, WorktreeSettings } from '../../shared/contracts/worktrees';
import type { GitActivity } from '../git/GitActivity';
import type { GitJob, SliceChanges } from '../../shared/contracts/git';
import { changesBetween } from '../git/changes';
import { ok, refuse, type Outcome } from '../store/StoreCore';
import { WORKTREE_TRANSITIONS } from '../store/transitions';
import { NO_HOOKS } from '../core/folder';
import { inside } from '../browser/agentBrowser';
import { COLUMNS, type WorktreeDeps, type WorktreesCore } from './worktreesTypes';
import { keepRelay, messageFor, relayFrom, relayOut } from './relayFolder';
import { addLinks, create, links as linksIn, runSetup, settingsOf } from './worktreeCreate';
import { gitSaid, ignored, merge, preview, stage } from './worktreeMerge';

export type { WorktreeDeps } from './worktreesTypes';

/**
 * A git worktree per run (brief, section 10.1). Two runs never share a checkout unless the user
 * asks, so "what did this run change" is simply the diff of its worktree against where it started,
 * untracked files included. Nothing is snapshotted or attributed across runs.
 */
export class Worktrees {
  /** `git worktree add` on one repository runs one at a time: concurrent adds can hit git's own locks. */
  private readonly queues = new Map<string, Promise<unknown>>();

  /** Where every git action is recorded for the user to see (set by the runtime once both exist). */
  activity: GitActivity | undefined;
  /** Told before a copy's folder goes, so what still runs from it (the product, on a trial run) is stopped first. */
  leaving: ((folder: string) => Promise<void>) | undefined;

  /**
   * Asked when the project's own rule for commit messages refuses Relay's: an agent's message that follows the
   * rule, told what the rule said; undefined when none could be had (set by the runtime).
   */
  reword: ((input: { folder: string; message: string; refusal: string }) => Promise<string | undefined>) | undefined;

  /**
   * The new core, for a project it is on for (set by the runtime; docs/plans/relay-core.md, rules 1 and 4): a copy is
   * cut from the project's main branch, made self-contained from the project's recipe (`prepare`: what it is linked
   * and given, its own install), and none of the project's hooks run for anything Relay commits or merges in it.
   */
  core: WorktreesCore | undefined;

  /** Messages already reworded for a project's rule, so the same one is not asked for twice. */
  readonly reworded = new Map<string, string>();
  /** The commit SHA `sync(..., { keep: true })` merged into each worktree, so `settled()` checks that commit rather than a moving live HEAD. */
  private readonly syncHeads = new Map<string, string>();

  constructor(readonly deps: WorktreeDeps) {}

  /** The message Relay commits or merges with in a folder, held to the project's own rule for messages (see `messageFor` in relayFolder.ts). */
  messageFor(folder: string, message: string): Promise<Outcome<string>> {
    return messageFor(this, folder, message);
  }

  /** `.relay/` has one live copy, kept committed by itself (see `keepRelay` in relayFolder.ts). True when a commit was made. */
  keepRelay(repoRoot: string): Promise<boolean> {
    return keepRelay(this, repoRoot);
  }

  /** What was changed in Relay's folder in a copy at rest, moved to the project's own now (see `relayFrom` in relayFolder.ts). */
  relayFrom(id: string): Promise<{ carried: string[]; left: string[] }> {
    return relayFrom(this, id);
  }



  /** What every git command of Relay's that could run a hook starts with, in a project on the new core: none of its hooks run. */
  private hookless(repoRoot: string): string[] {
    return this.core?.on(repoRoot) ? NO_HOOKS : [];
  }

  /** Records one git action on a copy or on the checkout it came from. */
  note(worktree: Worktree, place: 'checkout' | 'copy', kind: string, text: string, more: { outcome?: 'done' | 'failed' | 'note'; detail?: string | null; ref?: string | null } = {}): void {
    this.activity?.record({ repoRoot: worktree.repoRoot, place, kind, text, runId: worktree.runId, worktreeId: worktree.id, ...more });
  }

  /**
   * The checkout a worktree's work is merged into, and is kept up to date with: its milestone's own
   * worktree for a slice, else the user's own checkout.
   */
  into(worktree: Worktree): string {
    const target = worktree.targetId ? this.get(worktree.targetId) : undefined;
    return target?.state === 'ready' ? target.path : worktree.repoRoot;
  }

  /** The commit a folder has checked out, short. */
  async headOf(folder: string): Promise<string> {
    return (await this.deps.git.run(folder, ['rev-parse', '--short', 'HEAD'])).stdout.trim();
  }

  get(id: string): Worktree | undefined {
    return this.deps.core.get<Worktree>(`SELECT ${COLUMNS} FROM worktrees WHERE id = ?`, id);
  }

  list(): Worktree[] {
    return this.deps.core.all<Worktree>(`SELECT ${COLUMNS} FROM worktrees ORDER BY created_at, rowid`);
  }

  /**
   * Whether a copy is this Relay home's: made in its own folder for copies (`home`). A store copied from another home
   * records that home's copies, which this Relay never removes (2026-12-01).
   */
  ours(worktree: Worktree): boolean {
    return inside(worktree.path, this.deps.home);
  }

  /** The top of the git work tree a folder is in; undefined when it is not in one. */
  async repoRootOf(folder: string): Promise<string | undefined> {
    const top = await this.deps.git.run(folder, ['rev-parse', '--show-toplevel']);
    return top.code === 0 && top.stdout.trim() ? top.stdout.trim() : undefined;
  }

  /** Adds folders to what the project's copies have linked from its main folder (see `addLinks` in worktreeCreate.ts). */
  addLinks(repoRoot: string, add: string[]): Promise<string[]> {
    return addLinks(this, repoRoot, add);
  }

  /** The project's `.relay/worktrees.json`, or the defaults (see `settingsOf` in worktreeCreate.ts). */
  settingsOf(repoRoot: string): WorktreeSettings {
    return settingsOf(this, repoRoot);
  }

  /** Makes a worktree on a new branch, and makes it usable (see `create` in worktreeCreate.ts). */
  create(input: { folder: string; label: string; runId?: string | null; kind?: 'job' | 'milestone'; branch?: string; targetId?: string }): Promise<Outcome<Worktree>> {
    return create(this, input);
  }

  /** Runs the project's setup command in a worktree. The caller has the user's consent (see `runSetup` in worktreeCreate.ts). */
  runSetup(id: string): Promise<Outcome<Worktree>> {
    return runSetup(this, id);
  }

  /** What the run changed: the worktree as it is now against where it started, untracked files included. */
  async diff(id: string): Promise<Outcome<FileChange[]>> {
    const worktree = this.get(id);
    if (!worktree || worktree.state !== 'ready' || !worktree.baseTree) {
      return refuse('not_found', `worktree ${id} is not ready`);
    }
    const now = await this.deps.changes.snapshot(worktree.path, { worktreeId: id });
    // (Relay's folder is never a job's work: see relayOut)
    return now ? ok((await this.deps.changes.diff(worktree.path, worktree.baseTree, now)).filter((file) => !file.path.replace(/\\/g, '/').startsWith('.relay/'))) : refuse('conflict', 'the worktree could not be read');
  }

  /** True when the worktree holds work that is not in the checkout it came from: uncommitted changes, or commits not merged. */
  async hasUnmergedWork(id: string): Promise<boolean> {
    const left = await this.unmerged(id);
    return !!left && (left.commits > 0 || left.files.length > 0);
  }

  /**
   * What a copy holds that is not in the checkout it came from: its uncommitted files (Relay's own links, such
   * as node_modules, are not work) and how many of its commits are not merged. With no commits left, its branch
   * is in the project (merged by an agent, say) and the files are all that is still to add. Asked of git directly
   * rather than by snapshotting the copy: this is asked every few seconds while Relay tidies up.
   */
  async unmerged(id: string): Promise<{ files: string[]; commits: number; /** Commits made on its branch since it began, merged or not. */ made: number } | undefined> {
    const worktree = this.get(id);
    if (!worktree || worktree.state !== 'ready') {
      return undefined;
    }
    const links = linksIn(this, worktree);
    const dirty = await this.deps.git.run(worktree.path, ['status', '--porcelain', '-z', '--untracked-files=all']);
    const entries = dirty.stdout.split('\0').filter(Boolean);
    const files: string[] = [];
    for (let at = 0; at < entries.length; at++) {
      const file = entries[at].slice(3).replace(/\\/g, '/');
      // (a rename or copy is followed by its old name, which is not a file of its own)
      if (/^[RC]/.test(entries[at])) {
        at++;
      }
      // (Relay's folder is never a job's work: it goes to the project's own when the job is committed)
      if (!file.startsWith('.relay/') && !links.some((link) => file === link || file.startsWith(`${link.replace(/\/$/, '')}/`))) {
        files.push(file);
      }
    }
    const ahead = await this.deps.git.run(this.into(worktree), ['rev-list', '--count', `HEAD..${worktree.branch}`]);
    const made = await this.deps.git.run(worktree.path, ['rev-list', '--count', `${worktree.baseCommit}..HEAD`]);
    return { files, commits: ahead.code === 0 ? Number(ahead.stdout.trim()) || 0 : 0, made: made.code === 0 ? Number(made.stdout.trim()) || 0 : 0 };
  }

  /**
   * Merge: commits whatever the run left uncommitted on its branch, then merges the branch into the
   * checkout it came from. A merge that conflicts is undone and refused; nothing is half-merged.
   */
  /**
   * Commits what a job has changed, on the job's own branch. Nothing reaches the project until the
   * branch is merged. Returns whether there was anything to commit.
   */
  async commit(id: string, message: string): Promise<Outcome<{ committed: boolean }>> {
    const { git } = this.deps;
    const worktree = this.get(id);
    if (!worktree || worktree.state !== 'ready') {
      return refuse('not_found', `worktree ${id} is not ready`);
    }
    if (!(await stage(this, worktree))) {
      return ok({ committed: false });
    }
    // (on the new core none of the project's hooks run for Relay's commits, so no message is held to its rule)
    const hookless = this.hookless(worktree.repoRoot);
    const said = hookless.length ? ok(message) : await this.messageFor(worktree.path, message);
    if (!said.ok) {
      return refuse('conflict', `the run's changes could not be committed on its branch: ${said.detail}`);
    }
    // (the user's own git identity when they have one; Relay's only as a fallback)
    const named = (await git.run(worktree.path, ['config', 'user.email'])).stdout.trim();
    const committed = await git.run(worktree.path, [...hookless, 'commit', ...(hookless.length ? ['--no-verify'] : []), '-m', said.value], named ? {} : { env: { GIT_AUTHOR_NAME: 'Relay', GIT_AUTHOR_EMAIL: 'relay@localhost', GIT_COMMITTER_NAME: 'Relay', GIT_COMMITTER_EMAIL: 'relay@localhost' } });
    if (committed.code === 0) {
      this.note(worktree, 'copy', 'committed', `Committed the job's work in its copy`, { ref: await this.headOf(worktree.path) });
    }
    return committed.code === 0 ? ok({ committed: true }) : refuse('conflict', `the run's changes could not be committed on its branch: git said ${gitSaid(committed)}`);
  }

  /** The commit SHA of the branch this worktree merges into: `mainOf` on the new core (when not targeting a milestone worktree), else live `HEAD`. */
  private async targetHead(worktree: Worktree): Promise<string> {
    const { git } = this.deps;
    if (!worktree.targetId && this.core?.on(worktree.repoRoot)) {
      const main = await this.core.mainOf(worktree.repoRoot);
      if (main) {
        const resolved = (await git.run(worktree.repoRoot, ['rev-parse', '-q', '--verify', `refs/heads/${main}^{commit}`])).stdout.trim();
        if (resolved) {
          return resolved;
        }
      }
    }
    return (await git.run(this.into(worktree), ['rev-parse', 'HEAD'])).stdout.trim();
  }

  /**
   * Brings a job's branch up to date with the checkout it came from, in the job's own copy: what
   * was added to the project since the job began is merged into the job's branch. The project is
   * not touched. A clash is undone and its files named: nothing is left half-merged, nothing guessed.
   */
  async sync(id: string, options: { /** On a clash, leave the merge under way in the worktree, with git's markers in the files, for an agent to settle (see `settled`). */ keep?: boolean } = {}): Promise<Outcome<{ updated: boolean; clash: string[] }>> {
    const { git } = this.deps;
    const worktree = this.get(id);
    if (!worktree || worktree.state !== 'ready') {
      return refuse('not_found', `worktree ${id} is not ready`);
    }
    const head = await this.targetHead(worktree);
    const behind = await git.run(this.into(worktree), ['rev-list', '--count', `${worktree.branch}..${head}`]);
    if (!head || Number(behind.stdout.trim()) === 0) {
      return ok({ updated: false, clash: [] });
    }
    const hookless = this.hookless(worktree.repoRoot);
    const said = hookless.length ? ok(`Merge your project's latest (${head.slice(0, 7)}) into ${worktree.branch}`) : await this.messageFor(worktree.path, `Merge your project's latest (${head.slice(0, 7)}) into ${worktree.branch}`);
    if (!said.ok) {
      return refuse('conflict', `your project's latest could not be brought into the job's copy: ${said.detail}`);
    }
    const named = (await git.run(worktree.path, ['config', 'user.email'])).stdout.trim();
    const merged = await git.run(worktree.path, [...hookless, 'merge', ...(hookless.length ? ['--no-verify'] : []), '-m', said.value, head], named ? {} : { env: { GIT_AUTHOR_NAME: 'Relay', GIT_AUTHOR_EMAIL: 'relay@localhost', GIT_COMMITTER_NAME: 'Relay', GIT_COMMITTER_EMAIL: 'relay@localhost' } });
    if (merged.code !== 0) {
      const clash = (await git.run(worktree.path, ['diff', '--name-only', '--diff-filter=U'])).stdout.split('\n').map((line) => line.trim()).filter(Boolean);
      if (options.keep && clash.length) {
        this.syncHeads.set(id, head);
        this.deps.log.info('worktree.sync_clash_kept', { worktreeId: id, files: clash.length });
        return ok({ updated: false, clash });
      }
      await git.run(worktree.path, ['merge', '--abort']);
      this.deps.log.info('worktree.sync_clash', { worktreeId: id, files: clash.length });
      this.note(worktree, 'copy', 'synced', `Tried to bring your project's latest commit into the job's copy; it clashes in ${clash.length || 'some'} file${clash.length === 1 ? '' : 's'}`, { outcome: 'failed', detail: clash.join(', ') || null, ref: head.slice(0, 7) });
      return ok({ updated: false, clash: clash.length ? clash : ['(git did not say which files)'] });
    }
    // What the job changed is now measured from the project's state it was just combined with: other
    // jobs' files, merged in, are not this job's changes
    const base = (await git.run(worktree.path, ['rev-parse', `${head}^{tree}`])).stdout.trim();
    if (/^[0-9a-f]{40,64}$/.test(base)) {
      this.deps.core.run('UPDATE worktrees SET base_tree = ? WHERE id = ?', base, id);
      await this.deps.changes.pin(worktree.repoRoot, `worktrees/${id}`, base);
    }
    this.deps.log.info('worktree.synced', { worktreeId: id });
    this.note(worktree, 'copy', 'synced', `Brought your project's latest commit into the job's copy, to test them together`, { ref: head.slice(0, 7) });
    return ok({ updated: true, clash: [] });
  }

  /**
   * After an agent was asked to settle a clash left by `sync(…, { keep })`: true when it is settled,
   * with the commit `sync()` merged (`expectedHead`, or `MERGE_HEAD` / stored sync head) now part of its branch.
   * Files the agent settled but did not commit are committed here. Markers still in a file, or a merge the agent
   * gave up, mean it is not: the merge is undone and the worktree is as it was before.
   */
  async settled(id: string, expectedHead?: string): Promise<boolean> {
    const { git } = this.deps;
    const worktree = this.get(id);
    if (!worktree || worktree.state !== 'ready') {
      return false;
    }
    const mergeHead = (await git.run(worktree.path, ['rev-parse', '-q', '--verify', 'MERGE_HEAD'])).stdout.trim();
    const head = expectedHead || mergeHead || this.syncHeads.get(id) || (await this.targetHead(worktree));
    const undo = async () => {
      this.syncHeads.delete(id);
      await git.run(worktree.path, ['merge', '--abort']);
      this.note(worktree, 'copy', 'synced', 'A clash could not be settled; the merge was undone', { outcome: 'failed', ref: head.slice(0, 7) });
      return false;
    };
    if (mergeHead) {
      await stage(this, worktree);
      const touched = (await git.run(worktree.path, ['diff', '--cached', '--name-only', 'HEAD'])).stdout.split('\n').filter(Boolean);
      const marked = touched.filter((file) => {
        try {
          return /^(<{7}|>{7}) /m.test(fs.readFileSync(path.join(worktree.path, file), 'utf8'));
        } catch {
          return false;
        }
      });
      if (marked.length) {
        return undo();
      }
      const merging = mergeHead.slice(0, 7);
      const hookless = this.hookless(worktree.repoRoot);
      const said = hookless.length ? ok(`Merge your project's latest (${merging || head.slice(0, 7)}) into ${worktree.branch}`) : await this.messageFor(worktree.path, `Merge your project's latest (${merging || head.slice(0, 7)}) into ${worktree.branch}`);
      if (!said.ok) {
        return undo();
      }
      const named = (await git.run(worktree.path, ['config', 'user.email'])).stdout.trim();
      const committed = await git.run(worktree.path, [...hookless, 'commit', ...(hookless.length ? ['--no-verify'] : []), '-m', said.value], named ? {} : { env: { GIT_AUTHOR_NAME: 'Relay', GIT_AUTHOR_EMAIL: 'relay@localhost', GIT_COMMITTER_NAME: 'Relay', GIT_COMMITTER_EMAIL: 'relay@localhost' } });
      if (committed.code !== 0) {
        return undo();
      }
    }
    // (given up by the agent, or never merged: what it is merged into is not part of its branch)
    if (!head || Number((await git.run(worktree.path, ['rev-list', '--count', `HEAD..${head}`])).stdout.trim()) !== 0) {
      this.syncHeads.delete(id);
      return false;
    }
    // Whoever finished the merge (Relay above, or the agent with its own commit, which leaves no MERGE_HEAD to look
    // at), no file the job brings into the project may still hold a clash's markers: they would reach the owner's
    // branch in a file the tests never read
    const brought = (await git.run(worktree.path, ['diff', '--name-only', head, 'HEAD'])).stdout.split('\n').filter(Boolean);
    const left = brought.filter((file) => {
      try {
        return /^(<{7}|>{7}) /m.test(fs.readFileSync(path.join(worktree.path, file), 'utf8'));
      } catch {
        return false;
      }
    });
    if (left.length) {
      this.syncHeads.delete(id);
      this.note(worktree, 'copy', 'synced', `A clash was left unsettled in ${left.join(', ')}: its markers are still in the file${left.length === 1 ? '' : 's'}`, { outcome: 'failed', ref: head.slice(0, 7) });
      return false;
    }
    this.syncHeads.delete(id);
    const base = (await git.run(worktree.path, ['rev-parse', `${head}^{tree}`])).stdout.trim();
    if (/^[0-9a-f]{40,64}$/.test(base)) {
      this.deps.core.run('UPDATE worktrees SET base_tree = ? WHERE id = ?', base, id);
      await this.deps.changes.pin(worktree.repoRoot, `worktrees/${id}`, base);
    }
    this.deps.log.info('worktree.clash_settled', { worktreeId: id });
    this.note(worktree, 'copy', 'synced', 'Settled a clash with what was merged before it, and brought that in', { ref: head.slice(0, 7) });
    return true;
  }

  /**
   * Adds the job's branch to the project. Changes of the user's own to files the job also changed are
   * carried over when they combine cleanly with the job's (they are put back on top, as uncommitted
   * changes). Ones that overlap the job's stop it, named, unless `setAside` is given: then they are
   * kept in git's stash under a plain name, and that stash is returned so they can be brought back.
   */
  async merge(id: string, message: string, options: { setAside?: boolean; /** Never make way for the user's uncommitted changes (not carried over, not set aside): refused, named, with nothing touched. A milestone is merged this way. */ strict?: boolean } = {}): Promise<Outcome<{ merged: boolean; files: FileChange[]; carried?: string[]; setAside?: { stash: string; label: string; files: string[] }; /** The merge it made, and the branch it went into. */ commit?: string; into?: string }>> {
    return merge(this, id, message, options);
  }

  /**
   * What adding a copy's work would do to the user's own uncommitted edits, worked out without touching
   * anything: each file both have changed, and whether the user's edit combines cleanly with the job's
   * (it would be put back on top), overlaps it (the same lines), or is already the same. Undefined when the
   * copy is not ready.
   */
  preview(id: string): Promise<{ jobFiles: number; yours: { path: string; state: 'combines' | 'overlaps' | 'same' }[] } | undefined> {
    return preview(this, id);
  }

  /**
   * One copy's git, for its job's side panel: where it started, whether the user's branch has moved on
   * since, its commits and changed files (Relay's links shown apart), and a dry run of adding it.
   */
  async describe(id: string): Promise<Omit<GitJob, 'tested' | 'actions'> | undefined> {
    const { git } = this.deps;
    const worktree = this.get(id);
    if (!worktree || worktree.state !== 'ready' || !fs.existsSync(worktree.path)) {
      return undefined;
    }
    const base = (await git.run(this.into(worktree), ['merge-base', 'HEAD', worktree.branch])).stdout.trim() || worktree.baseCommit;
    const yourBranch = (await git.run(this.into(worktree), ['symbolic-ref', '-q', '--short', 'HEAD'])).stdout.trim() || null;
    const behind = Number((await git.run(this.into(worktree), ['rev-list', '--count', `${worktree.branch}..HEAD`])).stdout.trim()) || 0;
    const commits = (await git.run(this.into(worktree), ['log', '--format=%h%x09%s%x09%an', '-20', `${base}..${worktree.branch}`])).stdout
      .split('\n')
      .filter(Boolean)
      .map((line) => {
        const [sha, subject, author] = line.split('\t');
        return { sha: sha ?? '', subject: subject ?? '', author: author ?? '' };
      });
    const links = linksIn(this, worktree);
    const skip = new Set(links);
    const counted = (await git.run(worktree.path, ['diff', '--numstat', base])).stdout
      .split('\n')
      .filter(Boolean)
      .map((line) => {
        const [added, removed, ...file] = line.split('\t');
        return { path: file.join('\t'), added: added === '-' ? null : Number(added), removed: removed === '-' ? null : Number(removed) };
      });
    const fresh = (await git.run(worktree.path, ['ls-files', '--others', '--exclude-standard'])).stdout
      .split('\n')
      .filter(Boolean)
      .map((file) => ({ path: file, added: null, removed: null }));
    const files = [...counted, ...fresh].filter((file) => !skip.has(file.path));
    const uncommitted = (await git.run(worktree.path, ['status', '--porcelain'])).stdout.split('\n').filter((line) => line.length > 3 && !skip.has(line.slice(3).replace(/\/$/, ''))).length;
    const started = (await git.run(this.into(worktree), ['log', '-1', '--format=%h%x09%s', base])).stdout.trim().split('\t');
    return { worktreeId: worktree.id, branch: worktree.branch, path: worktree.path, startedFrom: { sha: started[0] ?? base.slice(0, 7), subject: started[1] ?? '' }, yourBranch, behind, commits, uncommitted, files, links, preview: (await this.preview(id))?.yours ?? [] };
  }

  /** A copy is handed to another job: a stopped slice's next build carries on in the copy that holds its work. */
  handOver(id: string, runId: string): void {
    this.deps.core.run('UPDATE worktrees SET run_id = ? WHERE id = ?', runId, id);
    this.deps.core.emit({ table: 'worktrees', op: 'update', id, runId });
  }

  /** A copy's changes, line by line, from where it started to its files as they are now (docs/plans/relay-app.md, A.7). */
  async changes(id: string): Promise<SliceChanges | undefined> {
    const worktree = this.get(id);
    if (!worktree || worktree.state !== 'ready' || !fs.existsSync(worktree.path)) {
      return undefined;
    }
    const base = (await this.deps.git.run(this.into(worktree), ['merge-base', 'HEAD', worktree.branch])).stdout.trim() || worktree.baseCommit;
    return { from: 'copy', base: base.slice(0, 7), tip: null, files: await changesBetween(this.deps.git, worktree.path, base, null, linksIn(this, worktree)) };
  }

  /**
   * Removes a worktree and its branch. Refused while it holds unmerged work, unless `discard` says
   * the user has confirmed that the work is to be thrown away.
   */
  async remove(id: string, options: { discard?: boolean; byItself?: boolean; /** An earlier build of a slice, replaced by a newer one that is merged. */ superseded?: boolean } = {}): Promise<Outcome<Worktree>> {
    const { git } = this.deps;
    const worktree = this.get(id);
    if (!worktree) {
      return refuse('not_found', `worktree ${id} does not exist`);
    }
    if (worktree.state === 'removed') {
      return ok(worktree);
    }
    if (!this.ours(worktree)) {
      this.deps.log.warn('worktree.not_this_home', { worktreeId: id });
      return refuse('conflict', `this copy was made by another Relay (${worktree.path}): it is that Relay's to remove`);
    }
    if (!options.discard && (await this.hasUnmergedWork(id))) {
      return refuse('conflict', 'this worktree holds work that has not been merged; removing it would throw that work away');
    }
    // (whatever happens to the job's work, what was changed in Relay's folder here is kept, in the project's own)
    if (worktree.state === 'ready' && fs.existsSync(worktree.path)) {
      await relayOut(this, worktree).catch(() => undefined);
    }
    // (the product, when it runs from this copy, is stopped with its own stop command while the folder is still there)
    await this.leaving?.(worktree.path).catch(() => undefined);
    await this.queued(worktree.repoRoot, async () => {
      await git.run(worktree.repoRoot, ['worktree', 'remove', '--force', worktree.path]);
      await fs.promises.rm(worktree.path, { recursive: true, force: true });
      await git.run(worktree.repoRoot, ['worktree', 'prune']);
      await git.run(worktree.repoRoot, ['branch', '-D', worktree.branch]);
    });
    await this.deps.changes.unpin(worktree.repoRoot, `worktrees/${id}`);
    this.deps.changes.forget(worktree.path);
    this.syncHeads.delete(id);
    this.deps.core.run('UPDATE worktrees SET removed_at = ? WHERE id = ?', this.deps.core.clock.now(), id);
    this.move(id, 'removed');
    this.deps.log.info('worktree.removed', { worktreeId: id, discarded: !!options.discard });
    this.note(
      worktree,
      'copy',
      'copy_removed',
      worktree.kind === 'milestone' ? 'Removed the milestone\'s own worktree and branch: it is merged' : options.superseded ? 'Removed an earlier build of a slice, by itself: a newer build of it is merged' : options.discard ? 'Threw away a job\'s copy of the project and its work, as you asked' : options.byItself ? 'Removed a finished job\'s copy of the project, by itself: it held nothing that is not in your project' : 'Removed the job\'s copy of the project: its work is in your project',
      { ref: worktree.branch },
    );
    return ok(this.get(id) as Worktree);
  }

  /**
   * A copy let go when its project is removed from Relay: what runs from it is stopped, its folder goes and git
   * forgets it. Nothing is carried anywhere, so nothing in the project's folder changes. `kept`: its work was saved
   * with Relay's data to come back (`keepCopy` in src/app/engine/removal.ts), so its record stays as it is and its
   * branch and pin are left for the caller; otherwise it is removed with its branch.
   */
  async letGo(id: string, kept = false): Promise<void> {
    const { git } = this.deps;
    const worktree = this.get(id);
    if (!worktree || worktree.state === 'removed') {
      return;
    }
    // (another Relay's copy, in a store copied from it: never removed here)
    if (!this.ours(worktree)) {
      this.deps.log.warn('worktree.not_this_home', { worktreeId: id });
      return;
    }
    await this.leaving?.(worktree.path).catch(() => undefined);
    await this.queued(worktree.repoRoot, async () => {
      await git.run(worktree.repoRoot, ['worktree', 'remove', '--force', worktree.path]);
      await fs.promises.rm(worktree.path, { recursive: true, force: true });
      await git.run(worktree.repoRoot, ['worktree', 'prune']);
      if (!kept) {
        await git.run(worktree.repoRoot, ['branch', '-D', worktree.branch]);
      }
    });
    if (kept) {
      this.deps.changes.forget(worktree.path);
      this.syncHeads.delete(id);
      return;
    }
    await this.deps.changes.unpin(worktree.repoRoot, `worktrees/${id}`);
    this.deps.changes.forget(worktree.path);
    this.syncHeads.delete(id);
    this.deps.core.run('UPDATE worktrees SET removed_at = ? WHERE id = ?', this.deps.core.clock.now(), id);
    if (worktree.state === 'ready' || worktree.state === 'failed') {
      this.move(id, 'removed');
    } else {
      this.deps.core.run("UPDATE worktrees SET state = 'removed' WHERE id = ?", id);
    }
    this.note(worktree, 'copy', 'copy_removed', 'Removed the copy and its branch: the project was removed from Relay', { ref: worktree.branch });
  }

  /** Whether git ignores a file in a folder (see `ignored` in worktreeMerge.ts). */
  ignored(repoRoot: string, file: string): Promise<boolean> {
    return ignored(this, repoRoot, file);
  }

  /** Runs one piece of git work on a folder when everything asked of it before has finished: git's own locks never collide. */
  exclusive<T>(folder: string, work: () => Promise<T>): Promise<T> {
    return this.queued(folder, work);
  }

  queued<T>(repoRoot: string, work: () => Promise<T>): Promise<T> {
    const next = (this.queues.get(repoRoot) ?? Promise.resolve()).then(work, work);
    this.queues.set(repoRoot, next.catch(() => undefined));
    return next;
  }

  step(id: string, step: string): void {
    this.deps.core.transaction(() => {
      this.deps.core.run('UPDATE worktrees SET step = ? WHERE id = ?', step, id);
      this.deps.core.emit({ table: 'worktrees', op: 'update', id, runId: this.get(id)?.runId ?? undefined });
    });
  }

  move(id: string, to: Worktree['state']): void {
    this.deps.core.move({ table: 'worktrees', id, to, map: WORKTREE_TRANSITIONS, read: (key) => this.get(key), event: (worktree) => ({ id: worktree.id, runId: worktree.runId ?? undefined }) });
  }
}
