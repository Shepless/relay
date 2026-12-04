import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { GitRunner } from '../git/Git';
import { removeTree } from './clone';
import { AS_RELAY, NO_HOOKS, commitOutside, gitDirOf, gitSaid, hookless, keep, putRight, uncommitted, unstageRelay } from './folder';

/**
 * The merge of the new core (docs/plans/relay-core.md, rule 1): the only thing that writes to the project folder.
 * Given a slice's finished branch, it
 *
 * a. puts the folder right and commits what was changed in it outside Relay (`tidyFolder`);
 * b. works the merge out in a merge copy, a worktree of Relay's own at the project's main commit: the slice's branch
 *    is squashed onto main there, so main gets ONE commit per slice, with the slice's own message (each file's
 *    reason). A clash is not settled here: it is named, for the slice's builder to settle in its own copy;
 * c. runs the project's tests on the merged result, in the merge copy. If they fail the folder is untouched;
 * d. moves the folder forward to the merged commit in one step, a fast-forward of its checked-out main.
 *
 * Every step can be run again after a crash at any point: what is done already is found, not done twice (see
 * `finishMove` for the one step that changes the folder). No hook of the project runs, and nothing is pushed.
 */

/** One thing the merge did, for Relay's record of what it does with git (and the screens' line about outside changes). */
export interface MergeNote {
  kind: 'outside_changes' | 'outside_left' | 'folder_put_right' | 'leftovers_unstaged' | 'move_finished' | 'relay_folder_kept' | 'retest_skipped';
  text: string;
  /** The files, one per line, or what was done, one per line. */
  detail: string | null;
  /** The commit it is about, short. */
  ref: string | null;
}

export interface MergeInput {
  git: GitRunner;
  /** The project folder. */
  project: string;
  /** Its main branch: the one the folder is kept on. */
  main: string;
  /** The slice's branch (its build copy's). */
  branch: string;
  /** The slice's one commit message on main. */
  message: string;
  /** Relay's own folder for this project's copies: the merge copy is made in it. */
  home: string;
  /** Gives the merge copy what a copy needs to run the tests (what the recipe installs, links and copies). A sentence when it could not: that is the recipe's fault, never the slice's. */
  furnish?(copy: string): Promise<string | undefined>;
  /**
   * Runs the project's tests in the merge copy. Without it nothing is tested (a project with no tests). `recipe`
   * instead of an output: the tests could not be run at all (their command cannot start), which is the recipe's
   * fault and never the slice's; the sentence stops the merge, with the slice's work kept.
   */
  test?(copy: string): Promise<{ ok: true } | { ok: false; output: string; command?: string } | { ok: false; recipe: string }>;
  /**
   * The merged results whose tests have passed, by what they hold (git's own name for the whole tree). A go that
   * works out exactly the same result again, as one held only for a backup does, is not tested a second time: the
   * pass stands. Kept by whoever merges, for as long as it runs.
   */
  passed?: { has(tree: string): boolean; add(tree: string): void };
  /**
   * The slice's clean passing test run before merging: `base` is the `main` commit SHA its copy was based on, and
   * `tree` is the 40-char git tree SHA that passed Relay's full test run. When `main` has not moved since `base`
   * (0 intervening commits) and the squashed merge tree matches `tree`, `mergeSlice` skips re-running `test`.
   */
  preTested?: { base: string; tree: string };
  /** Called once the merged result is tested, just before the folder moves (the owner's data is backed up here). A sentence stops the merge. */
  beforeMove?(): Promise<string | null>;
  note?(note: MergeNote): void;
  /** Keep the merge copy after a merge that went through, to be set back to main and used again by the next (its packages stay installed in it). */
  keepCopy?: boolean;
  /** Called as each step is reached (tests cut the merge short here, as a crash would). */
  at?(step: 'tidied' | 'merged_in_copy' | 'tested' | 'marked' | 'moved'): void | Promise<void>;
}

export type MergeResult =
  /** In the project: the slice's commit on main. `again` when an earlier go had already put it there. */
  | { state: 'merged'; commit: string; files: string[]; again: boolean; retestSkipped?: boolean }
  /** The branch holds nothing that is not in the project. */
  | { state: 'nothing' }
  /** It clashes with what is in the project: the files, for its builder to settle in its own copy. */
  | { state: 'clash'; files: string[] }
  /** The tests fail on the merged result: the end of their output, for its builder. */
  | { state: 'tests_failed'; output: string; command?: string }
  /** It could not be done, said plainly. */
  | { state: 'blocked'; text: string };

/** Where Relay notes a move of the folder it has begun, in the project's git directory: read again after a crash. */
const MOVE_FILE = 'relay-move.json';
/** Keeps the merged commit from being pruned between its making and the folder reaching it. */
const MOVING_REF = 'refs/relay/moving';
/** The commit a branch was merged as, kept until its job's record says it is merged (`forgetMerge`). */
const mergedRef = (branch: string): string => `refs/relay/merged/${branch}`;

interface Move {
  from: string;
  to: string;
  branch: string;
}

const out = async (git: GitRunner, cwd: string, args: string[]): Promise<string> => {
  const result = await git.run(cwd, args);
  return result.code === 0 ? result.stdout.trim() : '';
};

/** Where this project's merge copy is made, under Relay's own folder. */
export function mergeCopyPath(home: string, project: string): string {
  return path.join(home, `${path.basename(project).replace(/[^A-Za-z0-9._-]/g, '-')}-${createHash('sha256').update(project).digest('hex').slice(0, 8)}`, 'merge');
}

async function removeCopy(git: GitRunner, project: string, copy: string): Promise<void> {
  await git.run(project, ['worktree', 'remove', '--force', copy]);
  await removeTree(copy);
  await git.run(project, ['worktree', 'prune']);
}

/**
 * A move of the folder that was begun and cut short (a crash, a quit, the lid closed) is finished, or forgotten:
 *
 * - the folder is at the merged commit, or past it: the move was made; only its note is cleared;
 * - the folder is still at the commit it was moving from: its files may be half way between the two. The files as
 *   found are kept (`keep`), the folder is set to the merged commit (`git reset --hard`), and any file that was
 *   neither the old commit's nor the new one's (changed outside Relay in the meantime) is put back as it was found,
 *   to be committed as an outside change like any other;
 * - anywhere else: something else moved the folder; the note is cleared and the merge is worked out again.
 */
export async function finishMove(given: GitRunner, project: string, note?: (note: MergeNote) => void): Promise<void> {
  const git = hookless(given);
  const gitDir = await gitDirOf(git, project);
  const file = gitDir && path.join(gitDir, MOVE_FILE);
  if (!file || !fs.existsSync(file)) {
    return;
  }
  let move: Move | undefined;
  try {
    move = JSON.parse(fs.readFileSync(file, 'utf8')) as Move;
  } catch {
    move = undefined;
  }
  const clear = async () => {
    fs.rmSync(file, { force: true });
    await git.run(project, ['update-ref', '-d', MOVING_REF]);
  };
  const head = await out(git, project, ['rev-parse', '-q', '--verify', 'HEAD']);
  if (!move || !head || !(await out(git, project, ['rev-parse', '-q', '--verify', `${move.to}^{commit}`]))) {
    return clear();
  }
  const reached = head === move.to || (await git.run(project, ['merge-base', '--is-ancestor', move.to, head])).code === 0;
  if (!reached && head !== move.from) {
    return clear();
  }
  if (!reached) {
    // Which of the files that differ from the old commit are the move's own (already the new commit's), and which are not
    const outside: string[] = [];
    for (const changed of await uncommitted(git, project)) {
      const there = fs.existsSync(path.join(project, changed));
      const wanted = await out(git, project, ['rev-parse', '-q', '--verify', `${move.to}:${changed}`]);
      const now = there ? await out(git, project, ['hash-object', '--', changed]) : '';
      if (now !== wanted) {
        outside.push(changed);
      }
    }
    const kept = await keep(git, project, 'Relay finished a move that was cut short');
    const set = await git.run(project, [...NO_HOOKS, 'reset', '--hard', '-q', move.to], { timeoutMs: 10 * 60_000 });
    if (set.code !== 0) {
      // (left as it is, with its note: tried again at the next merge)
      return;
    }
    for (const changed of kept ? outside : []) {
      const had = await git.run(project, ['cat-file', '-e', `${kept}:${changed}`]);
      if (had.code === 0) {
        await git.run(project, [...NO_HOOKS, 'checkout', '-q', kept as string, '--', changed]);
        await git.run(project, ['reset', '-q', '--', changed]);
      } else {
        fs.rmSync(path.join(project, changed), { force: true });
      }
    }
    note?.({ kind: 'move_finished', text: 'Finished moving the folder to a merged slice: the move had been cut short', detail: null, ref: move.to.slice(0, 7) });
  }
  await git.run(project, ['update-ref', mergedRef(move.branch), move.to]);
  await clear();
}

/**
 * Step (a): the folder as the merge needs it. A move cut short is finished; a half-made merge or rebase is given up
 * and the folder returned to main; Relay's own staged leftovers are unstaged; what was changed outside Relay is
 * committed. Each is said in a note. Returns a problem when the folder could not be put right.
 */
export async function tidyFolder(input: Pick<MergeInput, 'git' | 'project' | 'main' | 'note'>): Promise<{ problem?: string; outside?: { commit: string; files: string[] } }> {
  const { project, main, note } = input;
  const git = hookless(input.git);
  await finishMove(git, project, note);
  const put = await putRight(git, project, main);
  if (put.did.length) {
    note?.({ kind: 'folder_put_right', text: put.did.join('. '), detail: put.kept ? `The files as they were found are kept as ${put.kept}` : null, ref: null });
  }
  if (put.problem) {
    return { problem: put.problem };
  }
  const unstaged = await unstageRelay(git, project);
  if (unstaged) {
    note?.({ kind: 'leftovers_unstaged', text: `Took ${unstaged} leftover ${unstaged === 1 ? 'entry' : 'entries'} of Relay's own (.relay/) out of the project's index`, detail: null, ref: null });
  }
  const outside = await commitOutside(git, project);
  if (outside && 'problem' in outside) {
    return { problem: outside.problem };
  }
  if (outside) {
    const n = outside.files.length;
    note?.({ kind: 'outside_changes', text: `${n} file${n === 1 ? ' was' : 's were'} changed outside Relay; ${n === 1 ? 'it was' : 'they were'} committed as ${outside.short}`, detail: outside.files.join('\n'), ref: outside.short });
    if (outside.left?.length) {
      // (said in the same record: what was left out, and why, so nothing goes missing without a word)
      const m = outside.left.length;
      note?.({ kind: 'outside_left', text: `${m} new file${m === 1 ? ' was' : 's were'} left out of that commit and will not be committed by Relay: ${outside.left.map((one) => `${one.file} (${one.why === 'secret' ? 'looks like a secret' : 'larger than 20 MB'})`).join(', ')}`, detail: outside.left.map((one) => one.file).join('\n'), ref: outside.short });
    }
    return { outside: { commit: outside.commit, files: outside.files } };
  }
  return {};
}

/** The commit a branch was merged as by an earlier go, when the project holds it. */
async function mergedBefore(git: GitRunner, project: string, branch: string): Promise<string | undefined> {
  const commit = await out(git, project, ['rev-parse', '-q', '--verify', `${mergedRef(branch)}^{commit}`]);
  return commit && (await git.run(project, ['merge-base', '--is-ancestor', commit, 'HEAD'])).code === 0 ? commit : undefined;
}

/** Its job's record says it is merged: the note of which commit it was merged as is no longer needed. */
export async function forgetMerge(given: GitRunner, project: string, branch: string): Promise<void> {
  const git = hookless(given);
  await git.run(project, ['update-ref', '-d', mergedRef(branch)]);
}

export async function mergeSlice(input: MergeInput): Promise<MergeResult> {
  const { project, main, branch, home } = input;
  const git = hookless(input.git);
  const copy = mergeCopyPath(home, project);
  const slow = { timeoutMs: 10 * 60_000 };
  // (the folder is looked at again just before it moves: changed meanwhile, the merge is worked out again on it)
  for (let round = 0; round < 3; round++) {
    const tidy = await tidyFolder(input);
    if (tidy.problem) {
      return { state: 'blocked', text: `${tidy.problem.charAt(0).toUpperCase()}${tidy.problem.slice(1)}.` };
    }
    await input.at?.('tidied');
    const base = await out(git, project, ['rev-parse', '-q', '--verify', 'HEAD']);
    const tip = await out(git, project, ['rev-parse', '-q', '--verify', `refs/heads/${branch}^{commit}`]);
    const before = await mergedBefore(git, project, branch);
    if (!base || !tip) {
      // (its branch went with its copy once it was merged: an earlier go got that far)
      return before ? { state: 'merged', commit: before, files: [], again: true } : { state: 'blocked', text: !base ? 'The project has no commit yet.' : `The slice's branch (${branch}) is gone, so there is nothing to merge.` };
    }

    // b. The merge, worked out in a copy of main
    // The merge copy is kept between merges of a project, with what it was given and its packages: it is set back to
    // main as it is now (whatever an earlier merge left in it goes; what git ignores stays). Made when it is not there,
    // or could not be set back
    const reused = fs.existsSync(path.join(copy, '.git')) && (await git.run(copy, [...NO_HOOKS, 'checkout', '-q', '-f', '--detach', base], slow)).code === 0 && (await git.run(copy, [...NO_HOOKS, 'reset', '-q', '--hard', base], slow)).code === 0 && (await git.run(copy, ['clean', '-q', '-f', '-d'], slow)).code === 0;
    if (!reused) {
      await removeCopy(git, project, copy);
      await fs.promises.mkdir(path.dirname(copy), { recursive: true });
      const added = await git.run(project, [...NO_HOOKS, 'worktree', 'add', '--detach', copy, base], slow);
      if (added.code !== 0) {
        return { state: 'blocked', text: `Relay could not make its merge copy: ${gitSaid(added)}` };
      }
    }
    let keepCopy = false;
    try {
      const squashed = await git.run(copy, [...NO_HOOKS, 'merge', '--squash', tip], slow);
      if (squashed.code !== 0) {
        const clash = (await git.run(copy, ['diff', '--name-only', '--diff-filter=U', '-z'])).stdout.split('\0').filter(Boolean);
        return clash.length ? { state: 'clash', files: clash } : { state: 'blocked', text: `Git could not merge it: ${gitSaid(squashed)}` };
      }
      if ((await git.run(copy, ['diff', '--cached', '--quiet'])).code === 0) {
        return before ? { state: 'merged', commit: before, files: [], again: true } : { state: 'nothing' };
      }
      // (the owner's own name on the slice's commit when the project has one; Relay's otherwise)
      const named = await out(git, project, ['config', 'user.email']);
      const committed = await git.run(copy, [...NO_HOOKS, ...(named ? ['-c', 'commit.gpgsign=false'] : AS_RELAY), 'commit', '--no-verify', '-q', '-m', input.message], slow);
      const commit = committed.code === 0 ? await out(git, copy, ['rev-parse', 'HEAD']) : '';
      if (!commit) {
        return { state: 'blocked', text: `The merged result could not be committed: ${gitSaid(committed)}` };
      }
      const files = (await git.run(copy, ['diff', '--name-only', '-z', base, commit])).stdout.split('\0').filter(Boolean);
      await input.at?.('merged_in_copy');

      // c. The tests, on the merged result
      // (exactly this result passed in an earlier go that was then held, or main has not moved since the slice's
      // clean full test pass and the squashed merge tree matches that exact tree: it is not run again)
      let retestSkipped = false;
      const tree = input.passed || input.preTested ? await out(git, copy, ['rev-parse', `${commit}^{tree}`]) : '';
      if (input.test && !(tree && input.passed?.has(tree))) {
        const testedBase = input.preTested?.base ? await out(git, project, ['rev-parse', '-q', '--verify', `${input.preTested.base}^{commit}`]) : '';
        if (input.preTested && testedBase && base === testedBase && tree && tree === input.preTested.tree) {
          retestSkipped = true;
          input.note?.({
            kind: 'retest_skipped',
            text: `Skipped re-running tests before merge: ${main} has not moved since the slice's clean test pass`,
            detail: null,
            ref: commit.slice(0, 7),
          });
        } else {
          const unready = await input.furnish?.(copy);
          if (unready) {
            return { state: 'blocked', text: unready };
          }
          const tested = await input.test(copy);
          if (!tested.ok && 'recipe' in tested) {
            return { state: 'blocked', text: tested.recipe };
          }
          if (!tested.ok) {
            return { state: 'tests_failed', output: tested.output, ...(tested.command ? { command: tested.command } : {}) };
          }
          if (tree) {
            input.passed?.add(tree);
          }
        }
      }
      await input.at?.('tested');
      const unsafe = await input.beforeMove?.();
      if (unsafe) {
        return { state: 'blocked', text: unsafe };
      }

      // d. The folder moves forward, in one step. Only from exactly where the merge was worked out, with nothing uncommitted
      const still = (await out(git, project, ['symbolic-ref', '-q', '--short', 'HEAD'])) === main && (await out(git, project, ['rev-parse', 'HEAD'])) === base && !(await uncommitted(git, project)).length;
      if (!still) {
        continue;
      }
      const gitDir = (await gitDirOf(git, project)) as string;
      await git.run(project, ['update-ref', MOVING_REF, commit]);
      fs.writeFileSync(path.join(gitDir, MOVE_FILE), JSON.stringify({ from: base, to: commit, branch } satisfies Move));
      await input.at?.('marked');
      const moved = await git.run(project, [...NO_HOOKS, 'merge', '--ff-only', '-q', commit], slow);
      if (moved.code !== 0 && (await out(git, project, ['rev-parse', 'HEAD'])) !== commit) {
        // (git checks everything before it writes anything: refused, the folder is as it was)
        fs.rmSync(path.join(gitDir, MOVE_FILE), { force: true });
        await git.run(project, ['update-ref', '-d', MOVING_REF]);
        return { state: 'blocked', text: `The project folder could not be moved forward to the merged slice: ${gitSaid(moved)}` };
      }
      await input.at?.('moved');
      await git.run(project, ['update-ref', mergedRef(branch), commit]);
      fs.rmSync(path.join(gitDir, MOVE_FILE), { force: true });
      await git.run(project, ['update-ref', '-d', MOVING_REF]);
      // (merged: the copy stands at main's new commit, and is kept for the next merge)
      keepCopy = true;
      return { state: 'merged', commit, files, again: false, ...(retestSkipped ? { retestSkipped: true } : {}) };
    } finally {
      // Kept after a merge that went through; anything else (a clash left in it, a crash on the way) and it is made afresh next time
      if (!keepCopy || !input.keepCopy) {
        await removeCopy(git, project, copy).catch(() => undefined);
      }
    }
  }
  return { state: 'blocked', text: 'The project folder kept changing while the slice was being merged, so it was not merged. It is tried again.' };
}
