import * as fs from 'node:fs';
import * as path from 'node:path';
import type { FileChange } from '../../shared/contracts/changes';
import { globMatches } from '../../shared/refresh';

/**
 * The file size rule, for any project and any language: a file may have at most 400 lines, a test file 700. A file
 * already over its limit is listed in the project's `.relay-sizes.json` (`over`, with its line count) and may only
 * shrink. Pure: it reads the files it is given, and asks git nothing (growth comes from the slice's own diff).
 */

export const SIZES_FILE = '.relay-sizes.json';
export const LIMIT = 400;
export const TEST_LIMIT = 700;

export interface SizeRules {
  /** Globs never judged: the defaults, then the project's own. */
  skip: string[];
  /** The files already over their limit, with the line count each may not grow past. */
  over: Record<string, number>;
}

/** Generated, vendored, lock, binary-like and data files: never judged. */
export const DEFAULT_SKIP = [
  '**/node_modules/**', '**/vendor/**', '**/third_party/**', '**/dist/**', '**/build/**', '**/out/**', '**/target/**', '**/generated/**',
  '**/*.generated.*', '**/*.gen.*', '**/*.min.*', '**/*.map', '**/*.snap', '**/*.lock', '**/*.lockb',
  '**/package-lock.json', '**/pnpm-lock.yaml', '**/go.sum',
  '**/*.json', '**/*.jsonl', '**/*.csv', '**/*.tsv', '**/*.svg',
];

function parsed(text: string | undefined): { skip?: unknown; over?: unknown } {
  try {
    const value: unknown = text ? JSON.parse(text) : {};
    return value && typeof value === 'object' && !Array.isArray(value) ? (value as { skip?: unknown; over?: unknown }) : {};
  } catch {
    return {};
  }
}

/**
 * The rules: `skip` from the project folder's own list (a builder cannot loosen it in its copy), `over` from the slice's
 * copy (a file it shrank needs no edit; one it found over the limit is listed there).
 */
export function sizeRules(mainText: string | undefined, copyText: string | undefined): SizeRules {
  const skip = parsed(mainText).skip;
  const over = parsed(copyText).over;
  return {
    skip: [...DEFAULT_SKIP, ...(Array.isArray(skip) ? skip.filter((glob): glob is string => typeof glob === 'string') : [])],
    over: Object.fromEntries(Object.entries(over && typeof over === 'object' ? over : {}).filter((entry): entry is [string, number] => typeof entry[1] === 'number')),
  };
}

/** A test file: its name or a folder it is in says test or spec. */
export const isTestFile = (file: string): boolean => /(^|[/._-])(tests?|testing|specs?|__tests__)([/._-]|$)/i.test(file.replace(/\\/g, '/'));

export const limitOf = (file: string): number => (isTestFile(file) ? TEST_LIMIT : LIMIT);

export const skipped = (file: string, rules: Pick<SizeRules, 'skip'>): boolean => rules.skip.some((glob) => globMatches(glob, file));

/** Lines, as `wc -l` counts them: newline characters. */
export function lineCount(content: Buffer): number {
  let lines = 0;
  for (let at = content.indexOf(10); at !== -1; at = content.indexOf(10, at + 1)) {
    lines++;
  }
  return lines;
}

/** A NUL byte in its first 8 KB. */
export const isBinary = (content: Buffer): boolean => content.subarray(0, 8192).includes(0);

/** A file's content, or undefined when it cannot be read as a file. */
export function contentOf(cwd: string, file: string): Buffer | undefined {
  try {
    return fs.readFileSync(path.join(cwd, file));
  } catch {
    return undefined;
  }
}

/** What is wrong with the sizes of the files a slice touched, one line each ("file size: P has N lines …"); empty when nothing is. */
export function oversized(input: { cwd: string; files: readonly FileChange[]; rules: SizeRules }): string[] {
  const { cwd, files, rules } = input;
  const said: string[] = [];
  for (const change of files) {
    const file = change.path.replace(/\\/g, '/');
    if (change.status === 'deleted' || change.added === null || change.removed === null || skipped(file, rules)) {
      continue;
    }
    const content = contentOf(cwd, file);
    if (!content || isBinary(content)) {
      continue;
    }
    const now = lineCount(content);
    const cap = limitOf(file);
    if (now <= cap) {
      continue;
    }
    const was = change.status === 'added' ? 0 : now - change.added + change.removed;
    const listed = rules.over[file];
    if (was <= cap) {
      said.push(`file size: ${file} has ${now} lines (limit ${cap}): split it`);
    } else if (now > was) {
      said.push(`file size: ${file} has ${now} lines (limit ${cap}) and was already over the limit at ${was}: it may only shrink, so split it`);
    } else if (listed === undefined || listed < now) {
      said.push(`file size: ${file} has ${now} lines (limit ${cap}) and was already over the limit, but ${SIZES_FILE} does not list it at that size: add "${file}": ${now} to its "over" list`);
    }
  }
  return said;
}

/** The rule, in the one sentence a builder's brief gives. */
export function sizeBrief(rules: Pick<SizeRules, 'over'>): string {
  const listed = Object.keys(rules.over).length;
  return `Keep every file you leave at ${LIMIT} lines or fewer (${TEST_LIMIT} for a test file), or Relay sends it back like a failed test${listed ? `; a file already over the limit (listed in ${SIZES_FILE}) may only shrink` : ''}.`;
}

/** The rules of a slice: `skip` from the project folder's `.relay-sizes.json`, `over` from its copy's (`sizeRules`). */
export function rulesOf(project: string, copy: string): SizeRules {
  const text = (folder: string) => contentOf(folder, SIZES_FILE)?.toString('utf8');
  return sizeRules(text(project), text(copy));
}
