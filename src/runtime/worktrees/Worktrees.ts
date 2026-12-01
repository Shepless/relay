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
import type { GitJob, SliceChanges } from '../../shared/contracts/git';
import { changesBetween } from '../git/changes';
import { Consents } from '../store/Consents';
import { ok, refuse, type Outcome, type RuntimeLog, type StoreCore } from '../store/StoreCore';
import { WORKTREE_TRANSITIONS } from '../store/transitions';
import { recordsInProject, recordsRoot } from '../records';
import { fitMessage, refusedBy } from '../core/commitMessage';
import { checkDiskSpace, MIN_BUILD_FREE_BYTES } from '../core/diskGuard';
import { NO_HOOKS } from '../core/folder';
import { inside } from '../browser/agentBrowser';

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
  core: { on(repoRoot: string): boolean; mainOf(repoRoot: string): Promise<string | undefined>; recipeOf(repoRoot: string): { link: string[]; copy: string[] } | undefined; prepare(repoRoot: string, copy: string, checkoutMs?: number): Promise<{ missing: string } | undefined>; /** The project's spare copy, when one is ready, becomes the copy at `target` on `branch` (see `NewCore.takeSpare`). */ takeSpare?(repoRoot: string, target: string, branch: string, start: string): Promise<boolean> } | undefined;

  /** Messages already reworded for a project's rule, so the same one is not asked for twice. */
  private readonly reworded = new Map<string, string>();
  /** The commit SHA `sync(..., { keep: true })` merged into each worktree, so `settled()` checks that commit rather than a moving live HEAD. */
  private readonly syncHeads = new Map<string, string>();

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
      // Refused as Relay wrote it: first the same words as a Conventional Commit, shaped to what the rule said (the
      // one rule for Relay's messages, `fitMessage`). No agent is needed for a rule that only wants `type(scope): subject`
      // (tiktok's refused "Merge your project's latest (c61623a) into slice/06-…", and the slice failed on it)
      if (round === 0 && tried === message) {
        const fitted = await fitMessage(this.deps.git, top, { type: 'chore', title: message }).catch(() => undefined);
        if (fitted && !fitted.refused && fitted.message !== message && !(await refusedBy(hook, top, fitted.message))) {
          this.reworded.set(key, fitted.message);
          this.deps.log.info('commit.reworded', { rounds: 0, how: 'conventional' });
          return ok(fitted.message);
        }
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
  /**
   * `.relay/` has one live copy: the project's own folder (its main checkout). Relay is its only writer, and keeps
   * it committed here, by itself, a moment after it changes: only `.relay/`, on the branch that is checked out,
   * with a message the project's own rule lets through (`messageFor`). Made with git's plumbing and an index of its
   * own, so what the owner has staged is left as it is and the project's other hooks (for code) are not run. Not
   * during a merge, rebase or cherry-pick of theirs, and not with no branch checked out. A fresh clone carries it.
   * True when a commit was made.
   */
  async keepRelay(repoRoot: string): Promise<boolean> {
    return this.queued(repoRoot, () => this.keepRelayNow(repoRoot));
  }

  private async keepRelayNow(repoRoot: string): Promise<boolean> {
    const { git, log } = this.deps;
    // (in the app the records are kept outside the project, and nothing of Relay's is ever committed to it)
    if (!recordsInProject(repoRoot) || !fs.existsSync(path.join(repoRoot, '.relay'))) {
      return false;
    }
    const changed = await git.run(repoRoot, ['status', '--porcelain', '--untracked-files=all', '--', '.relay']);
    if (changed.code !== 0 || !changed.stdout.trim()) {
      return false;
    }
    // (the owner's own git work under way, or no branch: it waits)
    for (const marker of ['MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'rebase-merge', 'rebase-apply']) {
      const at = (await git.run(repoRoot, ['rev-parse', '--git-path', marker])).stdout.trim();
      if (at && fs.existsSync(path.resolve(repoRoot, at))) {
        return false;
      }
    }
    const branch = (await git.run(repoRoot, ['symbolic-ref', '-q', 'HEAD'])).stdout.trim();
    const head = (await git.run(repoRoot, ['rev-parse', '-q', '--verify', 'HEAD'])).stdout.trim();
    if (!branch || !head) {
      return false;
    }
    const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-index-'));
    try {
      const env: Record<string, string> = { GIT_INDEX_FILE: path.join(scratch, 'index') };
      if ((await git.run(repoRoot, ['read-tree', head], { env })).code !== 0 || (await git.run(repoRoot, ['add', '-A', '--', '.relay'], { env })).code !== 0) {
        return false;
      }
      const tree = (await git.run(repoRoot, ['write-tree'], { env })).stdout.trim();
      if (!tree || tree === (await git.run(repoRoot, ['rev-parse', `${head}^{tree}`])).stdout.trim()) {
        return false;
      }
      const said = await this.messageFor(repoRoot, "Relay: keep the project's plans and knowledge");
      if (!said.ok) {
        log.warn('relay_folder.not_kept', { why: 'message' });
        return false;
      }
      const named = (await git.run(repoRoot, ['config', 'user.email'])).stdout.trim();
      const identity: Record<string, string> = named ? {} : { GIT_AUTHOR_NAME: 'Relay', GIT_AUTHOR_EMAIL: 'relay@localhost', GIT_COMMITTER_NAME: 'Relay', GIT_COMMITTER_EMAIL: 'relay@localhost' };
      const commit = (await git.run(repoRoot, ['commit-tree', tree, '-p', head, '-m', said.value], { env: identity })).stdout.trim();
      // (only onto the commit it was made from: had the branch moved meanwhile, it is made again next time)
      if (!commit || (await git.run(repoRoot, ['update-ref', '-m', 'Relay: its own folder', branch, commit, head])).code !== 0) {
        return false;
      }
      // The owner's own index catches up for these paths only: what they have staged elsewhere stays staged
      await git.run(repoRoot, ['reset', '-q', '--', '.relay']);
      const files = changed.stdout.split('\n').filter((line) => line.trim()).length;
      this.activity?.record({ repoRoot, place: 'checkout', kind: 'own_files', text: `Kept Relay's folder committed (${files} file${files === 1 ? '' : 's'})`, detail: null, ref: commit.slice(0, 7) });
      log.info('relay_folder.kept', { files });
      return true;
    } finally {
      fs.rmSync(scratch, { recursive: true, force: true });
    }
  }

  /** What was changed in Relay's folder in a copy whose job is at rest, moved to the project's own now (see relayOut). */
  async relayFrom(id: string): Promise<{ carried: string[]; left: string[] }> {
    const worktree = this.get(id);
    if (!worktree || worktree.state !== 'ready' || !fs.existsSync(worktree.path) || !recordsInProject(worktree.repoRoot)) {
      return { carried: [], left: [] };
    }
    // (asked often, of every copy: only one with changes there is looked at more closely)
    const changed = await this.deps.git.run(worktree.path, ['status', '--porcelain', '--untracked-files=all', '--', '.relay']);
    if (changed.code !== 0 || !changed.stdout.trim()) {
      return { carried: [], left: [] };
    }
    return this.relayOut(worktree);
  }

  /**
   * What was changed under `.relay/` in a copy (by hand, by an agent, committed or not) goes to the project's own
   * folder, the one live copy, and out of the job: a job's work never holds `.relay/`. A file goes over when the
   * project's own is still as it was where the copy began (nothing to lose); one changed there since is left as
   * it is there, and named. The copy's `.relay/` is then as the checkout it is merged into has it, so merging it
   * changes nothing there. Returns the files that went over and those left out.
   */
  private async relayOut(worktree: Worktree): Promise<{ carried: string[]; left: string[] }> {
    const { git } = this.deps;
    const into = this.into(worktree);
    const target = (await git.run(into, ['rev-parse', '-q', '--verify', 'HEAD'])).stdout.trim();
    const base = target ? (await git.run(worktree.path, ['merge-base', target, 'HEAD'])).stdout.trim() : '';
    if (!base) {
      return { carried: [], left: [] };
    }
    await git.run(worktree.path, ['add', '-A', '--', '.relay']);
    const touched = (await git.run(worktree.path, ['diff', '--cached', '--name-only', '--no-renames', base, '--', '.relay'])).stdout.split('\n').filter(Boolean);
    const carried: string[] = [];
    const left: string[] = [];
    for (const file of touched) {
      const was = (await git.run(worktree.path, ['rev-parse', '-q', '--verify', `${base}:${file}`])).stdout.trim();
      const mine = path.join(worktree.repoRoot, file);
      const now = fs.existsSync(mine) ? (await git.run(worktree.repoRoot, ['hash-object', '--', file])).stdout.trim() : '';
      if (now !== was) {
        left.push(file);
        continue;
      }
      const theirs = path.join(worktree.path, file);
      if (fs.existsSync(theirs)) {
        fs.mkdirSync(path.dirname(mine), { recursive: true });
        fs.copyFileSync(theirs, mine);
      } else {
        fs.rmSync(mine, { force: true });
      }
      carried.push(file);
    }
    // (each file it touched as the checkout it goes into has it: then merging the job changes nothing in Relay's folder)
    if (touched.length) {
      const there = new Set((await git.run(worktree.path, ['ls-tree', '-r', '--name-only', target, '--', ...touched])).stdout.split('\n').filter(Boolean));
      const back = touched.filter((file) => there.has(file));
      const gone = touched.filter((file) => !there.has(file));
      if (back.length) {
        await git.run(worktree.path, ['restore', `--source=${target}`, '--staged', '--worktree', '--', ...back]);
      }
      if (gone.length) {
        await git.run(worktree.path, ['rm', '-q', '-f', '--ignore-unmatch', '--', ...gone]);
      }
    }
    if (carried.length || left.length) {
      this.note(worktree, 'copy', 'relay_folder', carried.length ? `Moved ${carried.length} change${carried.length === 1 ? '' : 's'} to Relay's folder in the project, where it is kept` : "Left out changes to Relay's folder that the project's own had moved on from", { detail: [...carried, ...left.map((file) => `${file} (left out: changed in the project since)`)].join(', ') });
      this.deps.log.info('relay_folder.carried', { worktreeId: worktree.id, carried: carried.length, left: left.length });
    }
    return { carried, left };
  }


  /** What every git command of Relay's that could run a hook starts with, in a project on the new core: none of its hooks run. */
  private hookless(repoRoot: string): string[] {
    return this.core?.on(repoRoot) ? NO_HOOKS : [];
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

  /** Links what the project's settings name (git-ignored folders and files of the main folder) into a copy, where it is not there yet. */
  private async linkShared(repoRoot: string, target: string, link: string[]): Promise<void> {
    for (const shared of link) {
      const inside = relativeInside(repoRoot, shared);
      const source = inside && path.join(repoRoot, inside);
      // Only something git ignores is linked: a tracked folder is already in the worktree
      if (inside && source && fs.existsSync(source) && !fs.existsSync(path.join(target, inside)) && (await this.ignored(repoRoot, inside))) {
        await fs.promises.mkdir(path.dirname(path.join(target, inside)), { recursive: true });
        await fs.promises.symlink(source, path.join(target, inside), fs.statSync(source).isDirectory() ? 'dir' : 'file').catch(() => undefined);
      }
    }
  }

  /**
   * Adds folders to what the project's copies have linked from its main folder (its `.relay/worktrees.json`),
   * and links them into the copies of it that exist already. Only something git ignores is ever linked.
   */
  async addLinks(repoRoot: string, add: string[]): Promise<string[]> {
    const file = path.join(recordsRoot(repoRoot), 'worktrees.json');
    let raw: Record<string, unknown> = {};
    try {
      const parsed = JSON.parse(fs.readFileSync(file, 'utf8')) as unknown;
      raw = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {};
    } catch {
      // no file yet
    }
    const had = Array.isArray(raw.link) ? raw.link.filter((entry): entry is string => typeof entry === 'string') : [];
    const wanted: string[] = [];
    for (const entry of add) {
      const inside = relativeInside(repoRoot, entry);
      if (inside && !had.includes(inside) && !wanted.includes(inside) && fs.existsSync(path.join(repoRoot, inside)) && (await this.ignored(repoRoot, inside))) {
        wanted.push(inside);
      }
    }
    if (wanted.length) {
      await fs.promises.mkdir(path.dirname(file), { recursive: true });
      await fs.promises.writeFile(file, `${JSON.stringify({ ...raw, link: [...had, ...wanted] }, null, 2)}\n`);
    }
    for (const worktree of this.list()) {
      if (worktree.repoRoot === repoRoot && worktree.state === 'ready') {
        await this.linkShared(repoRoot, worktree.path, [...had, ...wanted]);
      }
    }
    return wanted;
  }

  /** The project's `.relay/worktrees.json`, or the defaults (nothing linked, copied or run) when there is none or it is not valid. */
  settingsOf(repoRoot: string): WorktreeSettings {
    // (on the new core a copy is made from the project's recipe, which has brought this file in: nothing is run from here)
    const recipe = this.core?.on(repoRoot) ? this.core.recipeOf(repoRoot) : undefined;
    if (recipe) {
      return { link: recipe.link, copy: recipe.copy };
    }
    try {
      const parsed = validate(worktreeSettingsSchema, JSON.parse(fs.readFileSync(path.join(recordsRoot(repoRoot), 'worktrees.json'), 'utf8')));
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
    // (Relay's folder committed first, so the copy starts with the project's plans and knowledge as they are now)
    if (repoRoot && !into) {
      await this.keepRelay(repoRoot).catch(() => false);
    }
    // (on the new core a copy is cut from the project's main branch, whatever the folder has checked out this minute)
    const hookless = !!repoRoot && !!this.core?.on(repoRoot);
    const main = hookless && repoRoot && !into ? await this.core?.mainOf(repoRoot) : undefined;
    const head = repoRoot ? await git.run(into?.path ?? repoRoot, ['rev-parse', main ? `refs/heads/${main}` : 'HEAD']) : undefined;
    if (!repoRoot || !head || head.code !== 0) {
      return refuse('conflict', `${input.folder} is not a git repository with a commit; a worktree needs one`);
    }
    const disk = checkDiskSpace(this.deps.home || repoRoot, MIN_BUILD_FREE_BYTES, 'build');
    if (!disk.ok) {
      log.warn('worktree.low_disk', { freeBytes: disk.freeBytes, minBytes: disk.minBytes });
      return refuse('conflict', disk.message);
    }
    const id = core.ids.next();
    const kind = input.kind ?? 'job';
    const taken = async (name: string) => (await git.run(repoRoot, ['rev-parse', '-q', '--verify', `refs/heads/${name}`])).code === 0;
    const named = input.branch?.replace(/[^A-Za-z0-9._/-]+/g, '-').replace(/\/{2,}/g, '/').replace(/^[-/.]+|[-/.]+$/g, '');
    const slug = named ? named.replace(/\//g, '-') : `${input.label.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 24) || 'run'}-${createHash('sha256').update(id).digest('hex').slice(0, 6)}`;
    const project = `${path.basename(repoRoot).replace(/[^A-Za-z0-9._-]/g, '-')}-${createHash('sha256').update(repoRoot).digest('hex').slice(0, 8)}`;
    const facts = { worktreeId: id, runId: input.runId ?? null };
    let branch = named || `relay/${slug}`;
    let existing = false;
    let start = head.stdout.trim();
    let target = '';
    let spare = false;
    const adding = Date.now();
    const fail = (step: string): Outcome<Worktree> => {
      this.step(id, step);
      this.move(id, 'failed');
      log.warn('worktree.failed', { ...facts, step });
      return refuse('conflict', `the worktree could not be made (${step})`);
    };
    // Its branch is named and made in one go, in the line of git work on this project: two copies started at once
    // (two slices with the same file name) never both find a name free and then clash making it
    const added = await this.queued(repoRoot, async () => {
      // (a milestone's own branch is carried on with; a slice built again while an earlier build's branch is kept gets a number)
      existing = await taken(branch);
      if (existing && kind !== 'milestone') {
        let n = 2;
        while (await taken(`${branch}-${n}`)) {
          n++;
        }
        branch = `${branch}-${n}`;
      }
      // Where it starts: the commit it was cut from, or a milestone's existing branch as it stands
      start = existing && kind === 'milestone' ? (await git.run(repoRoot, ['rev-parse', branch])).stdout.trim() : head.stdout.trim();
      target = path.join(this.deps.home, project, named ? `${branch.replace(/\//g, '-')}-${createHash('sha256').update(id).digest('hex').slice(0, 6)}` : slug);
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
      log.info('worktree.creating', facts);
      await fs.promises.mkdir(path.dirname(target), { recursive: true });
      // (the new core keeps one spare copy ready, at main with its packages: a job's copy takes it, and is there at once)
      if (hookless && kind === 'job' && !into && (await this.core?.takeSpare?.(repoRoot, target, branch, start).catch(() => false))) {
        spare = true;
        return { code: 0, stdout: '', stderr: '' };
      }
      return git.run(repoRoot, [...(hookless ? NO_HOOKS : []), ...(existing && kind === 'milestone' ? ['worktree', 'add', target, branch] : ['worktree', 'add', '-b', branch, target, start])]);
    });
    if (added.code !== 0) {
      return fail('add_failed');
    }
    if (hookless && this.core?.recipeOf(repoRoot)) {
      // The new core: the copy is made self-contained from the project's recipe, and nobody is asked. An install
      // that fails here is the recipe's fault, not the slice's: the copy is not left behind
      this.step(id, 'setup');
      const unready = await this.core.prepare(repoRoot, target, Date.now() - adding);
      if (unready) {
        await this.queued(repoRoot, async () => {
          await git.run(repoRoot, ['worktree', 'remove', '--force', target]);
          if (!existing) {
            await git.run(repoRoot, ['branch', '-D', branch]);
          }
        });
        log.warn('worktree.not_prepared', { ...facts });
        return fail('setup_failed');
      }
      const baseTree = await this.deps.changes.snapshot(target, facts);
      if (baseTree) {
        core.run('UPDATE worktrees SET base_tree = ? WHERE id = ?', baseTree, id);
        await this.deps.changes.pin(repoRoot, `worktrees/${id}`, baseTree);
      }
      this.step(id, 'done');
      this.move(id, 'ready');
      log.info('worktree.ready', { ...facts, step: 'done' });
      this.note(this.get(id) as Worktree, 'copy', 'copy_made', `${spare ? 'Took the spare copy of the project' : 'Made a copy of the project'} for a job, on its own branch, from ${start.slice(0, 7)}`, { ref: branch });
      return ok(this.get(id) as Worktree);
    }

    const settings = this.settingsOf(repoRoot);
    this.step(id, 'linking');
    await this.linkShared(repoRoot, target, settings.link);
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
          // (not left behind: its folder goes, and its branch when it was made for it. Nothing is in it yet)
          await this.queued(repoRoot, async () => {
            await git.run(repoRoot, ['worktree', 'remove', '--force', target]);
            if (!existing) {
              await git.run(repoRoot, ['branch', '-D', branch]);
            }
          });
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
    if (!(await this.stage(worktree))) {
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
    return { from: 'copy', base: base.slice(0, 7), tip: null, files: await changesBetween(this.deps.git, worktree.path, base, null, this.links(worktree)) };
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
    if (!this.ours(worktree)) {
      this.deps.log.warn('worktree.not_this_home', { worktreeId: id });
      return refuse('conflict', `this copy was made by another Relay (${worktree.path}): it is that Relay's to remove`);
    }
    if (!options.discard && (await this.hasUnmergedWork(id))) {
      return refuse('conflict', 'this worktree holds work that has not been merged; removing it would throw that work away');
    }
    // (whatever happens to the job's work, what was changed in Relay's folder here is kept, in the project's own)
    if (worktree.state === 'ready' && fs.existsSync(worktree.path)) {
      await this.relayOut(worktree).catch(() => undefined);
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
    // (Relay's folder is never part of a job's work: what was changed in it here goes to the project's own)
    if ((await git.run(worktree.path, ['rev-parse', '-q', '--verify', 'MERGE_HEAD'])).code !== 0) {
      await this.relayOut(worktree);
    }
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
