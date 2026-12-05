import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { FileChange } from '../../shared/contracts/changes';
import type { Worktree } from '../../shared/contracts/worktrees';
import { ok, refuse, type Outcome } from '../store/StoreCore';
import type { WorktreesHost } from './worktreesTypes';
import { relayOut } from './relayFolder';
import { links as linksIn } from './worktreeCreate';

// Merging a build copy: adding its branch to the checkout it came from, carrying or setting aside the user's own
// changes in the way, and a dry run of it (moved from Worktrees.ts).

/**
 * Adds the job's branch to the project. Changes of the user's own to files the job also changed are
 * carried over when they combine cleanly with the job's (they are put back on top, as uncommitted
 * changes). Ones that overlap the job's stop it, named, unless `setAside` is given: then they are
 * kept in git's stash under a plain name, and that stash is returned so they can be brought back.
 */
export async function merge(host: WorktreesHost, id: string, message: string, options: { setAside?: boolean; /** Never make way for the user's uncommitted changes (not carried over, not set aside): refused, named, with nothing touched. A milestone is merged this way. */ strict?: boolean } = {}): Promise<Outcome<{ merged: boolean; files: FileChange[]; carried?: string[]; setAside?: { stash: string; label: string; files: string[] }; /** The merge it made, and the branch it went into. */ commit?: string; into?: string }>> {
  // One git operation at a time on the checkout it is merged into (a receipt or a knowledge commit there waits its turn)
  const worktree = host.get(id);
  return host.queued(worktree ? host.into(worktree) : id, () => mergeNow(host, id, message, options));
}

export async function mergeNow(host: WorktreesHost, id: string, message: string, options: { setAside?: boolean; strict?: boolean }): Promise<Outcome<{ merged: boolean; files: FileChange[]; carried?: string[]; setAside?: { stash: string; label: string; files: string[] }; /** The merge it made, and the branch it went into. */ commit?: string; into?: string }>> {
  const { git } = host.deps;
  const worktree = host.get(id);
  if (!worktree || worktree.state !== 'ready') {
    return refuse('not_found', `worktree ${id} is not ready`);
  }
  const files = await host.diff(id);
  const identity = { GIT_AUTHOR_NAME: 'Relay', GIT_AUTHOR_EMAIL: 'relay@localhost', GIT_COMMITTER_NAME: 'Relay', GIT_COMMITTER_EMAIL: 'relay@localhost' };
  if (await stage(host, worktree)) {
    const said = await host.messageFor(worktree.path, message);
    if (!said.ok) {
      return refuse('conflict', `the run's changes could not be committed on its branch: ${said.detail}`);
    }
    // (the user's own git identity when they have one; Relay's only as a fallback)
    const named = (await git.run(worktree.path, ['config', 'user.email'])).stdout.trim();
    const committed = await git.run(worktree.path, ['commit', '-m', said.value], named ? {} : { env: identity });
    if (committed.code !== 0) {
      return refuse('conflict', `the run's changes could not be committed on its branch: git said ${gitSaid(committed)}`);
    }
    host.note(worktree, 'copy', 'committed', `Committed the job's work in its copy`, { ref: await host.headOf(worktree.path) });
  }
  const ahead = await git.run(host.into(worktree), ['rev-list', '--count', `HEAD..${worktree.branch}`]);
  if (Number(ahead.stdout.trim()) === 0) {
    return ok({ merged: false, files: files.ok ? files.value : [] });
  }
  // The user's own checkout: a merge of theirs that is under way is theirs to finish, never Relay's to
  // abort; and work is only added to a branch, never onto a commit checked out with no branch
  if ((await git.run(host.into(worktree), ['rev-parse', '-q', '--verify', 'MERGE_HEAD'])).code === 0) {
    return refuse('conflict', 'your project has a merge of its own under way. Finish or abort that merge, then try again.');
  }
  if ((await git.run(host.into(worktree), ['symbolic-ref', '-q', 'HEAD'])).code !== 0) {
    return refuse('conflict', 'your project is not on a branch (a single commit is checked out). Switch to the branch the work belongs on, then try again.');
  }
  const mergeSaid = await host.messageFor(host.into(worktree), message);
  if (!mergeSaid.ok) {
    return refuse('conflict', `it could not be merged: ${mergeSaid.detail}`);
  }
  const named = (await git.run(host.into(worktree), ['config', 'user.email'])).stdout.trim();
  const mergeOnce = () => git.run(host.into(worktree), ['merge', '--no-ff', '-m', mergeSaid.value, worktree.branch], named ? {} : { env: identity });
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
            const ours = await git.run(host.into(worktree), ['hash-object', '--', file]);
            const theirs = await git.run(host.into(worktree), ['rev-parse', '-q', '--verify', `${worktree.branch}:${file}`]);
            return ours.code === 0 && theirs.code === 0 && ours.stdout.trim() === theirs.stdout.trim();
          }),
        )
      : [];
    if (untracked.length && same.every(Boolean)) {
      await git.run(host.into(worktree), ['merge', '--abort']);
      const kept = untracked.map((file) => ({ file, bytes: fs.readFileSync(path.join(host.into(worktree), file)) }));
      for (const { file } of kept) {
        fs.rmSync(path.join(host.into(worktree), file), { force: true });
      }
      merged = await mergeOnce();
      if (merged.code !== 0) {
        // (the merge failed for another reason: the user's files are put back exactly)
        await git.run(host.into(worktree), ['merge', '--abort']);
        for (const { file, bytes } of kept) {
          fs.mkdirSync(path.dirname(path.join(host.into(worktree), file)), { recursive: true });
          fs.writeFileSync(path.join(host.into(worktree), file), bytes);
        }
      } else {
        host.deps.log.info('worktree.same_files_made_way', { worktreeId: id, files: kept.length });
      }
    }
  }
  if (merged.code !== 0) {
    // (only a merge Relay itself just started is undone)
    await git.run(host.into(worktree), ['merge', '--abort']);
    host.deps.log.info('worktree.merge_refused', { worktreeId: id, git: gitSaid(merged) });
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
    const carry = !options.strict && own.length && !untracked.length ? await combine(host, host.into(worktree), worktree.path, changed) : undefined;
    if (!options.strict && own.length && (carry || options.setAside)) {
      const label = `Relay: your changes to ${own.join(', ')}, kept aside while adding "${message.split('\n')[0].slice(0, 80)}"`;
      const pushed = await git.run(host.into(worktree), ['stash', 'push', ...(untracked.length ? ['--include-untracked'] : []), '-m', label, '--', ...own]);
      const stash = pushed.code === 0 ? (await git.run(host.into(worktree), ['rev-parse', '-q', '--verify', 'stash@{0}'])).stdout.trim() : '';
      if (stash) {
        const again = await mergeOnce();
        if (again.code !== 0) {
          // (it failed for another reason: their changes are put back exactly as they were, or said to be in the stash)
          await git.run(host.into(worktree), ['merge', '--abort']);
          const kept = await stashDo(host, host.into(worktree), 'pop', stash);
          host.deps.log.warn('worktree.merge_refused', { worktreeId: id, git: gitSaid(again), ownChangesBack: !kept, ...(kept ? { pop: kept } : {}) });
          host.note(worktree, worktree.targetId ? 'copy' : 'checkout', 'set_aside', `Set aside your changes to ${own.length} file${own.length === 1 ? '' : 's'} in git's stash, to make room for the job's work`, { detail: own.join(', '), ref: stash });
          host.note(worktree, worktree.targetId ? 'copy' : 'checkout', 'refused', 'Tried to add the job\'s work; git refused, so nothing was merged', { outcome: 'failed', detail: gitSaid(again) });
          host.note(worktree, worktree.targetId ? 'copy' : 'checkout', kept ? 'not_put_back' : 'put_back', kept ? `Could not put your changes back (${kept}); they are in git's stash` : 'Put your changes back exactly as they were', { outcome: kept ? 'failed' : 'done', ref: stash });
          return refuse('conflict', `merging ${worktree.branch} did not apply cleanly, so nothing was merged: ${gitSaid(again)}${kept ? ` Your own changes are kept in git's stash as "${label}"; Relay could not put them back (${kept}).` : ''}`);
        }
        if (carry) {
          for (const [file, bytes] of carry) {
            fs.writeFileSync(path.join(host.into(worktree), file), bytes);
          }
          await stashDo(host, host.into(worktree), 'drop', stash);
          host.deps.log.info('worktree.own_changes_carried', { worktreeId: id, files: carry.size });
          host.deps.log.info('worktree.merged', { worktreeId: id });
          const at = await noteAdded(host, worktree, files.ok ? files.value.length : 0);
          host.note(worktree, worktree.targetId ? 'copy' : 'checkout', 'carried', `Put your changes to ${carry.size} file${carry.size === 1 ? '' : 's'} back on top of it, uncommitted`, { detail: [...carry.keys()].join(', ') });
          return ok({ merged: true, files: files.ok ? files.value : [], carried: [...carry.keys()], ...at });
        }
        host.deps.log.info('worktree.own_changes_set_aside', { worktreeId: id, files: own.length });
        host.deps.log.info('worktree.merged', { worktreeId: id });
        host.note(worktree, worktree.targetId ? 'copy' : 'checkout', 'set_aside', `Set aside your changes to ${own.length} file${own.length === 1 ? '' : 's'} in git's stash: they overlap the job's, and its chat is asked to combine them`, { detail: own.join(', '), ref: stash });
        const at = await noteAdded(host, worktree, files.ok ? files.value.length : 0);
        return ok({ merged: true, files: files.ok ? files.value : [], setAside: { stash, label, files: own }, ...at });
      }
    }
    // (refused for good: said in the record with what git said; a first attempt that made way for the user's changes is not)
    host.note(worktree, worktree.targetId ? 'copy' : 'checkout', 'refused', 'Tried to add the job\'s work; git refused, so nothing was merged', { outcome: 'failed', detail: own.length ? `Your uncommitted changes to ${own.join(', ')} are in the way.` : gitSaid(merged) });
    if (untracked.length) {
      return refuse('conflict', `in the way: ${untracked.join(', ')}. Your project folder already has ${untracked.length === 1 ? 'a file' : 'files'} of your own by ${untracked.length === 1 ? 'that name' : 'those names'}, not in git, that ${untracked.length === 1 ? 'differs' : 'differ'} from the job's.`);
    }
    if (changed.length) {
      return refuse('conflict', `in the way: ${changed.join(', ')}. Your uncommitted changes to ${changed.length === 1 ? 'it' : 'them'} overlap the job's own changes, so Relay cannot simply put yours back on top.`);
    }
    return refuse('conflict', `merging ${worktree.branch} did not apply cleanly, so nothing was merged: ${gitSaid(merged)}`);
  }
  host.deps.log.info('worktree.merged', { worktreeId: id });
  const at = await noteAdded(host, worktree, files.ok ? files.value.length : 0);
  return ok({ merged: true, files: files.ok ? files.value : [], ...at });
}

/**
 * What adding a copy's work would do to the user's own uncommitted edits, worked out without touching
 * anything: each file both have changed, and whether the user's edit combines cleanly with the job's
 * (it would be put back on top), overlaps it (the same lines), or is already the same. Undefined when the
 * copy is not ready.
 */
export async function preview(host: WorktreesHost, id: string): Promise<{ jobFiles: number; yours: { path: string; state: 'combines' | 'overlaps' | 'same' }[] } | undefined> {
  const { git } = host.deps;
  const worktree = host.get(id);
  if (!worktree || worktree.state !== 'ready' || !fs.existsSync(worktree.path)) {
    return undefined;
  }
  const lines = (text: string) => text.split('\n').map((line) => line.trim()).filter(Boolean);
  // What the job changed: its copy as it is now against where it and the project last met
  const base = (await git.run(host.into(worktree), ['merge-base', 'HEAD', worktree.branch])).stdout.trim() || worktree.baseCommit;
  const links = new Set(linksIn(host, worktree));
  const job = new Set([...lines((await git.run(worktree.path, ['diff', '--name-only', base])).stdout), ...lines((await git.run(worktree.path, ['ls-files', '--others', '--exclude-standard'])).stdout)].filter((file) => !links.has(file)));
  // What the user has changed and not committed
  // (a status line is two status letters, a space, then the path: not trimmed, or a leading space is lost)
  const mine = (await git.run(host.into(worktree), ['status', '--porcelain', '-uall'])).stdout
    .split('\n')
    .filter((line) => line.length > 3)
    .map((line) => ({ untracked: line.startsWith('??'), path: line.slice(3).replace(/^"|"$/g, '') }));
  const yours: { path: string; state: 'combines' | 'overlaps' | 'same' }[] = [];
  for (const file of mine.filter((candidate) => job.has(candidate.path))) {
    const ours = path.join(host.into(worktree), file.path);
    const theirs = path.join(worktree.path, file.path);
    if (fs.existsSync(ours) && fs.existsSync(theirs) && fs.readFileSync(ours).equals(fs.readFileSync(theirs))) {
      yours.push({ path: file.path, state: 'same' });
    } else if (file.untracked) {
      yours.push({ path: file.path, state: 'overlaps' });
    } else {
      yours.push({ path: file.path, state: (await combine(host, host.into(worktree), worktree.path, [file.path])) ? 'combines' : 'overlaps' });
    }
  }
  return { jobFiles: job.size, yours };
}

/** Records the job's work going into the user's branch, with the merge it made. */
export async function noteAdded(host: WorktreesHost, worktree: Worktree, files: number): Promise<{ commit: string; into: string }> {
  const branch = (await host.deps.git.run(host.into(worktree), ['symbolic-ref', '-q', '--short', 'HEAD'])).stdout.trim();
  const commit = await host.headOf(host.into(worktree));
  const what = worktree.kind === 'milestone' ? 'Merged the milestone into' : worktree.targetId ? 'Merged the slice into' : 'Added the job\'s work to';
  host.note(worktree, worktree.targetId ? 'copy' : 'checkout', 'added', `${what} ${branch || 'your branch'}, ${files} file${files === 1 ? '' : 's'}`, { ref: commit });
  return { commit, into: branch };
}

/**
 * The user's changes to these files, each combined with the job's version of it (three ways, from
 * the commit both started at), when every one combines without overlapping. Undefined otherwise:
 * an overlap, a file that is new or gone on either side, or one that is not plain text.
 */
export async function combine(host: WorktreesHost, repoRoot: string, copy: string, files: string[]): Promise<Map<string, Buffer> | undefined> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-carry-'));
  try {
    const out = new Map<string, Buffer>();
    for (const [index, file] of files.entries()) {
      const base = await host.deps.git.run(repoRoot, ['show', `HEAD:${file}`]);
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
      if ((await host.deps.git.run(dir, ['merge-file', cur, start, other])).code !== 0) {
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
export async function stage(host: WorktreesHost, worktree: Worktree): Promise<boolean> {
  const { git } = host.deps;
  await git.run(worktree.path, ['add', '-A']);
  // (Relay's folder is never part of a job's work: what was changed in it here goes to the project's own)
  if ((await git.run(worktree.path, ['rev-parse', '-q', '--verify', 'MERGE_HEAD'])).code !== 0) {
    await relayOut(host, worktree);
  }
  for (const inside of linksIn(host, worktree)) {
    const committedBefore = !!(await git.run(worktree.path, ['ls-tree', 'HEAD', '--', inside])).stdout.trim();
    await git.run(worktree.path, ['rm', '-r', '-q', '--cached', '--ignore-unmatch', '--', inside]);
    if (committedBefore) {
      host.note(worktree, 'copy', 'link_left_out', `Took the link to ${inside} out of the job's work: Relay made it so the job could run, and it is not part of the work`, { ref: inside });
    }
  }
  return (await git.run(worktree.path, ['diff', '--cached', '--quiet'])).code !== 0;
}

/** Pops or drops one stash of Relay's, wherever it is in the list now (others may have been added on top); never another. */
export async function stashDo(host: WorktreesHost, repoRoot: string, action: 'pop' | 'drop', stash: string): Promise<string | null> {
  const { git } = host.deps;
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

export async function ignored(host: WorktreesHost, repoRoot: string, file: string): Promise<boolean> {
  return (await host.deps.git.run(repoRoot, ['check-ignore', '-q', '--', file])).code === 0;
}

/** What git said when it refused, in a line: its first error, else its first line. */
export function gitSaid(result: { stdout: string; stderr: string }): string {
  const lines = `${result.stderr}\n${result.stdout}`.split('\n').map((line) => line.trim()).filter(Boolean);
  const said = lines.find((line) => /^(error|fatal):/i.test(line)) ?? lines[0] ?? 'git gave no reason';
  return `${said.replace(/^(error|fatal):\s*/i, '').replace(/\.$/, '').slice(0, 300)}.`;
}
