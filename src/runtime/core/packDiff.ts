import { planOf, type LogEvent } from './sliceLog';
import type { At, PipelineHost } from './pipelineTypes';

/** A slice's work packed for a brief (`packDiff`). */
export type Packed = { stat: string; diff: string; truncated: boolean };

/** The most file lines of a `git diff --stat` given in a brief; its summary line is always kept. */
export const STAT_MAX_FILES = 60;

/** A `git diff --stat` cut to `STAT_MAX_FILES` file lines, with how many are left out, and its summary line. */
export const capStat = (text: string): string => {
  const lines = text.trimEnd().split('\n').filter((line) => line.trim());
  const summary = lines.length && /\d+ files? changed/.test(lines[lines.length - 1]) ? lines.pop() : undefined;
  const left = lines.length - STAT_MAX_FILES;
  return [...lines.slice(0, STAT_MAX_FILES), left > 0 ? ` ... and ${left} more file${left === 1 ? '' : 's'}` : '', summary ?? ''].filter(Boolean).join('\n');
};

/** The most of a unified diff given whole in a review brief; above it, each file is cut short. */
export const DIFF_INLINE_MAX = 16 * 1024;
/** The most of one file's diff given when the whole diff is too large. */
const DIFF_FILE_MAX = 2 * 1024;

/** A unified diff split at each file (`diff --git`), each part ending in a newline. */
export const splitDiff = (text: string): string[] =>
  text
    .split(/^(?=diff --git )/m)
    .filter((part) => part.trim())
    .map((part) => (part.endsWith('\n') ? part : `${part}\n`));

/** The parts of a diff whole when they fit `DIFF_INLINE_MAX`; else each cut to `DIFF_FILE_MAX`, as many as fit, with a note of what is left out. */
export const capDiff = (parts: string[]): { diff: string; truncated: boolean } => {
  const whole = parts.join('');
  if (whole.length <= DIFF_INLINE_MAX) {
    return { diff: whole, truncated: false };
  }
  let out = '';
  let left = 0;
  for (const part of parts) {
    const lines = part.split('\n');
    let cut = part;
    if (part.length > DIFF_FILE_MAX) {
      cut = '';
      let kept = 0;
      for (const line of lines) {
        if (cut.length + line.length + 1 > DIFF_FILE_MAX) {
          break;
        }
        cut += `${line}\n`;
        kept += 1;
      }
      cut += `... (${lines.length - 1 - kept} more lines of this file: read it in your folder)\n`;
    }
    if (out.length + cut.length > DIFF_INLINE_MAX) {
      left += 1;
      continue;
    }
    out += cut;
  }
  if (left) {
    out += `... (${left} more file${left === 1 ? '' : 's'} left out: see the stat above and read ${left === 1 ? 'it' : 'them'} in your folder)\n`;
  }
  return { diff: out, truncated: true };
};

/** Where the work in its copy began: the base its tests passed on, else where its copy started from main. */
export const diffBase = (at: At): string | undefined => {
  const tested = planOf(at.events).filter((event): event is LogEvent<'test'> => event.kind === 'test' && !event.data.merged && !!event.data.base).at(-1)?.data.base;
  return tested || at.begun.data.base || at.copy?.baseCommit;
};

/**
 * The work in its copy against where it began, packed for a brief: its `git diff --stat` (new files not yet added
 * included), and its unified diff whole when it is at most `DIFF_INLINE_MAX`, else capped excerpts of each file.
 * Undefined when there is no copy or git cannot say. While main is being brought in (`syncHead`, its MERGE_HEAD), only
 * its own side is measured: HEAD against where it forked from what is coming in, so main's files are not listed as its work.
 */
export const packDiff = async (host: PipelineHost, at: At, withDiff = true, syncHead?: string): Promise<Packed | undefined> => {
  const { git } = host.deps;
  if (!at.copy) {
    return undefined;
  }
  const cwd = at.copy.path;
  const forked = syncHead ? (await git.run(cwd, ['merge-base', 'HEAD', syncHead])).stdout.trim() : '';
  const base = forked || diffBase(at);
  if (!base) {
    return undefined;
  }
  const range = syncHead ? [base, 'HEAD'] : [base];
  const [stat, untracked] = await Promise.all([git.run(cwd, ['diff', '--stat=120', ...range, '--']), syncHead ? Promise.resolve(undefined) : git.run(cwd, ['ls-files', '--others', '--exclude-standard'])]);
  if (stat.code !== 0) {
    return undefined;
  }
  const added = untracked?.code === 0 ? untracked.stdout.split('\n').map((line) => line.trim()).filter(Boolean) : [];
  const statText = [capStat(stat.stdout), ...added.slice(0, 60).map((file) => ` ${file} (new file)`), added.length > 60 ? ` and ${added.length - 60} more new files` : ''].filter(Boolean).join('\n');
  if (!withDiff) {
    return { stat: statText, diff: '', truncated: false };
  }
  const parts: string[] = [];
  const tracked = await git.run(cwd, ['diff', '--no-color', '--no-ext-diff', ...range, '--']);
  if (tracked.code === 0 && tracked.stdout.trim()) {
    parts.push(...splitDiff(tracked.stdout));
  }
  let size = parts.reduce((sum, part) => sum + part.length, 0);
  for (const file of added) {
    if (size > DIFF_INLINE_MAX * 2) {
      break;
    }
    // (exit code 1: the files differ, which is what is asked)
    const fresh = await git.run(cwd, ['diff', '--no-color', '--no-ext-diff', '--no-index', '--', '/dev/null', file]);
    if (fresh.stdout.trim()) {
      parts.push(fresh.stdout.endsWith('\n') ? fresh.stdout : `${fresh.stdout}\n`);
      size += fresh.stdout.length;
    }
  }
  return { stat: statText, ...capDiff(parts) };
};
