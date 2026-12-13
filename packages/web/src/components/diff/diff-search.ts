import type { DiffFileData, DiffLineData } from './diff-state';

/** One hit: the line (by file, hunk and position) and the character range of the query in its text. */
export interface DiffMatch {
  readonly path: string;
  readonly hunk: number;
  readonly line: number;
  readonly start: number;
  readonly end: number;
}

/** Past this many hits a search stops: highlighting and stepping stay bounded on a huge diff. */
export const MATCH_CAP = 500;

/** Every case-insensitive occurrence of `query` in the diff's lines, in reading order, at most `MATCH_CAP`. */
export function findDiffMatches(files: readonly DiffFileData[], query: string): readonly DiffMatch[] {
  const needle = query.toLowerCase();
  const found: DiffMatch[] = [];
  if (needle === '') return found;
  for (const file of files) {
    for (const [hunk, { lines }] of file.hunks.entries()) {
      for (const [line, { text }] of lines.entries()) {
        const haystack = text.toLowerCase();
        for (let start = haystack.indexOf(needle); start !== -1; start = haystack.indexOf(needle, start + needle.length)) {
          if (found.length >= MATCH_CAP) return found;
          found.push({ path: file.path, hunk, line, start, end: start + needle.length });
        }
      }
    }
  }
  return found;
}

/** Where a line sits in the diff: the key a rendered row looks its hits up by. */
export const lineKey = (path: string, hunk: number, line: number): string => `${path}\0${hunk}:${line}`;

/** The hits grouped by line, so each rendered row reads its own in one lookup. */
export function matchesByLine(matches: readonly DiffMatch[]): ReadonlyMap<string, readonly DiffMatch[]> {
  const byLine = new Map<string, DiffMatch[]>();
  for (const match of matches) {
    const key = lineKey(match.path, match.hunk, match.line);
    byLine.set(key, [...(byLine.get(key) ?? []), match]);
  }
  return byLine;
}

/** A line and its position in its hunk (the key its hits and callouts hang on). */
export interface SplitCell {
  readonly line: DiffLineData;
  readonly at: number;
}

/** One side-by-side row; a side with nothing to show is null and draws as a hatched gap. */
export interface SplitRow {
  readonly left: SplitCell | null;
  readonly right: SplitCell | null;
}

/** Pairs a hunk's lines side by side: context on both sides, each run of removals lined up with the additions that follow it. */
export function pairSplitLines(lines: readonly DiffLineData[]): readonly SplitRow[] {
  const rows: SplitRow[] = [];
  let at = 0;
  while (at < lines.length) {
    const line = lines[at]!;
    if (line.kind === 'context') {
      rows.push({ left: { line, at }, right: { line, at } });
      at += 1;
      continue;
    }
    const dels: SplitCell[] = [];
    const adds: SplitCell[] = [];
    for (; at < lines.length && lines[at]!.kind === 'del'; at += 1) dels.push({ line: lines[at]!, at });
    for (; at < lines.length && lines[at]!.kind === 'add'; at += 1) adds.push({ line: lines[at]!, at });
    for (let i = 0; i < Math.max(dels.length, adds.length); i += 1) rows.push({ left: dels[i] ?? null, right: adds[i] ?? null });
  }
  return rows;
}
