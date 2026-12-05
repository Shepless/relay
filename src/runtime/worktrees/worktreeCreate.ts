import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { relativeInside } from '../../shared/contracts/changes';
import { worktreeSettingsSchema, type Worktree, type WorktreeSettings } from '../../shared/contracts/worktrees';
import { validate } from '../../shared/validate';
import { Consents } from '../store/Consents';
import { ok, refuse, type Outcome } from '../store/StoreCore';
import { recordsRoot } from '../records';
import { checkDiskSpace, MIN_BUILD_FREE_BYTES } from '../core/diskGuard';
import { NO_HOOKS } from '../core/folder';
import type { WorktreesHost } from './worktreesTypes';

// Making a build copy: its branch and folder, what is linked and copied into it, and its setup (moved from Worktrees.ts).

/** Links what the project's settings name (git-ignored folders and files of the main folder) into a copy, where it is not there yet. */
export async function linkShared(host: WorktreesHost, repoRoot: string, target: string, link: string[]): Promise<void> {
  for (const shared of link) {
    const inside = relativeInside(repoRoot, shared);
    const source = inside && path.join(repoRoot, inside);
    // Only something git ignores is linked: a tracked folder is already in the worktree
    if (inside && source && fs.existsSync(source) && !fs.existsSync(path.join(target, inside)) && (await host.ignored(repoRoot, inside))) {
      await fs.promises.mkdir(path.dirname(path.join(target, inside)), { recursive: true });
      await fs.promises.symlink(source, path.join(target, inside), fs.statSync(source).isDirectory() ? 'dir' : 'file').catch(() => undefined);
    }
  }
}

/**
 * Adds folders to what the project's copies have linked from its main folder (its `.relay/worktrees.json`),
 * and links them into the copies of it that exist already. Only something git ignores is ever linked.
 */
export async function addLinks(host: WorktreesHost, repoRoot: string, add: string[]): Promise<string[]> {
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
    if (inside && !had.includes(inside) && !wanted.includes(inside) && fs.existsSync(path.join(repoRoot, inside)) && (await host.ignored(repoRoot, inside))) {
      wanted.push(inside);
    }
  }
  if (wanted.length) {
    await fs.promises.mkdir(path.dirname(file), { recursive: true });
    await fs.promises.writeFile(file, `${JSON.stringify({ ...raw, link: [...had, ...wanted] }, null, 2)}\n`);
  }
  for (const worktree of host.list()) {
    if (worktree.repoRoot === repoRoot && worktree.state === 'ready') {
      await linkShared(host, repoRoot, worktree.path, [...had, ...wanted]);
    }
  }
  return wanted;
}

/** The project's `.relay/worktrees.json`, or the defaults (nothing linked, copied or run) when there is none or it is not valid. */
export function settingsOf(host: WorktreesHost, repoRoot: string): WorktreeSettings {
  // (on the new core a copy is made from the project's recipe, which has brought this file in: nothing is run from here)
  const recipe = host.core?.on(repoRoot) ? host.core.recipeOf(repoRoot) : undefined;
  if (recipe) {
    return { link: recipe.link, copy: recipe.copy };
  }
  try {
    const parsed = validate(worktreeSettingsSchema, JSON.parse(fs.readFileSync(path.join(recordsRoot(repoRoot), 'worktrees.json'), 'utf8')));
    if (parsed.ok) {
      return parsed.value;
    }
    host.deps.log.warn('worktree.settings_invalid', { repoRoot, issues: parsed.issues.length });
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
export async function create(host: WorktreesHost, input: { folder: string; label: string; runId?: string | null; kind?: 'job' | 'milestone'; branch?: string; targetId?: string }): Promise<Outcome<Worktree>> {
  const { core, git, log } = host.deps;
  const repoRoot = await host.repoRootOf(input.folder);
  const into = input.targetId ? host.get(input.targetId) : undefined;
  if (input.targetId && into?.state !== 'ready') {
    return refuse('conflict', 'the worktree this one is to be merged into is not ready');
  }
  // (Relay's folder committed first, so the copy starts with the project's plans and knowledge as they are now)
  if (repoRoot && !into) {
    await host.keepRelay(repoRoot).catch(() => false);
  }
  // (on the new core a copy is cut from the project's main branch, whatever the folder has checked out this minute)
  const hookless = !!repoRoot && !!host.core?.on(repoRoot);
  const main = hookless && repoRoot && !into ? await host.core?.mainOf(repoRoot) : undefined;
  const head = repoRoot ? await git.run(into?.path ?? repoRoot, ['rev-parse', main ? `refs/heads/${main}` : 'HEAD']) : undefined;
  if (!repoRoot || !head || head.code !== 0) {
    return refuse('conflict', `${input.folder} is not a git repository with a commit; a worktree needs one`);
  }
  const disk = checkDiskSpace(host.deps.home || repoRoot, MIN_BUILD_FREE_BYTES, 'build');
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
    host.step(id, step);
    host.move(id, 'failed');
    log.warn('worktree.failed', { ...facts, step });
    return refuse('conflict', `the worktree could not be made (${step})`);
  };
  // Its branch is named and made in one go, in the line of git work on this project: two copies started at once
  // (two slices with the same file name) never both find a name free and then clash making it
  const added = await host.queued(repoRoot, async () => {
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
    target = path.join(host.deps.home, project, named ? `${branch.replace(/\//g, '-')}-${createHash('sha256').update(id).digest('hex').slice(0, 6)}` : slug);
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
    if (hookless && kind === 'job' && !into && (await host.core?.takeSpare?.(repoRoot, target, branch, start).catch(() => false))) {
      spare = true;
      return { code: 0, stdout: '', stderr: '' };
    }
    return git.run(repoRoot, [...(hookless ? NO_HOOKS : []), ...(existing && kind === 'milestone' ? ['worktree', 'add', target, branch] : ['worktree', 'add', '-b', branch, target, start])]);
  });
  if (added.code !== 0) {
    return fail('add_failed');
  }
  if (hookless && host.core?.recipeOf(repoRoot)) {
    // The new core: the copy is made self-contained from the project's recipe, and nobody is asked. An install
    // that fails here is the recipe's fault, not the slice's: the copy is not left behind
    host.step(id, 'setup');
    const unready = await host.core.prepare(repoRoot, target, Date.now() - adding);
    if (unready) {
      await host.queued(repoRoot, async () => {
        await git.run(repoRoot, ['worktree', 'remove', '--force', target]);
        if (!existing) {
          await git.run(repoRoot, ['branch', '-D', branch]);
        }
      });
      log.warn('worktree.not_prepared', { ...facts });
      return fail('setup_failed');
    }
    const baseTree = await host.deps.changes.snapshot(target, facts);
    if (baseTree) {
      core.run('UPDATE worktrees SET base_tree = ? WHERE id = ?', baseTree, id);
      await host.deps.changes.pin(repoRoot, `worktrees/${id}`, baseTree);
    }
    host.step(id, 'done');
    host.move(id, 'ready');
    log.info('worktree.ready', { ...facts, step: 'done' });
    host.note(host.get(id) as Worktree, 'copy', 'copy_made', `${spare ? 'Took the spare copy of the project' : 'Made a copy of the project'} for a job, on its own branch, from ${start.slice(0, 7)}`, { ref: branch });
    return ok(host.get(id) as Worktree);
  }

  const settings = settingsOf(host, repoRoot);
  host.step(id, 'linking');
  await linkShared(host, repoRoot, target, settings.link);
  host.step(id, 'copying');
  for (const file of settings.copy) {
    const inside = relativeInside(repoRoot, file);
    const source = inside && path.join(repoRoot, inside);
    if (inside && source && fs.existsSync(source) && fs.statSync(source).isFile() && (await host.ignored(repoRoot, inside))) {
      await fs.promises.mkdir(path.dirname(path.join(target, inside)), { recursive: true });
      await fs.promises.copyFile(source, path.join(target, inside)).catch(() => undefined);
    }
  }
  let step = 'done';
  if (settings.setup) {
    if (host.deps.consents.allowed(Consents.commandKey('setup', repoRoot, settings.setup))) {
      const ran = await runSetup(host, id);
      if (!ran.ok) {
        // (not left behind: its folder goes, and its branch when it was made for it. Nothing is in it yet)
        await host.queued(repoRoot, async () => {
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
  const baseTree = await host.deps.changes.snapshot(target, facts);
  if (baseTree) {
    core.run('UPDATE worktrees SET base_tree = ? WHERE id = ?', baseTree, id);
    await host.deps.changes.pin(repoRoot, `worktrees/${id}`, baseTree);
  }
  host.step(id, step);
  host.move(id, 'ready');
  log.info('worktree.ready', { ...facts, step: host.get(id)?.step ?? '' });
  host.note(host.get(id) as Worktree, 'copy', 'copy_made', kind === 'milestone' ? `Made the milestone's own worktree and branch, from ${start.slice(0, 7)}: its slices are merged there` : `Made a worktree for a job, on its own branch, from ${start.slice(0, 7)}`, { ref: branch });
  return ok(host.get(id) as Worktree);
}

/** Runs the project's setup command in a worktree. The caller has the user's consent. */
export async function runSetup(host: WorktreesHost, id: string): Promise<Outcome<Worktree>> {
  const worktree = host.get(id);
  const setup = worktree && settingsOf(host, worktree.repoRoot).setup;
  if (!worktree || !setup) {
    return refuse('not_found', `worktree ${id} has no setup command`);
  }
  host.step(id, 'setup');
  const result = await host.deps.commands.run({ cwd: worktree.path, command: setup });
  host.deps.log.info('worktree.setup', { worktreeId: id, code: result.code, timedOut: result.timedOut });
  if (result.code !== 0) {
    host.step(id, 'setup_failed');
    return refuse('conflict', `the setup command ended with ${result.timedOut ? 'a timeout' : `exit code ${result.code}`}`);
  }
  host.step(id, 'done');
  return ok(host.get(id) as Worktree);
}

/** The links Relay made in a copy (see create), where they still are. */
export function links(host: WorktreesHost, worktree: Worktree): string[] {
  return settingsOf(host, worktree.repoRoot)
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
