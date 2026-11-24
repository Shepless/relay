import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { FileChange } from '../../shared/contracts/changes';
import { relativeInside } from '../../shared/contracts/changes';
import { worktreeSettingsSchema, type Worktree, type WorktreeSettings } from '../../shared/contracts/worktrees';
import { validate } from '../../shared/validate';
import type { Changes } from '../changes/Changes';
import type { CommandRunner } from '../commands/CommandRunner';
import type { GitRunner } from '../git/Git';
import type { GitActivity } from '../git/GitActivity';
import type { GitJob } from '../../shared/contracts/git';
import { Consents } from '../store/Consents';
import { ok, refuse, type Outcome, type RuntimeLog, type StoreCore } from '../store/StoreCore';
import { WORKTREE_TRANSITIONS } from '../store/transitions';

const COLUMNS = `id, repo_root AS repoRoot, path, branch, base_commit AS baseCommit, base_tree AS baseTree, run_id AS runId, state, step,
  created_at AS createdAt, removed_at AS removedAt, kind, target_id AS targetId`;

export interface WorktreeDeps {
  core: StoreCore;
  git: GitRunner;
  changes: Changes;
  commands: CommandRunner;
  consents: Consents;
  log: RuntimeLog;
  /** Where worktrees are made: `<home>/<project>-<hash>/<name>`. */
  home: string;
}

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

  /**
   * Asked when the project's own rule for commit messages refuses Relay's: an agent's message that follows the
   * rule, told what the rule said; undefined when none could be had (set by the runtime).
   */
  reword: ((input: { folder: string; message: string; refusal: string }) => Promise<string | undefined>) | undefined;

  /** Messages already reworded for a project's rule, so the same one is not asked for twice. */
  private readonly reworded = new Map<string, string>();

  constructor(private readonly deps: WorktreeDeps) {}

  /**
   * The message Relay commits or merges with in a folder, held to the project's own rule for messages (its
   * commit-msg hook) before anything is committed: a message the rule refuses is reworded by an agent, told why,
   * and checked again. Asked first, so a merge never stops half way on a message. Refused, in the rule's own
   * words, when no message passes. Every commit and merge Relay makes asks this; none decides it itself.
   */
  async messageFor(folder: string, message: string): Promise<Outcome<string>> {
    const top = (await this.deps.git.run(folder, ['rev-parse', '--show-toplevel'])).stdout.trim() || folder;
    const at = await this.deps.git.run(top, ['rev-parse', '--git-path', 'hooks/commit-msg']);
    const hook = at.code === 0 && at.stdout.trim() ? path.resolve(top, at.stdout.trim()) : undefined;
    try {
      if (!hook) {
        return ok(message);
      }
      fs.accessSync(hook, fs.constants.X_OK);
    } catch {
      return ok(message);
    }
    // (the same rule in the project and in each of its copies: one repository, the hook at the same place in each)
    const common = (await this.deps.git.run(top, ['rev-parse', '--git-common-dir'])).stdout.trim();
    const key = `${path.resolve(top, common)}\0${path.relative(top, hook)}\0${message}`;
    let tried = this.reworded.get(key) ?? message;
    let why = '';
    for (let round = 0; round < 3; round++) {
      why = await refusedBy(hook, top, tried);
      if (!why) {
        if (tried !== message) {
          this.reworded.set(key, tried);
          this.deps.log.info('commit.reworded', { rounds: round });
        }
        return ok(tried);
      }
      const next = round < 2 ? (await this.reword?.({ folder: top, message: tried, refusal: why }).catch(() => undefined))?.trim() : undefined;
      if (!next || next === tried) {
        break;
      }
      tried = next;
    }
    this.deps.log.warn('commit.message_refused', { hook: path.basename(hook) });
    return refuse('conflict', `the project's own rule for commit messages (${path.relative(top, hook) || hook}) refused it, and no message that follows it could be written: ${why}`);
  }

  /** Records one git action on a copy or on the checkout it came from. */
  private note(worktree: Worktree, place: 'checkout' | 'copy', kind: string, text: string, more: { outcome?: 'done' | 'failed' | 'note'; detail?: string | null; ref?: string | null } = {}): void {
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
  private async headOf(folder: string): Promise<string> {
    return (await this.deps.git.run(folder, ['rev-parse', '--short', 'HEAD'])).stdout.trim();
  }

  get(id: string): Worktree | undefined {
    return this.deps.core.get<Worktree>(`SELECT ${COLUMNS} FROM worktrees WHERE id = ?`, id);
  }

  list(): Worktree[] {
    return this.deps.core.all<Worktree>(`SELECT ${COLUMNS} FROM worktrees ORDER BY created_at, rowid`);
  }

  /** The top of the git work tree a folder is in; undefined when it is not in one. */
  async repoRootOf(folder: string): Promise<string | undefined> {
    const top = await this.deps.git.run(folder, ['rev-parse', '--show-toplevel']);
    return top.code === 0 && top.stdout.trim() ? top.stdout.trim() : undefined;
  }

  /** The project's `.relay/worktrees.json`, or the defaults (nothing linked, copied or run) when there is none or it is not valid. */
  settingsOf(repoRoot: string): WorktreeSettings {
    try {
      const parsed = validate(worktreeSettingsSchema, JSON.parse(fs.readFileSync(path.join(repoRoot, '.relay', 'worktrees.json'), 'utf8')));
      if (parsed.ok) {
        return parsed.value;
      }
      this.deps.log.warn('worktree.settings_invalid', { repoRoot, issues: parsed.issues.length });
    } catch {
      // no file: defaults
    }
    return { link: [], copy: [] };
  }

  /**
   * Makes a worktree on a new branch, and makes it usable: shared folders linked, ignored files
   * copied, the setup command run when the user has allowed it. It starts at the folder's current
   * commit, or, given a worktree to merge into (a slice's milestone), at that worktree's commit.
   * Resolves when it is ready (or failed); the row's `step` shows progress meanwhile.
   *
   * `branch` names the branch (a slice's `slice/<name>`, a milestone's `milestone/<name>`); without
   * it the branch is `relay/<label>-<id>`. A milestone's branch that exists already is checked out
   * as it is; any other name that is taken gets a number.
   */
  async create(input: { folder: string; label: string; runId?: string | null; kind?: 'job' | 'milestone'; branch?: string; targetId?: string }): Promise<Outcome<Worktree>> {
    const { core, git, log } = this.deps;
    const repoRoot = await this.repoRootOf(input.folder);
    const into = input.targetId ? this.get(input.targetId) : undefined;
    if (input.targetId && into?.state !== 'ready') {
      return refuse('conflict', 'the worktree this one is to be merged into is not ready');
    }
    const head = repoRoot ? await git.run(into?.path ?? repoRoot, ['rev-parse', 'HEAD']) : undefined;
    if (!repoRoot || !head || head.code !== 0) {
      return refuse('conflict', `${input.folder} is not a git repository with a commit; a worktree needs one`);
    }
    const id = core.ids.next();
    const kind = input.kind ?? 'job';
    const taken = async (name: string) => (await git.run(repoRoot, ['rev-parse', '-q', '--verify', `refs/heads/${name}`])).code === 0;
    const named = input.branch?.replace(/[^A-Za-z0-9._/-]+/g, '-').replace(/\/{2,}/g, '/').replace(/^[-/.]+|[-/.]+$/g, '');
    const slug = named ? named.replace(/\//g, '-') : `${input.label.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 24) || 'run'}-${createHash('sha256').update(id).digest('hex').slice(0, 6)}`;
    let branch = named || `relay/${slug}`;
    // (a milestone's own branch is carried on with; a slice built again while an earlier build's branch is kept gets a number)
    const existing = await taken(branch);
    if (existing && kind !== 'milestone') {
      let n = 2;
      while (await taken(`${branch}-${n}`)) {
        n++;
      }
      branch = `${branch}-${n}`;
    }
    // Where it starts: the commit it was cut from, or a milestone's existing branch as it stands
    const start = existing && kind === 'milestone' ? (await git.run(repoRoot, ['rev-parse', branch])).stdout.trim() : head.stdout.trim();
    const project = `${path.basename(repoRoot).replace(/[^A-Za-z0-9._-]/g, '-')}-${createHash('sha256').update(repoRoot).digest('hex').slice(0, 8)}`;
    const target = path.join(this.deps.home, project, named ? `${branch.replace(/\//g, '-')}-${createHash('sha256').update(id).digest('hex').slice(0, 6)}` : slug);
    core.transaction(() => {
      core.run(
        `INSERT INTO worktrees (id, repo_root, path, branch, base_commit, run_id, state, step, created_at, kind, target_id) VALUES (?, ?, ?, ?, ?, ?, 'creating', 'adding', ?, ?, ?)`,
        id,
        repoRoot,
        target,
        branch,
        start,
        input.runId ?? null,
        core.clock.now(),
        kind,
        input.targetId ?? null,
      );
      core.emit({ table: 'worktrees', op: 'insert', id, runId: input.runId ?? undefined });
    });
    const facts = { worktreeId: id, runId: input.runId ?? null };
    log.info('worktree.creating', facts);

    const fail = (step: string): Outcome<Worktree> => {
      this.step(id, step);
      this.move(id, 'failed');
      log.warn('worktree.failed', { ...facts, step });
      return refuse('conflict', `the worktree could not be made (${step})`);
    };
    await fs.promises.mkdir(path.dirname(target), { recursive: true });
    const added = await this.queued(repoRoot, () => git.run(repoRoot, existing && kind === 'milestone' ? ['worktree', 'add', target, branch] : ['worktree', 'add', '-b', branch, target, start]));
    if (added.code !== 0) {
      return fail('add_failed');
    }

    const settings = this.settingsOf(repoRoot);
    this.step(id, 'linking');
    for (const shared of settings.link) {
      const inside = relativeInside(repoRoot, shared);
      const source = inside && path.join(repoRoot, inside);
      // Only something git ignores is linked: a tracked folder is already in the worktree
      if (inside && source && fs.existsSync(source) && !fs.existsSync(path.join(target, inside)) && (await this.ignored(repoRoot, inside))) {
        await fs.promises.mkdir(path.dirname(path.join(target, inside)), { recursive: true });
        await fs.promises.symlink(source, path.join(target, inside), fs.statSync(source).isDirectory() ? 'dir' : 'file').catch(() => undefined);
      }
    }
    this.step(id, 'copying');
    for (const file of settings.copy) {
      const inside = relativeInside(repoRoot, file);
      const source = inside && path.join(repoRoot, inside);
      if (inside && source && fs.existsSync(source) && fs.statSync(source).isFile() && (await this.ignored(repoRoot, inside))) {
        await fs.promises.mkdir(path.dirname(path.join(target, inside)), { recursive: true });
        await fs.promises.copyFile(source, path.join(target, inside)).catch(() => undefined);
      }
    }
    let step = 'done';
    if (settings.setup) {
      if (this.deps.consents.allowed(Consents.commandKey('setup', repoRoot, settings.setup))) {
        const ran = await this.runSetup(id);
        if (!ran.ok) {
          return fail('setup_failed');
        }
      } else {
        // Usable without it; the setup runs once the user allows it (asked by whoever asked for the worktree)
        step = 'setup_needs_consent';
      }
    }
    // Measured after linking, copying and setup, so those are never part of what the run "changed"
    const baseTree = await this.deps.changes.snapshot(target, facts);
    if (baseTree) {
      core.run('UPDATE worktrees SET base_tree = ? WHERE id = ?', baseTree, id);
      await this.deps.changes.pin(repoRoot, `worktrees/${id}`, baseTree);
    }
    this.step(id, step);
    this.move(id, 'ready');
    log.info('worktree.ready', { ...facts, step: this.get(id)?.step ?? '' });
    this.note(this.get(id) as Worktree, 'copy', 'copy_made', kind === 'milestone' ? `Made the milestone's own worktree and branch, from ${start.slice(0, 7)}: its slices are merged there` : `Made a worktree for a job, on its own branch, from ${start.slice(0, 7)}`, { ref: branch });
    return ok(this.get(id) as Worktree);
  }

  /** Runs the project's setup command in a worktree. The caller has the user's consent. */
  async runSetup(id: string): Promise<Outcome<Worktree>> {
    const worktree = this.get(id);
    const setup = worktree && this.settingsOf(worktree.repoRoot).setup;
    if (!worktree || !setup) {
      return refuse('not_found', `worktree ${id} has no setup command`);
    }
    this.step(id, 'setup');
    const result = await this.deps.commands.run({ cwd: worktree.path, command: setup });
    this.deps.log.info('worktree.setup', { worktreeId: id, code: result.code, timedOut: result.timedOut });
    if (result.code !== 0) {
      this.step(id, 'setup_failed');
      return refuse('conflict', `the setup command ended with ${result.timedOut ? 'a timeout' : `exit code ${result.code}`}`);
    }
    this.step(id, 'done');
    return ok(this.get(id) as Worktree);
  }

  /** What the run changed: the worktree as it is now against where it started, untracked files included. */
  async diff(id: string): Promise<Outcome<FileChange[]>> {
    const worktree = this.get(id);
    if (!worktree || worktree.state !== 'ready' || !worktree.baseTree) {
      return refuse('not_found', `worktree ${id} is not ready`);
    }
    const now = await this.deps.changes.snapshot(worktree.path, { worktreeId: id });
    return now ? ok(await this.deps.changes.diff(worktree.path, worktree.baseTree, now)) : refuse('conflict', 'the worktree could not be read');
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
  async unmerged(id: string): Promise<{ files: string[]; commits: number } | undefined> {
    const worktree = this.get(id);
    if (!worktree || worktree.state !== 'ready') {
      return undefined;
    }
    const links = this.links(worktree);
    const dirty = await this.deps.git.run(worktree.path, ['status', '--porcelain', '-z', '--untracked-files=all']);
    const entries = dirty.stdout.split('\0').filter(Boolean);
    const files: string[] = [];
    for (let at = 0; at < entries.length; at++) {
      const file = entries[at].slice(3).replace(/\\/g, '/');
      // (a rename or copy is followed by its old name, which is not a file of its own)
      if (/^[RC]/.test(entries[at])) {
        at++;
      }
      if (!links.some((link) => file === link || file.startsWith(`${link.replace(/\/$/, '')}/`))) {
        files.push(file);
      }
    }
    const ahead = await this.deps.git.run(this.into(worktree), ['rev-list', '--count', `HEAD..${worktree.branch}`]);
    return { files, commits: ahead.code === 0 ? Number(ahead.stdout.trim()) || 0 : 0 };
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
    if (!(await this.stage(worktree))) {
      return ok({ committed: false });
    }
    const said = await this.messageFor(worktree.path, message);
    if (!said.ok) {
      return refuse('conflict', `the run's changes could not be committed on its branch: ${said.detail}`);
    }
    // (the user's own git identity when they have one; Relay's only as a fallback)
    const named = (await git.run(worktree.path, ['config', 'user.email'])).stdout.trim();
    const committed = await git.run(worktree.path, ['commit', '-m', said.value], named ? {} : { env: { GIT_AUTHOR_NAME: 'Relay', GIT_AUTHOR_EMAIL: 'relay@localhost', GIT_COMMITTER_NAME: 'Relay', GIT_COMMITTER_EMAIL: 'relay@localhost' } });
    if (committed.code === 0) {
      this.note(worktree, 'copy', 'committed', `Committed the job's work in its copy`, { ref: await this.headOf(worktree.path) });
    }
    return committed.code === 0 ? ok({ committed: true }) : refuse('conflict', `the run's changes could not be committed on its branch: git said ${gitSaid(committed)}`);
  }

  /**
   * Commits Relay's own report files (a job's receipts) in the project, on their own: only those
   * files, whatever else the user has staged or changed, and only ones git does not track yet.
   * Without this, every job added to the project left its receipt behind as a change of the user's.
   */
  async commitReports(repoRoot: string, files: string[], message: string): Promise<string[]> {
    return this.queued(repoRoot, () => this.commitReportsNow(repoRoot, files, message));
  }

  private async commitReportsNow(repoRoot: string, files: string[], message: string): Promise<string[]> {
    const { git } = this.deps;
    const relative = files.map((file) => path.relative(repoRoot, file)).filter((file) => file && !file.startsWith('..') && !path.isAbsolute(file) && fs.existsSync(path.join(repoRoot, file)));
    const untracked = [];
    for (const file of relative) {
      if ((await git.run(repoRoot, ['ls-files', '--error-unmatch', '--', file])).code !== 0) {
        untracked.push(file);
      }
    }
    if (!untracked.length) {
      return [];
    }
    const said = await this.messageFor(repoRoot, message);
    if (!said.ok) {
      return [];
    }
    if ((await git.run(repoRoot, ['add', '--', ...untracked])).code !== 0) {
      return [];
    }
    const named = (await git.run(repoRoot, ['config', 'user.email'])).stdout.trim();
    // (--only: just these files go in, and what the user has staged stays staged)
    const committed = await git.run(repoRoot, ['commit', '-q', '--only', '-m', said.value, '--', ...untracked], named ? {} : { env: { GIT_AUTHOR_NAME: 'Relay', GIT_AUTHOR_EMAIL: 'relay@localhost', GIT_COMMITTER_NAME: 'Relay', GIT_COMMITTER_EMAIL: 'relay@localhost' } });
    if (committed.code !== 0) {
      // (not committed: put back as they were, untracked)
      await git.run(repoRoot, ['reset', '-q', '--', ...untracked]);
      return [];
    }
    this.activity?.record({ repoRoot, place: 'checkout', kind: 'reports', text: `Committed Relay's report on the job (${untracked.length} file${untracked.length === 1 ? '' : 's'}), on its own`, detail: untracked.join(', '), ref: await this.headOf(repoRoot) });
    return untracked;
  }

  /**
   * Commits files Relay itself wrote in the project (a knowledge topic it updated), on their own: only
   * those paths, whatever else the user has staged or changed. Relay's own files are never left behind
   * as uncommitted changes of the user's, where they would be in the way of the next merge. Returns
   * what was committed; nothing when the folder is not in git or git would not commit.
   */
  async commitOwn(folder: string, files: string[], message: string): Promise<string[]> {
    const repoRoot = files.length ? await this.repoRootOf(folder) : undefined;
    return repoRoot ? this.queued(repoRoot, () => this.commitOwnNow(repoRoot, folder, files, message)) : [];
  }

  private async commitOwnNow(repoRoot: string, folder: string, files: string[], message: string): Promise<string[]> {
    const { git } = this.deps;
    const said = await this.messageFor(folder, message);
    if (!said.ok) {
      return [];
    }
    if ((await git.run(folder, ['add', '-A', '--', ...files])).code !== 0) {
      return [];
    }
    // (nothing of these paths differs from what is committed: nothing to do)
    if ((await git.run(folder, ['diff', '--cached', '--quiet', '--', ...files])).code === 0) {
      return [];
    }
    const named = (await git.run(folder, ['config', 'user.email'])).stdout.trim();
    const committed = await git.run(folder, ['commit', '-q', '--only', '-m', said.value, '--', ...files], named ? {} : { env: { GIT_AUTHOR_NAME: 'Relay', GIT_AUTHOR_EMAIL: 'relay@localhost', GIT_COMMITTER_NAME: 'Relay', GIT_COMMITTER_EMAIL: 'relay@localhost' } });
    if (committed.code !== 0) {
      await git.run(folder, ['reset', '-q', '--', ...files]);
      return [];
    }
    this.activity?.record({ repoRoot, place: 'checkout', kind: 'own_files', text: `Committed Relay's own files (${files.length}), on their own: ${message}`, detail: files.join(', '), ref: await this.headOf(folder) });
    return files;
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
    const head = (await git.run(this.into(worktree), ['rev-parse', 'HEAD'])).stdout.trim();
    const behind = await git.run(this.into(worktree), ['rev-list', '--count', `${worktree.branch}..${head}`]);
    if (!head || Number(behind.stdout.trim()) === 0) {
      return ok({ updated: false, clash: [] });
    }
    const said = await this.messageFor(worktree.path, `Merge your project's latest (${head.slice(0, 7)}) into ${worktree.branch}`);
    if (!said.ok) {
      return refuse('conflict', `your project's latest could not be brought into the job's copy: ${said.detail}`);
    }
    const named = (await git.run(worktree.path, ['config', 'user.email'])).stdout.trim();
    const merged = await git.run(worktree.path, ['merge', '-m', said.value, head], named ? {} : { env: { GIT_AUTHOR_NAME: 'Relay', GIT_AUTHOR_EMAIL: 'relay@localhost', GIT_COMMITTER_NAME: 'Relay', GIT_COMMITTER_EMAIL: 'relay@localhost' } });
    if (merged.code !== 0) {
      const clash = (await git.run(worktree.path, ['diff', '--name-only', '--diff-filter=U'])).stdout.split('\n').map((line) => line.trim()).filter(Boolean);
      if (options.keep && clash.length) {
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
   * with what the worktree is merged into now part of its branch. Files the agent settled but did not
   * commit are committed here. Markers still in a file, or a merge the agent gave up, mean it is not:
   * the merge is undone and the worktree is as it was before.
   */
  async settled(id: string): Promise<boolean> {
    const { git } = this.deps;
    const worktree = this.get(id);
    if (!worktree || worktree.state !== 'ready') {
      return false;
    }
    const head = (await git.run(this.into(worktree), ['rev-parse', 'HEAD'])).stdout.trim();
    const undo = async () => {
      await git.run(worktree.path, ['merge', '--abort']);
      this.note(worktree, 'copy', 'synced', 'A clash could not be settled; the merge was undone', { outcome: 'failed', ref: head.slice(0, 7) });
      return false;
    };
    if ((await git.run(worktree.path, ['rev-parse', '-q', '--verify', 'MERGE_HEAD'])).code === 0) {
      await this.stage(worktree);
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
      const merging = (await git.run(worktree.path, ['rev-parse', '--short', 'MERGE_HEAD'])).stdout.trim();
      const said = await this.messageFor(worktree.path, `Merge your project's latest (${merging || head.slice(0, 7)}) into ${worktree.branch}`);
      if (!said.ok) {
        return undo();
      }
      const named = (await git.run(worktree.path, ['config', 'user.email'])).stdout.trim();
      const committed = await git.run(worktree.path, ['commit', '-m', said.value], named ? {} : { env: { GIT_AUTHOR_NAME: 'Relay', GIT_AUTHOR_EMAIL: 'relay@localhost', GIT_COMMITTER_NAME: 'Relay', GIT_COMMITTER_EMAIL: 'relay@localhost' } });
      if (committed.code !== 0) {
        return undo();
      }
    }
    // (given up by the agent, or never merged: what it is merged into is not part of its branch)
    if (!head || Number((await git.run(worktree.path, ['rev-list', '--count', `HEAD..${head}`])).stdout.trim()) !== 0) {
      return false;
    }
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
   * Whether the project still has checked out the line of work the job began from: the commit it
   * started at is in what is checked out now. False after the user switched to an unrelated branch.
   */
  async fromHere(id: string): Promise<boolean> {
    const worktree = this.get(id);
    return !!worktree && (await this.deps.git.run(this.into(worktree), ['merge-base', '--is-ancestor', worktree.baseCommit, 'HEAD'])).code === 0;
  }

  /**
   * Adds the job's branch to the project. Changes of the user's own to files the job also changed are
   * carried over when they combine cleanly with the job's (they are put back on top, as uncommitted
   * changes). Ones that overlap the job's stop it, named, unless `setAside` is given: then they are
   * kept in git's stash under a plain name, and that stash is returned so they can be brought back.
   */
  async merge(id: string, message: string, options: { setAside?: boolean; /** Never make way for the user's uncommitted changes (not carried over, not set aside): refused, named, with nothing touched. A milestone is merged this way. */ strict?: boolean } = {}): Promise<Outcome<{ merged: boolean; files: FileChange[]; carried?: string[]; setAside?: { stash: string; label: string; files: string[] }; /** The merge it made, and the branch it went into. */ commit?: string; into?: string }>> {
    // One git operation at a time on the checkout it is merged into (a receipt or a knowledge commit there waits its turn)
    const worktree = this.get(id);
    return this.queued(worktree ? this.into(worktree) : id, () => this.mergeNow(id, message, options));
  }

  private async mergeNow(id: string, message: string, options: { setAside?: boolean; strict?: boolean }): Promise<Outcome<{ merged: boolean; files: FileChange[]; carried?: string[]; setAside?: { stash: string; label: string; files: string[] }; /** The merge it made, and the branch it went into. */ commit?: string; into?: string }>> {
    const { git } = this.deps;
    const worktree = this.get(id);
    if (!worktree || worktree.state !== 'ready') {
      return refuse('not_found', `worktree ${id} is not ready`);
    }
    const files = await this.diff(id);
    const identity = { GIT_AUTHOR_NAME: 'Relay', GIT_AUTHOR_EMAIL: 'relay@localhost', GIT_COMMITTER_NAME: 'Relay', GIT_COMMITTER_EMAIL: 'relay@localhost' };
    if (await this.stage(worktree)) {
      const said = await this.messageFor(worktree.path, message);
      if (!said.ok) {
        return refuse('conflict', `the run's changes could not be committed on its branch: ${said.detail}`);
      }
      // (the user's own git identity when they have one; Relay's only as a fallback)
      const named = (await git.run(worktree.path, ['config', 'user.email'])).stdout.trim();
      const committed = await git.run(worktree.path, ['commit', '-m', said.value], named ? {} : { env: identity });
      if (committed.code !== 0) {
        return refuse('conflict', `the run's changes could not be committed on its branch: git said ${gitSaid(committed)}`);
      }
      this.note(worktree, 'copy', 'committed', `Committed the job's work in its copy`, { ref: await this.headOf(worktree.path) });
    }
    const ahead = await git.run(this.into(worktree), ['rev-list', '--count', `HEAD..${worktree.branch}`]);
    if (Number(ahead.stdout.trim()) === 0) {
      return ok({ merged: false, files: files.ok ? files.value : [] });
    }
    // The user's own checkout: a merge of theirs that is under way is theirs to finish, never Relay's to
    // abort; and work is only added to a branch, never onto a commit checked out with no branch
    if ((await git.run(this.into(worktree), ['rev-parse', '-q', '--verify', 'MERGE_HEAD'])).code === 0) {
      return refuse('conflict', 'your project has a merge of its own under way. Finish or abort that merge, then try again.');
    }
    if ((await git.run(this.into(worktree), ['symbolic-ref', '-q', 'HEAD'])).code !== 0) {
      return refuse('conflict', 'your project is not on a branch (a single commit is checked out). Switch to the branch the work belongs on, then try again.');
    }
    const mergeSaid = await this.messageFor(this.into(worktree), message);
    if (!mergeSaid.ok) {
      return refuse('conflict', `it could not be merged: ${mergeSaid.detail}`);
    }
    const named = (await git.run(this.into(worktree), ['config', 'user.email'])).stdout.trim();
    const mergeOnce = () => git.run(this.into(worktree), ['merge', '--no-ff', '-m', mergeSaid.value, worktree.branch], named ? {} : { env: identity });
    let merged = await mergeOnce();
    // Files of the user's own, not in git, in the way of the job's: when each is exactly what the job
    // adds (copied there already, by an agent or by hand), nothing is at stake: they make way and the
    // merge puts the same files back. One that differs stops it, named.
    if (merged.code !== 0) {
      const lines = `${merged.stderr}\n${merged.stdout}`.split('\n');
      const at = lines.findIndex((line) => /untracked working tree files would be overwritten/i.test(line));
      const untracked = at < 0 ? [] : lines.slice(at + 1).filter((line) => /^\s+\S/.test(line)).map((line) => line.trim());
      const same = untracked.length
        ? await Promise.all(
            untracked.map(async (file) => {
              const ours = await git.run(this.into(worktree), ['hash-object', '--', file]);
              const theirs = await git.run(this.into(worktree), ['rev-parse', '-q', '--verify', `${worktree.branch}:${file}`]);
              return ours.code === 0 && theirs.code === 0 && ours.stdout.trim() === theirs.stdout.trim();
            }),
          )
        : [];
      if (untracked.length && same.every(Boolean)) {
        await git.run(this.into(worktree), ['merge', '--abort']);
        const kept = untracked.map((file) => ({ file, bytes: fs.readFileSync(path.join(this.into(worktree), file)) }));
        for (const { file } of kept) {
          fs.rmSync(path.join(this.into(worktree), file), { force: true });
        }
        merged = await mergeOnce();
        if (merged.code !== 0) {
          // (the merge failed for another reason: the user's files are put back exactly)
          await git.run(this.into(worktree), ['merge', '--abort']);
          for (const { file, bytes } of kept) {
            fs.mkdirSync(path.dirname(path.join(this.into(worktree), file)), { recursive: true });
            fs.writeFileSync(path.join(this.into(worktree), file), bytes);
          }
        } else {
          this.deps.log.info('worktree.same_files_made_way', { worktreeId: id, files: kept.length });
        }
      }
    }
    if (merged.code !== 0) {
      // (only a merge Relay itself just started is undone)
      await git.run(this.into(worktree), ['merge', '--abort']);
      this.deps.log.info('worktree.merge_refused', { worktreeId: id, git: gitSaid(merged) });
      // Files of the user's own in the way: git names them, one per line, under what it would do to them
      const inWay = (heading: RegExp) => {
        const lines = `${merged.stderr}\n${merged.stdout}`.split('\n');
        const at = lines.findIndex((line) => heading.test(line));
        return at < 0 ? [] : lines.slice(at + 1).filter((line) => /^\s+\S/.test(line)).map((line) => line.trim());
      };
      const untracked = inWay(/untracked working tree files would be (overwritten|removed)/i);
      const changed = inWay(/local changes to the following files would be overwritten/i);
      // The user's own changes in the way: carried over when each combines cleanly with the job's
      // version, or set aside when asked. Either way they are first kept in git's stash, so nothing of
      // theirs can be lost: the stash goes only once they are back.
      const own = [...changed, ...untracked];
      const carry = !options.strict && own.length && !untracked.length ? await this.combine(this.into(worktree), worktree.path, changed) : undefined;
      if (!options.strict && own.length && (carry || options.setAside)) {
        const label = `Relay: your changes to ${own.join(', ')}, kept aside while adding "${message.split('\n')[0].slice(0, 80)}"`;
        const pushed = await git.run(this.into(worktree), ['stash', 'push', ...(untracked.length ? ['--include-untracked'] : []), '-m', label, '--', ...own]);
        const stash = pushed.code === 0 ? (await git.run(this.into(worktree), ['rev-parse', '-q', '--verify', 'stash@{0}'])).stdout.trim() : '';
        if (stash) {
          const again = await mergeOnce();
          if (again.code !== 0) {
            // (it failed for another reason: their changes are put back exactly as they were, or said to be in the stash)
            await git.run(this.into(worktree), ['merge', '--abort']);
            const kept = await this.stashDo(this.into(worktree), 'pop', stash);
            this.deps.log.warn('worktree.merge_refused', { worktreeId: id, git: gitSaid(again), ownChangesBack: !kept, ...(kept ? { pop: kept } : {}) });
            this.note(worktree, worktree.targetId ? 'copy' : 'checkout', 'set_aside', `Set aside your changes to ${own.length} file${own.length === 1 ? '' : 's'} in git's stash, to make room for the job's work`, { detail: own.join(', '), ref: stash });
            this.note(worktree, worktree.targetId ? 'copy' : 'checkout', 'refused', 'Tried to add the job\'s work; git refused, so nothing was merged', { outcome: 'failed', detail: gitSaid(again) });
            this.note(worktree, worktree.targetId ? 'copy' : 'checkout', kept ? 'not_put_back' : 'put_back', kept ? `Could not put your changes back (${kept}); they are in git's stash` : 'Put your changes back exactly as they were', { outcome: kept ? 'failed' : 'done', ref: stash });
            return refuse('conflict', `merging ${worktree.branch} did not apply cleanly, so nothing was merged: ${gitSaid(again)}${kept ? ` Your own changes are kept in git's stash as "${label}"; Relay could not put them back (${kept}).` : ''}`);
          }
          if (carry) {
            for (const [file, bytes] of carry) {
              fs.writeFileSync(path.join(this.into(worktree), file), bytes);
            }
            await this.stashDo(this.into(worktree), 'drop', stash);
            this.deps.log.info('worktree.own_changes_carried', { worktreeId: id, files: carry.size });
            this.deps.log.info('worktree.merged', { worktreeId: id });
            const at = await this.noteAdded(worktree, files.ok ? files.value.length : 0);
            this.note(worktree, worktree.targetId ? 'copy' : 'checkout', 'carried', `Put your changes to ${carry.size} file${carry.size === 1 ? '' : 's'} back on top of it, uncommitted`, { detail: [...carry.keys()].join(', ') });
            return ok({ merged: true, files: files.ok ? files.value : [], carried: [...carry.keys()], ...at });
          }
          this.deps.log.info('worktree.own_changes_set_aside', { worktreeId: id, files: own.length });
          this.deps.log.info('worktree.merged', { worktreeId: id });
          this.note(worktree, worktree.targetId ? 'copy' : 'checkout', 'set_aside', `Set aside your changes to ${own.length} file${own.length === 1 ? '' : 's'} in git's stash: they overlap the job's, and its chat is asked to combine them`, { detail: own.join(', '), ref: stash });
          const at = await this.noteAdded(worktree, files.ok ? files.value.length : 0);
          return ok({ merged: true, files: files.ok ? files.value : [], setAside: { stash, label, files: own }, ...at });
        }
      }
      // (refused for good: said in the record with what git said; a first attempt that made way for the user's changes is not)
      this.note(worktree, worktree.targetId ? 'copy' : 'checkout', 'refused', 'Tried to add the job\'s work; git refused, so nothing was merged', { outcome: 'failed', detail: own.length ? `Your uncommitted changes to ${own.join(', ')} are in the way.` : gitSaid(merged) });
      if (untracked.length) {
        return refuse('conflict', `in the way: ${untracked.join(', ')}. Your project folder already has ${untracked.length === 1 ? 'a file' : 'files'} of your own by ${untracked.length === 1 ? 'that name' : 'those names'}, not in git, that ${untracked.length === 1 ? 'differs' : 'differ'} from the job's.`);
      }
      if (changed.length) {
        return refuse('conflict', `in the way: ${changed.join(', ')}. Your uncommitted changes to ${changed.length === 1 ? 'it' : 'them'} overlap the job's own changes, so Relay cannot simply put yours back on top.`);
      }
      return refuse('conflict', `merging ${worktree.branch} did not apply cleanly, so nothing was merged: ${gitSaid(merged)}`);
    }
    this.deps.log.info('worktree.merged', { worktreeId: id });
    const at = await this.noteAdded(worktree, files.ok ? files.value.length : 0);
    return ok({ merged: true, files: files.ok ? files.value : [], ...at });
  }

  /**
   * What adding a copy's work would do to the user's own uncommitted edits, worked out without touching
   * anything: each file both have changed, and whether the user's edit combines cleanly with the job's
   * (it would be put back on top), overlaps it (the same lines), or is already the same. Undefined when the
   * copy is not ready.
   */
  async preview(id: string): Promise<{ jobFiles: number; yours: { path: string; state: 'combines' | 'overlaps' | 'same' }[] } | undefined> {
    const { git } = this.deps;
    const worktree = this.get(id);
    if (!worktree || worktree.state !== 'ready' || !fs.existsSync(worktree.path)) {
      return undefined;
    }
    const lines = (text: string) => text.split('\n').map((line) => line.trim()).filter(Boolean);
    // What the job changed: its copy as it is now against where it and the project last met
    const base = (await git.run(this.into(worktree), ['merge-base', 'HEAD', worktree.branch])).stdout.trim() || worktree.baseCommit;
    const links = new Set(this.links(worktree));
    const job = new Set([...lines((await git.run(worktree.path, ['diff', '--name-only', base])).stdout), ...lines((await git.run(worktree.path, ['ls-files', '--others', '--exclude-standard'])).stdout)].filter((file) => !links.has(file)));
    // What the user has changed and not committed
    // (a status line is two status letters, a space, then the path: not trimmed, or a leading space is lost)
    const mine = (await git.run(this.into(worktree), ['status', '--porcelain', '-uall'])).stdout
      .split('\n')
      .filter((line) => line.length > 3)
      .map((line) => ({ untracked: line.startsWith('??'), path: line.slice(3).replace(/^"|"$/g, '') }));
    const yours: { path: string; state: 'combines' | 'overlaps' | 'same' }[] = [];
    for (const file of mine.filter((candidate) => job.has(candidate.path))) {
      const ours = path.join(this.into(worktree), file.path);
      const theirs = path.join(worktree.path, file.path);
      if (fs.existsSync(ours) && fs.existsSync(theirs) && fs.readFileSync(ours).equals(fs.readFileSync(theirs))) {
        yours.push({ path: file.path, state: 'same' });
      } else if (file.untracked) {
        yours.push({ path: file.path, state: 'overlaps' });
      } else {
        yours.push({ path: file.path, state: (await this.combine(this.into(worktree), worktree.path, [file.path])) ? 'combines' : 'overlaps' });
      }
    }
    return { jobFiles: job.size, yours };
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
    const links = this.links(worktree);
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

  /** Records the job's work going into the user's branch, with the merge it made. */
  private async noteAdded(worktree: Worktree, files: number): Promise<{ commit: string; into: string }> {
    const branch = (await this.deps.git.run(this.into(worktree), ['symbolic-ref', '-q', '--short', 'HEAD'])).stdout.trim();
    const commit = await this.headOf(this.into(worktree));
    const what = worktree.kind === 'milestone' ? 'Merged the milestone into' : worktree.targetId ? 'Merged the slice into' : 'Added the job\'s work to';
    this.note(worktree, worktree.targetId ? 'copy' : 'checkout', 'added', `${what} ${branch || 'your branch'}, ${files} file${files === 1 ? '' : 's'}`, { ref: commit });
    return { commit, into: branch };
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
    if (!options.discard && (await this.hasUnmergedWork(id))) {
      return refuse('conflict', 'this worktree holds work that has not been merged; removing it would throw that work away');
    }
    await this.queued(worktree.repoRoot, async () => {
      await git.run(worktree.repoRoot, ['worktree', 'remove', '--force', worktree.path]);
      await fs.promises.rm(worktree.path, { recursive: true, force: true });
      await git.run(worktree.repoRoot, ['worktree', 'prune']);
      await git.run(worktree.repoRoot, ['branch', '-D', worktree.branch]);
    });
    await this.deps.changes.unpin(worktree.repoRoot, `worktrees/${id}`);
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
   * The user's changes to these files, each combined with the job's version of it (three ways, from
   * the commit both started at), when every one combines without overlapping. Undefined otherwise:
   * an overlap, a file that is new or gone on either side, or one that is not plain text.
   */
  private async combine(repoRoot: string, copy: string, files: string[]): Promise<Map<string, Buffer> | undefined> {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-carry-'));
    try {
      const out = new Map<string, Buffer>();
      for (const [index, file] of files.entries()) {
        const base = await this.deps.git.run(repoRoot, ['show', `HEAD:${file}`]);
        const theirs = path.join(copy, file);
        const ours = path.join(repoRoot, file);
        // (read as text: anything that is not, or does not read back exactly, is not combined)
        if (base.code !== 0 || base.stdout.includes('\0') || base.stdout.includes('\uFFFD') || !fs.existsSync(theirs) || !fs.existsSync(ours)) {
          return undefined;
        }
        const [mine, job] = [fs.readFileSync(ours), fs.readFileSync(theirs)];
        if (mine.includes(0) || job.includes(0)) {
          return undefined;
        }
        const [cur, start, other] = ['job', 'base', 'yours'].map((name) => path.join(dir, `${index}.${name}`));
        fs.writeFileSync(cur, job);
        fs.writeFileSync(start, base.stdout);
        fs.writeFileSync(other, mine);
        if ((await this.deps.git.run(dir, ['merge-file', cur, start, other])).code !== 0) {
          return undefined;
        }
        out.set(file, fs.readFileSync(cur));
      }
      return out;
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }

  /**
   * Stages the copy's work for a commit, leaving out what Relay linked into it (a `node_modules`): a
   * link is there so the job can run things, and is never part of its work. A `node_modules/` line in
   * .gitignore does not cover a link (git takes it for a file), so without this the link was committed,
   * and adding the work would have put a link to itself in place of the user's own folder. One committed
   * before is taken out again here. True when there is anything to commit.
   */
  private async stage(worktree: Worktree): Promise<boolean> {
    const { git } = this.deps;
    await git.run(worktree.path, ['add', '-A']);
    for (const inside of this.links(worktree)) {
      const committedBefore = !!(await git.run(worktree.path, ['ls-tree', 'HEAD', '--', inside])).stdout.trim();
      await git.run(worktree.path, ['rm', '-r', '-q', '--cached', '--ignore-unmatch', '--', inside]);
      if (committedBefore) {
        this.note(worktree, 'copy', 'link_left_out', `Took the link to ${inside} out of the job's work: Relay made it so the job could run, and it is not part of the work`, { ref: inside });
      }
    }
    return (await git.run(worktree.path, ['diff', '--cached', '--quiet'])).code !== 0;
  }

  /** The links Relay made in a copy (see create), where they still are. */
  private links(worktree: Worktree): string[] {
    return this.settingsOf(worktree.repoRoot)
      .link.map((shared) => relativeInside(worktree.repoRoot, shared))
      .filter((inside): inside is string => {
        try {
          const at = path.join(worktree.path, inside ?? '');
          return !!inside && fs.lstatSync(at).isSymbolicLink() && path.resolve(path.dirname(at), fs.readlinkSync(at)) === path.join(worktree.repoRoot, inside);
        } catch {
          return false;
        }
      });
  }

  /** Pops or drops one stash of Relay's, wherever it is in the list now (others may have been added on top); never another. */
  private async stashDo(repoRoot: string, action: 'pop' | 'drop', stash: string): Promise<string | null> {
    const { git } = this.deps;
    const where = async () => `stash@{${(await git.run(repoRoot, ['stash', 'list', '--format=%H'])).stdout.split('\n').map((line) => line.trim()).indexOf(stash)}}`;
    if ((await where()) === 'stash@{-1}') {
      return null;
    }
    let done = await git.run(repoRoot, ['stash', action, ...(action === 'pop' ? ['--index'] : []), await where()]);
    if (done.code !== 0 && action === 'pop') {
      // (what was staged cannot be staged again: the changes themselves are what matter)
      done = await git.run(repoRoot, ['stash', 'pop', await where()]);
    }
    return done.code === 0 ? null : gitSaid(done);
  }

  private async ignored(repoRoot: string, file: string): Promise<boolean> {
    return (await this.deps.git.run(repoRoot, ['check-ignore', '-q', '--', file])).code === 0;
  }

  /** Runs one piece of git work on a folder when everything asked of it before has finished: git's own locks never collide. */
  exclusive<T>(folder: string, work: () => Promise<T>): Promise<T> {
    return this.queued(folder, work);
  }

  private queued<T>(repoRoot: string, work: () => Promise<T>): Promise<T> {
    const next = (this.queues.get(repoRoot) ?? Promise.resolve()).then(work, work);
    this.queues.set(repoRoot, next.catch(() => undefined));
    return next;
  }

  private step(id: string, step: string): void {
    this.deps.core.transaction(() => {
      this.deps.core.run('UPDATE worktrees SET step = ? WHERE id = ?', step, id);
      this.deps.core.emit({ table: 'worktrees', op: 'update', id, runId: this.get(id)?.runId ?? undefined });
    });
  }

  private move(id: string, to: Worktree['state']): void {
    this.deps.core.move({ table: 'worktrees', id, to, map: WORKTREE_TRANSITIONS, read: (key) => this.get(key), event: (worktree) => ({ id: worktree.id, runId: worktree.runId ?? undefined }) });
  }
}

/** What git said when it refused, in a line: its first error, else its first line. */
function gitSaid(result: { stdout: string; stderr: string }): string {
  const lines = `${result.stderr}\n${result.stdout}`.split('\n').map((line) => line.trim()).filter(Boolean);
  const said = lines.find((line) => /^(error|fatal):/i.test(line)) ?? lines[0] ?? 'git gave no reason';
  return `${said.replace(/^(error|fatal):\s*/i, '').replace(/\.$/, '').slice(0, 300)}.`;
}

/** What a project's commit-msg hook says against a message, in its own words; empty when it lets it through. */
function refusedBy(hook: string, cwd: string, message: string): Promise<string> {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'relay-msg-')), 'COMMIT_EDITMSG');
  fs.writeFileSync(file, `${message.trim()}\n`);
  return new Promise((resolve) => {
    execFile(hook, [file], { cwd, timeout: 30_000 }, (error, stdout, stderr) => {
      fs.rmSync(path.dirname(file), { recursive: true, force: true });
      resolve(error ? `${stderr}\n${stdout}`.trim().slice(0, 2000) || `it stopped with ${String((error as { code?: unknown }).code ?? 'an error')}` : '');
    });
  });
}
