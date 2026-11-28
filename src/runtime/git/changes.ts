import type { ChangedFile, SliceChanges } from '../../shared/contracts/git';
import { parsePatch } from '../../shared/diff';
import type { GitRunner } from './Git';

/** git's own diff, read as it is: no colour, no outside diff program, moves found. */
const DIFF = ['diff', '--patch', '--no-color', '--no-ext-diff', '--find-renames'];

/**
 * What changed between two points (docs/plans/relay-app.md, A.7), from git's own diff. `tip` null: the files in the
 * folder as they are now, files not yet added to git included (an agent's copy while it works). Each file is headed
 * by who changed it, its commits' authors, and why, the subject of the last commit that changed it; a file with no
 * commit yet has neither. Relay's own records and what Relay linked into a copy are never the work.
 */
export async function changesBetween(git: GitRunner, cwd: string, base: string, tip: string | null, skip: readonly string[] = []): Promise<ChangedFile[]> {
  const text = [(await git.run(cwd, tip ? [...DIFF, base, tip] : [...DIFF, base])).stdout];
  if (!tip) {
    const fresh = (await git.run(cwd, ['ls-files', '--others', '--exclude-standard', '-z'])).stdout.split('\0').filter(Boolean);
    for (const file of fresh.slice(0, 200)) {
      // (exits 1 when they differ, which they always do: what it printed is the change)
      text.push((await git.run(cwd, [...DIFF, '--no-index', '--', '/dev/null', file])).stdout);
    }
  }
  const away = (file: string) => file.replace(/\\/g, '/').startsWith('.relay/') || skip.some((link) => file === link || file.startsWith(`${link}/`));
  const files = parsePatch(text.join('\n')).filter((file) => !away(file.path));
  const log = (await git.run(cwd, ['log', '--no-merges', '--format=%x01%an%x09%s', '--name-only', `${base}..${tip ?? 'HEAD'}`])).stdout;
  const by = new Map<string, { who: Set<string>; why: string }>();
  let commit: { who: string; why: string } | undefined;
  for (const line of log.split('\n')) {
    if (line.startsWith('\x01')) {
      const [who, ...why] = line.slice(1).split('\t');
      commit = { who: who ?? '', why: why.join('\t') };
    } else if (line && commit) {
      // (newest first: the first subject met for a file is its last commit's)
      const seen = by.get(line) ?? { who: new Set<string>(), why: commit.why };
      seen.who.add(commit.who);
      by.set(line, seen);
    }
  }
  for (const file of files) {
    const seen = by.get(file.path);
    if (seen) {
      file.who = [...seen.who].join(', ');
      file.why = seen.why;
    }
  }
  return files;
}

/** A slice once merged: what its merge brought into the project (Relay merges with a merge commit, always). */
export async function mergedChanges(git: GitRunner, repoRoot: string, merge: string): Promise<SliceChanges | null> {
  const shown = (await git.run(repoRoot, ['rev-parse', `${merge}^1`, merge])).stdout.trim().split('\n');
  if (shown.length < 2) {
    return null;
  }
  return { from: 'merge', base: (shown[0] ?? '').slice(0, 7), tip: (shown[1] ?? '').slice(0, 7), files: await changesBetween(git, repoRoot, `${merge}^1`, merge) };
}
