import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { Worktree } from '../../shared/contracts/worktrees';
import { fitMessage, refusedBy } from '../core/commitMessage';
import { ok, refuse, type Outcome } from '../store/StoreCore';
import { recordsInProject } from '../records';
import type { WorktreesHost } from './worktreesTypes';

/**
 * The message Relay commits or merges with in a folder, held to the project's own rule for messages (its
 * commit-msg hook) before anything is committed: a message the rule refuses is reworded by an agent, told why,
 * and checked again. Asked first, so a merge never stops half way on a message. Refused, in the rule's own
 * words, when no message passes. Every commit and merge Relay makes asks this; none decides it itself.
 */
export async function messageFor(host: WorktreesHost, folder: string, message: string): Promise<Outcome<string>> {
  const top = (await host.deps.git.run(folder, ['rev-parse', '--show-toplevel'])).stdout.trim() || folder;
  const at = await host.deps.git.run(top, ['rev-parse', '--git-path', 'hooks/commit-msg']);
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
  const common = (await host.deps.git.run(top, ['rev-parse', '--git-common-dir'])).stdout.trim();
  const key = `${path.resolve(top, common)}\0${path.relative(top, hook)}\0${message}`;
  let tried = host.reworded.get(key) ?? message;
  let why = '';
  for (let round = 0; round < 3; round++) {
    why = await refusedBy(hook, top, tried);
    if (!why) {
      if (tried !== message) {
        host.reworded.set(key, tried);
        host.deps.log.info('commit.reworded', { rounds: round });
      }
      return ok(tried);
    }
    // Refused as Relay wrote it: first the same words as a Conventional Commit, shaped to what the rule said (the
    // one rule for Relay's messages, `fitMessage`). No agent is needed for a rule that only wants `type(scope): subject`
    // (tiktok's refused "Merge your project's latest (c61623a) into slice/06-…", and the slice failed on it)
    if (round === 0 && tried === message) {
      const fitted = await fitMessage(host.deps.git, top, { type: 'chore', title: message }).catch(() => undefined);
      if (fitted && !fitted.refused && fitted.message !== message && !(await refusedBy(hook, top, fitted.message))) {
        host.reworded.set(key, fitted.message);
        host.deps.log.info('commit.reworded', { rounds: 0, how: 'conventional' });
        return ok(fitted.message);
      }
    }
    const next = round < 2 ? (await host.reword?.({ folder: top, message: tried, refusal: why }).catch(() => undefined))?.trim() : undefined;
    if (!next || next === tried) {
      break;
    }
    tried = next;
  }
  host.deps.log.warn('commit.message_refused', { hook: path.basename(hook) });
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
export async function keepRelay(host: WorktreesHost, repoRoot: string): Promise<boolean> {
  return host.queued(repoRoot, () => keepRelayNow(host, repoRoot));
}

async function keepRelayNow(host: WorktreesHost, repoRoot: string): Promise<boolean> {
  const { git, log } = host.deps;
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
    const said = await messageFor(host, repoRoot, "Relay: keep the project's plans and knowledge");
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
    host.activity?.record({ repoRoot, place: 'checkout', kind: 'own_files', text: `Kept Relay's folder committed (${files} file${files === 1 ? '' : 's'})`, detail: null, ref: commit.slice(0, 7) });
    log.info('relay_folder.kept', { files });
    return true;
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
}
/** What was changed in Relay's folder in a copy whose job is at rest, moved to the project's own now (see relayOut). */
export async function relayFrom(host: WorktreesHost, id: string): Promise<{ carried: string[]; left: string[] }> {
  const worktree = host.get(id);
  if (!worktree || worktree.state !== 'ready' || !fs.existsSync(worktree.path) || !recordsInProject(worktree.repoRoot)) {
    return { carried: [], left: [] };
  }
  // (asked often, of every copy: only one with changes there is looked at more closely)
  const changed = await host.deps.git.run(worktree.path, ['status', '--porcelain', '--untracked-files=all', '--', '.relay']);
  if (changed.code !== 0 || !changed.stdout.trim()) {
    return { carried: [], left: [] };
  }
  return relayOut(host, worktree);
}

/**
 * What was changed under `.relay/` in a copy (by hand, by an agent, committed or not) goes to the project's own
 * folder, the one live copy, and out of the job: a job's work never holds `.relay/`. A file goes over when the
 * project's own is still as it was where the copy began (nothing to lose); one changed there since is left as
 * it is there, and named. The copy's `.relay/` is then as the checkout it is merged into has it, so merging it
 * changes nothing there. Returns the files that went over and those left out.
 */
export async function relayOut(host: WorktreesHost, worktree: Worktree): Promise<{ carried: string[]; left: string[] }> {
  const { git } = host.deps;
  const into = host.into(worktree);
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
    host.note(worktree, 'copy', 'relay_folder', carried.length ? `Moved ${carried.length} change${carried.length === 1 ? '' : 's'} to Relay's folder in the project, where it is kept` : "Left out changes to Relay's folder that the project's own had moved on from", { detail: [...carried, ...left.map((file) => `${file} (left out: changed in the project since)`)].join(', ') });
    host.deps.log.info('relay_folder.carried', { worktreeId: worktree.id, carried: carried.length, left: left.length });
  }
  return { carried, left };
}
