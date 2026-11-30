import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { Plan } from '../../shared/contracts/plan';
import type { Worktree } from '../../shared/contracts/worktrees';
import { slicePhase } from '../../shared/needs';
import { removedSaid, type RemoveData, type RemovalView, type RemoveWork, type Unfinished } from '../../shared/removal';
import { whereOf } from '../../shared/sliceTag';
import type { GitRunner } from '../../runtime/git/Git';
import type { Runtime } from '../../runtime/Runtime';

/**
 * Removing a project from Relay (the owner, 2026-11-30, docs/design/mockups/question-cards.html, B), the engine's
 * side. What the drawer says before is read here (`removalOf`); what it promises is done here (`takeOut`): what is
 * building stops; unfinished work is kept for later in Relay's own data, merged first, or sent back to Planned; the
 * build copies, their containers, git's record of them and Relay's own branches and refs go from the project's git;
 * and nothing in the project's folder changes. Deleting Relay's data is the main process's, once this engine is gone
 * (`forgetProjectData` in src/app/projectList.ts). Adding the folder again brings back what was kept (`restoreKept`).
 */
export interface RemovalDeps {
  runtime: Runtime;
  plan(): Plan | undefined;
  /** The project's folder. */
  root: string;
  /** Relay's data for it: `<home>/projects/<id>`. */
  home: string;
  /** Where its build copies are made: `<home>/worktrees`. */
  copiesHome: string | undefined;
  git: GitRunner;
}

/** The folder Relay's saved work is kept in, beside the project's store. */
export const keptDir = (home: string): string => path.join(home, 'kept');

const real = (folder: string): string => {
  try {
    return fs.realpathSync(folder);
  } catch {
    return path.resolve(folder);
  }
};
/** A folder of copies as Relay names it for a project (`Worktrees.create`, `mergeCopyPath`, `InstallCache`). */
const slugOf = (project: string) => `${path.basename(project).replace(/[^A-Za-z0-9._-]/g, '-')}-${createHash('sha256').update(project).digest('hex').slice(0, 8)}`;
/** The project's build copies, and its kept packages. */
export const copiesOf = (copiesHome: string, project: string): string[] => [path.join(copiesHome, slugOf(real(project))), path.join(copiesHome, '.install-cache', slugOf(real(project)))];

/** How many bytes a folder or file holds, as the disk counts them; 0 when it is not there. */
function sizeOf(target: string): Promise<number> {
  if (!fs.existsSync(target)) {
    return Promise.resolve(0);
  }
  return new Promise((resolve) => execFile('du', ['-sk', target], { maxBuffer: 1024 * 1024 }, (error, out) => resolve(error ? 0 : (Number(out.split(/\s/)[0]) || 0) * 1024)));
}
const countFiles = (dir: string, match: (name: string) => boolean): number => {
  let n = 0;
  const walk = (at: string) => {
    for (const entry of fs.existsSync(at) ? fs.readdirSync(at, { withFileTypes: true }) : []) {
      if (entry.isDirectory()) {
        walk(path.join(at, entry.name));
      } else if (match(entry.name)) {
        n += 1;
      }
    }
  };
  walk(dir);
  return n;
};
const tilde = (folder: string) => (folder.startsWith(`${os.homedir()}${path.sep}`) ? `~${folder.slice(os.homedir().length)}` : folder);

/**
 * The slices whose work is not in the project yet, from the one reading of where a slice is (`slicePhase`): being
 * built, tested or checked; passed its check and not merged yet ("built"); or stopped or failed with its work kept.
 */
export function unfinishedOf(plan: Plan | undefined): Unfinished[] {
  const out: Unfinished[] = [];
  for (const milestone of plan?.milestones ?? []) {
    milestone.slices.forEach((slice, index) => {
      const phase = slicePhase(slice);
      if (phase === 'plan' || phase === 'done' || !slice.record) {
        return;
      }
      out.push({ specPath: slice.specPath, where: whereOf(milestone, slice, index), title: slice.title, kind: phase === 'merging' ? 'built' : phase === 'failed' || phase === 'stopped' ? 'stopped' : 'building' });
    });
  }
  return out;
}

/** What the drawer shows: the folder, what is merged, what is unfinished, what Relay keeps for the project and how big it is. */
export async function removalOf(deps: Omit<RemovalDeps, 'git'>): Promise<RemovalView> {
  const plan = deps.plan();
  const slices = (plan?.milestones ?? []).flatMap((milestone) => milestone.slices);
  const [store, records, backups, logs, ...copies] = await Promise.all([
    // (the store, with the pictures and long outputs its rows keep as files beside it)
    Promise.all(['relay.db', 'relay.db-wal', 'relay.db-shm', 'blobs'].map((name) => sizeOf(path.join(deps.home, name)))).then((sizes) => sizes.reduce((a, b) => a + b, 0)),
    sizeOf(path.join(deps.home, 'records')),
    sizeOf(path.join(deps.home, 'backups')),
    Promise.all(['relay.log', 'relay.log.1'].map((name) => sizeOf(path.join(deps.home, name)))).then((sizes) => sizes.reduce((a, b) => a + b, 0)),
    ...(deps.copiesHome ? copiesOf(deps.copiesHome, deps.root).map(sizeOf) : []),
  ]);
  const data = await sizeOf(deps.home);
  const branch = await new Promise<string>((resolve) => execFile('git', ['symbolic-ref', '-q', '--short', 'HEAD'], { cwd: deps.root }, (error, out) => resolve(error ? '' : out.trim())));
  const copied = copies.reduce((a, b) => a + b, 0);
  return {
    name: path.basename(deps.root),
    folder: deps.root,
    branch: branch || 'main',
    kept: tilde(deps.home),
    milestones: plan?.milestones.length ?? 0,
    slices: slices.length,
    merged: slices.filter((slice) => slicePhase(slice) === 'done').length,
    chats: deps.runtime.journal.listSessions().filter((session) => !session.parentSessionId).length,
    knowledge: countFiles(path.join(deps.home, 'records', 'knowledge'), (name) => name.endsWith('.md')),
    backups: fs.existsSync(path.join(deps.home, 'backups')) ? fs.readdirSync(path.join(deps.home, 'backups')).filter((name) => !name.startsWith('.')).length : 0,
    unfinished: unfinishedOf(plan),
    sizes: { store, records, backups, logs, copies: copied, data, total: data + copied },
  };
}

/** One copy whose work was kept: where it was, its branch, and what its bundle holds. */
export interface KeptCopy {
  worktreeId: string;
  repoRoot: string;
  path: string;
  branch: string;
  /** The commit its branch was at. */
  head: string;
  /** A commit of everything in its folder that was not committed (tracked and new files; never what git ignores). */
  wip: string;
  /** Relay's pin of where it began (`refs/relay/worktrees/<id>`), when there was one. */
  pinned: boolean;
  bundle: string;
}

const KEPT_REF = (id: string) => `refs/relay-kept/${id}`;

/**
 * Saves a copy's work into Relay's own data, exactly: its branch as it stands and a commit of what was in its folder
 * and not committed, in one git bundle (with only what its project does not have already), so it can be put back as
 * it was (`restoreKept`). Nothing in the project's folder changes: the commit is made with an index of its own.
 */
export async function keepCopy(git: GitRunner, worktree: Worktree, dir: string): Promise<KeptCopy | string> {
  fs.mkdirSync(dir, { recursive: true });
  const index = path.join(dir, `${worktree.id}.index`);
  const env = { GIT_INDEX_FILE: index, GIT_AUTHOR_NAME: 'Relay', GIT_AUTHOR_EMAIL: 'relay@localhost', GIT_COMMITTER_NAME: 'Relay', GIT_COMMITTER_EMAIL: 'relay@localhost' };
  try {
    const head = (await git.run(worktree.path, ['rev-parse', 'HEAD'])).stdout.trim();
    if (!head) {
      return 'its copy has no commit';
    }
    await git.run(worktree.path, ['read-tree', 'HEAD'], { env });
    await git.run(worktree.path, ['add', '-A'], { env });
    const tree = (await git.run(worktree.path, ['write-tree'], { env })).stdout.trim();
    const wip = (await git.run(worktree.path, ['commit-tree', tree, '-p', head, '-m', 'Relay: work kept when the project was removed'], { env })).stdout.trim();
    if (!tree || !wip) {
      return 'its work could not be read';
    }
    await git.run(worktree.repoRoot, ['update-ref', `${KEPT_REF(worktree.id)}/wip`, wip]);
    const pinned = (await git.run(worktree.repoRoot, ['rev-parse', '-q', '--verify', `refs/relay/worktrees/${worktree.id}`])).code === 0;
    const bundle = path.join(dir, `${worktree.id}.bundle`);
    const base = worktree.baseCommit && (await git.run(worktree.repoRoot, ['merge-base', '--is-ancestor', worktree.baseCommit, head])).code === 0 ? ['--not', worktree.baseCommit] : [];
    const made = await git.run(worktree.repoRoot, ['bundle', 'create', bundle, `refs/heads/${worktree.branch}`, `${KEPT_REF(worktree.id)}/wip`, ...(pinned ? [`refs/relay/worktrees/${worktree.id}`] : []), ...base]);
    await git.run(worktree.repoRoot, ['update-ref', '-d', `${KEPT_REF(worktree.id)}/wip`]);
    if (made.code !== 0) {
      return `git could not save it (${made.stderr.trim().split('\n')[0]})`;
    }
    return { worktreeId: worktree.id, repoRoot: worktree.repoRoot, path: worktree.path, branch: worktree.branch, head, wip, pinned, bundle };
  } finally {
    fs.rmSync(index, { force: true });
  }
}

/**
 * Puts kept work back, when the folder is added again: each copy at the same place on the same branch, its work in
 * its folder as it was (committed and not), so its slice carries on from where it stood. What could not be put
 * back is kept and said; the rest is taken out of the kept folder.
 */
export async function restoreKept(git: GitRunner, home: string, prepare?: (repoRoot: string, copy: string) => Promise<unknown>): Promise<{ restored: string[]; problems: string[] }> {
  const dir = keptDir(home);
  const list = path.join(dir, 'kept.json');
  if (!fs.existsSync(list)) {
    return { restored: [], problems: [] };
  }
  const kept = JSON.parse(fs.readFileSync(list, 'utf8')) as KeptCopy[];
  const restored: string[] = [];
  const problems: string[] = [];
  const left: KeptCopy[] = [];
  for (const one of kept) {
    const refs = [`+refs/heads/${one.branch}:refs/heads/${one.branch}`, `+${KEPT_REF(one.worktreeId)}/wip:${KEPT_REF(one.worktreeId)}/wip`, ...(one.pinned ? [`+refs/relay/worktrees/${one.worktreeId}:refs/relay/worktrees/${one.worktreeId}`] : [])];
    const fetched = await git.run(one.repoRoot, ['fetch', '-q', one.bundle, ...refs]);
    fs.mkdirSync(path.dirname(one.path), { recursive: true });
    const added = fetched.code === 0 ? await git.run(one.repoRoot, ['-c', 'core.hooksPath=/dev/null', 'worktree', 'add', one.path, one.branch]) : fetched;
    const put = added.code === 0 ? await git.run(one.path, ['read-tree', '-u', '--reset', one.wip]) : added;
    if (put.code !== 0) {
      problems.push(`${one.branch}: ${put.stderr.trim().split('\n')[0] || 'git could not put it back'}`);
      left.push(one);
      continue;
    }
    // (the index as it was: what is committed; the rest is in the folder, changed or new, as it was)
    await git.run(one.path, ['reset', '-q']);
    await git.run(one.repoRoot, ['update-ref', '-d', `${KEPT_REF(one.worktreeId)}/wip`]);
    if (prepare) {
      await prepare(one.repoRoot, one.path).catch(() => undefined);
    }
    fs.rmSync(one.bundle, { force: true });
    restored.push(one.worktreeId);
  }
  if (left.length) {
    fs.writeFileSync(list, JSON.stringify(left, null, 2));
  } else {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  return { restored, problems };
}

/**
 * Takes the project out, in the engine: what is finished is merged first when asked (nothing is removed if that
 * fails), what is building stops, the unfinished work is kept or sent back to Planned, and every build copy, its
 * containers, git's record of it, and Relay's own branches and refs go from the project's git. The project's folder
 * is never written to. Its answer is the line said afterwards, or why nothing was done.
 */
export async function takeOut(deps: RemovalDeps, work: RemoveWork, data: RemoveData): Promise<{ problem: string } | { said: string; view: RemovalView }> {
  const { runtime, git } = deps;
  const project = deps.root;
  const view = await removalOf(deps);
  // (kept for later only while Relay's data is: deleting it leaves nothing to keep the work in)
  const keep = work === 'later' && data === 'keep';
  const records = () => runtime.sliceRecords.list(project);
  const recordOf = (specPath: string) => records().find((record) => record.specPath === specPath);
  // 1. What is finished is merged first, through its normal merge; if one cannot be, nothing is removed
  const merged: string[] = [];
  if (work === 'merge') {
    for (const one of view.unfinished.filter((candidate) => candidate.kind === 'built')) {
      const record = recordOf(one.specPath);
      if (!record?.runId) {
        continue;
      }
      const problem = runtime.pipeline.owns(record.id) ? await runtime.pipeline.mergeNow(record.id) : ((landed) => (landed.state === 'added' || landed.state === 'nothing' ? null : landed.text))(await runtime.land(record.runId));
      if (problem) {
        return { problem: `${one.where} could not be merged: ${problem.replace(/\.$/, '')}. Nothing was removed.` };
      }
      merged.push(one.where);
    }
  }
  const left = view.unfinished.filter((one) => !merged.includes(one.where));
  // 2. What is building stops: as a stop (its work then thrown away), or, to be kept, as on quitting
  if (!keep) {
    for (const one of left) {
      await runtime.request('slice.stop', { project, specPath: one.specPath }).catch(() => undefined);
    }
  }
  await runtime.freeze();
  const planned = (deps.plan()?.milestones ?? []).flatMap((milestone) => milestone.slices);
  const keptRuns = new Set(keep ? left.flatMap((one) => ((slice) => [recordOf(one.specPath)?.runId, slice?.runId, slice?.copyRunId, slice?.record?.runId])(planned.find((candidate) => candidate.specPath === one.specPath)).filter((id): id is string => !!id)) : []);
  // 3. Unfinished work not kept goes back to Planned
  if (!keep) {
    for (const one of left) {
      runtime.sliceRecords.forget(project, one.specPath);
    }
  }
  // 4. The copies: a kept slice's work saved first; every copy's containers down, its folder and git's record of it gone
  const repoRoot = real(project);
  const copies = (runtime.worktrees?.list() ?? []).filter((one) => one.state !== 'removed' && real(one.repoRoot) === repoRoot);
  const saved: KeptCopy[] = [];
  for (const copy of copies) {
    const keepThis = !!copy.runId && keptRuns.has(copy.runId) && fs.existsSync(copy.path);
    const kept = keepThis ? await keepCopy(git, copy, keptDir(deps.home)) : undefined;
    if (kept && typeof kept !== 'string') {
      saved.push(kept);
    }
    await runtime.newCore.containersDown(copy.path, project).catch(() => undefined);
    await runtime.worktrees?.letGo(copy.id, !!kept && typeof kept !== 'string');
  }
  if (saved.length) {
    fs.writeFileSync(path.join(keptDir(deps.home), 'kept.json'), JSON.stringify(saved, null, 2));
  }
  // (the copies Relay keeps for itself: the spare, the merge copy, the baseline's; and the kept packages)
  if (deps.copiesHome) {
    const [own, cache] = copiesOf(deps.copiesHome, project);
    const listed = (await git.run(project, ['worktree', 'list', '--porcelain'])).stdout.split('\n').filter((line) => line.startsWith('worktree ')).map((line) => line.slice('worktree '.length));
    for (const copy of listed.filter((one) => real(one).startsWith(`${real(own)}${path.sep}`) || one.startsWith(`${own}${path.sep}`))) {
      await runtime.newCore.containersDown(copy, project).catch(() => undefined);
      await git.run(project, ['worktree', 'remove', '--force', copy]);
    }
    for (const leftover of fs.existsSync(own) ? fs.readdirSync(own) : []) {
      await runtime.newCore.containersDown(path.join(own, leftover), project).catch(() => undefined);
    }
    fs.rmSync(own, { recursive: true, force: true });
    fs.rmSync(cache, { recursive: true, force: true });
  }
  await git.run(project, ['worktree', 'prune']);
  // 5. Relay's own branches and refs, from the project's git: never the branch the folder has checked out
  const current = (await git.run(project, ['symbolic-ref', '-q', '--short', 'HEAD'])).stdout.trim();
  const keptBranches = new Set(saved.map((one) => one.branch));
  const ours = new Set([...(runtime.worktrees?.list() ?? []).filter((one) => real(one.repoRoot) === repoRoot).map((one) => one.branch), ...(await git.run(project, ['for-each-ref', '--format=%(refname:short)', 'refs/heads/relay/'])).stdout.split('\n').filter(Boolean)]);
  for (const branch of ours) {
    if (branch && branch !== current && !keptBranches.has(branch) && (await git.run(project, ['rev-parse', '-q', '--verify', `refs/heads/${branch}`])).code === 0) {
      await git.run(project, ['branch', '-D', branch]);
    }
  }
  for (const ref of (await git.run(project, ['for-each-ref', '--format=%(refname)', 'refs/relay/', 'refs/relay-kept/'])).stdout.split('\n').filter(Boolean)) {
    await git.run(project, ['update-ref', '-d', ref]);
  }
  for (const branch of keptBranches) {
    await git.run(project, ['branch', '-D', branch]);
  }
  return { said: removedSaid(view, work, data, merged), view };
}
