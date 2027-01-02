// Turns what `git diff` prints (`--numstat -z` and `--name-status -z` of a range, then the `--unified=3` patch of just the files
// worth showing) into the structured files `git.diff` answers, within the byte and line bounds the caller names. Pure: it runs no
// git and reads no file.
import type { RpcOutput } from '@relay-v3/contract';

export type DiffFile = RpcOutput<'git.diff'>['files'][number];
type DiffHunk = DiffFile['hunks'][number];
type DiffLine = DiffHunk['lines'][number];
type Status = DiffFile['status'];

/** What one answer may hold: each file's patch, and all files' together. */
export interface DiffBudget {
  readonly maxFileBytes: number;
  readonly maxFileLines: number;
  readonly maxTotalBytes: number;
}

interface Counted {
  readonly additions: number;
  readonly deletions: number;
  readonly binary: boolean;
}

interface Change extends Counted {
  readonly path: string;
  readonly oldPath: string | null;
  readonly status: Status;
}

/** Spends a budget file by file, in order: the first file that does not fit is cut, and so is any later one that would overrun the total. */
export class BudgetSpender {
  private spent = 0;

  constructor(private readonly budget: DiffBudget) {}

  /** The reason a patch of `bytes` and `lines` is left out, or null when it is kept (and spent). */
  admit(bytes: number, lines: number): DiffFile['truncatedReason'] {
    if (bytes > this.budget.maxFileBytes || lines > this.budget.maxFileLines) return 'file_too_large';
    if (this.spent + bytes > this.budget.maxTotalBytes) return 'diff_budget_exceeded';
    this.spent += bytes;
    return null;
  }
}

const NO_COUNTS: Counted = { additions: 0, deletions: 0, binary: false };
const STATUS: Readonly<Record<string, Status>> = { A: 'added', D: 'deleted', R: 'renamed' };
const COUNTS = /^(\d+|-)\t(\d+|-)\t(.*)$/s;
const HUNK = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;
const MARKER: Readonly<Record<string, DiffLine['kind']>> = { ' ': 'context', '+': 'add', '-': 'del' };

/** `seen` plus one numstat entry's counts (`-` for a binary file): a typechange may be counted twice under one path. */
const addCounts = (seen: Counted, added: string, deleted: string): Counted => ({
  additions: seen.additions + (added === '-' ? 0 : Number(added)), deletions: seen.deletions + (deleted === '-' ? 0 : Number(deleted)), binary: seen.binary || added === '-',
});

/** `--numstat -z`: each file's counts by its (new) path; a rename is `a\td\t\0old\0new\0`, a binary file counts `-`. */
function readNumstat(output: string): Map<string, Counted> {
  const counts = new Map<string, Counted>();
  const tokens = output.split('\0');
  for (let at = 0; at < tokens.length; at += 1) {
    const found = COUNTS.exec(tokens[at] ?? '');
    if (!found) continue;
    const [, added = '', deleted = '', inline = ''] = found;
    const path = inline === '' ? (at += 2, tokens[at] ?? '') : inline;
    counts.set(path, addCounts(counts.get(path) ?? NO_COUNTS, added, deleted));
  }
  return counts;
}

/** `--name-status -z` joined with the counts: `M\0path\0`, `R087\0old\0new\0` (a copy `C…` names two paths too, but shows as modified). */
function readChanges(nameStatus: string, counts: ReadonlyMap<string, Counted>): Change[] {
  const tokens = nameStatus.split('\0');
  const changes: Change[] = [];
  for (let at = 0; at < tokens.length - 1; at += 1) {
    const code = tokens[at] ?? '';
    if (code === '') continue;
    const status = STATUS[code[0] ?? ''] ?? 'modified';
    const paths = status === 'renamed' || code.startsWith('C') ? 2 : 1;
    const path = tokens[at + paths] ?? '';
    changes.push({ path, oldPath: status === 'renamed' ? (tokens[at + 1] ?? '') : null, status, ...(counts.get(path) ?? NO_COUNTS) });
    at += paths;
  }
  return changes;
}

interface OpenHunk extends DiffHunk { lines: DiffLine[] }

const hunkAt = (start: RegExpExecArray, header: string): OpenHunk => {
  const [, oldStart = '0', oldLines = '1', newStart = '0', newLines = '1'] = start;
  return { header, oldStart: Number(oldStart), oldLines: Number(oldLines), newStart: Number(newStart), newLines: Number(newLines), lines: [] };
};

/** The hunks of one file's patch text (everything after its `diff --git` line); line numbers follow each hunk's header, and `\ No newline` markers add no line. */
function readHunks(patch: string): DiffHunk[] {
  const hunks: OpenHunk[] = [];
  let oldLine = 0;
  let newLine = 0;
  for (const text of patch.split('\n')) {
    const start = HUNK.exec(text);
    const open = hunks[hunks.length - 1];
    if (start) {
      const hunk = hunkAt(start, text);
      hunks.push(hunk);
      [oldLine, newLine] = [hunk.oldStart, hunk.newStart];
      continue;
    }
    const kind = MARKER[text[0] ?? ''];
    // Before the first `@@` are only headers (`--- a/x`); inside a hunk every line carries its marker, so none can be mistaken for one.
    if (kind === undefined || open === undefined) continue;
    open.lines.push({ kind, oldLine: kind === 'add' ? null : oldLine, newLine: kind === 'del' ? null : newLine, text: text.slice(1) });
    if (kind !== 'add') oldLine += 1;
    if (kind !== 'del') newLine += 1;
  }
  return hunks;
}

const lineCount = (text: string): number => text.split('\n').length - 1;

const ESCAPES: Readonly<Record<string, number>> = { a: 7, b: 8, t: 9, n: 10, v: 11, f: 12, r: 13, '"': 34, '\\': 92 };

/** A path git printed C-quoted (`"b/ta\tb\"x"`, octal `\303` for raw bytes), as the bytes it names. */
function unquote(quoted: string): string {
  const raw = Buffer.from(quoted.slice(1, quoted.lastIndexOf('"')), 'utf8');
  const out: number[] = [];
  for (let at = 0; at < raw.length; at += 1) {
    const byte = raw[at] as number;
    const next = raw[at + 1] ?? 0;
    if (byte !== 0x5c) {
      out.push(byte);
    } else if (next >= 0x30 && next <= 0x37) {
      out.push(parseInt(raw.subarray(at + 1, at + 4).toString(), 8));
      at += 3;
    } else {
      out.push(ESCAPES[String.fromCharCode(next)] ?? next);
      at += 1;
    }
  }
  return Buffer.from(out).toString('utf8');
}

/** A `--- a/x` / `+++ b/x` header's path (git adds a tab after one with a space), or null for `/dev/null`. */
function headerPath(text: string, prefix: string): string | null {
  const bare = text.endsWith('\t') ? text.slice(0, -1) : text;
  if (bare === '/dev/null') return null;
  const name = bare.startsWith('"') ? unquote(bare) : bare;
  return name.startsWith(prefix) ? name.slice(prefix.length) : name;
}

/**
 * Each file's patch blocks by its (new) path, read from its `---`/`+++` headers: unlike the `diff --git a/x b/y` line they are
 * unambiguous with spaces. A typechange (file ↔ symlink) is two blocks, a deletion and an addition, of the same path.
 */
function blocksByPath(patch: string): Map<string, string[]> {
  const byPath = new Map<string, string[]>();
  // A patch's files are separated by their `diff --git` line, which no hunk line can start with.
  for (const block of patch.split(/^(?=diff --git )/m)) {
    let from: string | null = null;
    let to: string | null = null;
    for (const line of block.split('\n')) {
      if (line.startsWith('@@')) break;
      if (line.startsWith('--- ')) from = headerPath(line.slice(4), 'a/');
      else if (line.startsWith('+++ ')) to = headerPath(line.slice(4), 'b/');
    }
    const path = to ?? from;
    if (path !== null) byPath.set(path, [...(byPath.get(path) ?? []), block]);
  }
  return byPath;
}

/** A file entry with its metadata and (when `reason` is null) its hunks. */
const fileOf = (change: Change, hunks: DiffHunk[], reason: DiffFile['truncatedReason']): DiffFile =>
  ({ ...change, truncated: reason !== null, truncatedReason: reason, slices: [], hunks: reason === null ? hunks : [] });

const hasLines = (change: Change): boolean => !change.binary && change.additions + change.deletions > 0;

/** A file listed without asking git for its patch: it carries no hunks, and says so when it has lines to show. */
export const unpatchedFile = (change: Change): DiffFile => fileOf(change, [], hasLines(change) ? 'diff_budget_exceeded' : null);

/** Part of one file's diff: its hunks, and the line the next page starts at when more follow. */
export interface Page {
  readonly hunks: DiffHunk[];
  readonly nextLine?: number;
}

/** How much one page holds; it always holds at least one line. */
export interface PageSize {
  readonly maxLines: number;
  readonly maxBytes: number;
}

export const pagedFile = (change: Change, { hunks, nextLine }: Page): DiffFile =>
  ({ ...fileOf(change, hunks, null), ...(nextLine === undefined ? {} : { nextLine }) });

/** Keeps the lines from `startLine` on that fit one page. */
function pageFill(startLine: number, size: PageSize) {
  let row = 0;
  let taken = 0;
  let bytes = 0;
  let nextLine: number | undefined;
  return {
    /** Counts one line, and says whether it belongs to this page. */
    take(text: string): boolean {
      row += 1;
      if (row < startLine || nextLine !== undefined) return false;
      const length = Buffer.byteLength(text) + 1;
      if (taken > 0 && (taken >= size.maxLines || bytes + length > size.maxBytes)) {
        nextLine = row;
        return false;
      }
      taken += 1;
      bytes += length;
      return true;
    },
    get total() { return row; },
    get bytes() { return bytes; },
    get nextLine() { return nextLine; },
  };
}

/**
 * One page of `path`'s hunks, from a patch fed line by line, so that a patch of any size costs one page of memory. Lines are
 * numbered from 1 across the file's hunks; `push` answers false once the page is full and the rest need not be read.
 */
export function patchPage(path: string, startLine: number, size: PageSize) {
  const fill = pageFill(startLine, size);
  const hunks: OpenHunk[] = [];
  let open: OpenHunk | undefined;
  let from: string | null = null;
  let to: string | null = null;
  let oldLine = 0;
  let newLine = 0;
  const header = (text: string): void => {
    if (text.startsWith('diff --git ')) [open, from, to] = [undefined, null, null];
    else if (open === undefined && text.startsWith('--- ')) from = headerPath(text.slice(4), 'a/');
    else if (open === undefined && text.startsWith('+++ ')) to = headerPath(text.slice(4), 'b/');
  };
  const keep = (hunk: OpenHunk, kind: DiffLine['kind'], text: string): void => {
    if (fill.take(text)) {
      if (hunks[hunks.length - 1] !== hunk) hunks.push(hunk);
      hunk.lines.push({ kind, oldLine: kind === 'add' ? null : oldLine, newLine: kind === 'del' ? null : newLine, text: text.slice(1) });
    }
    if (kind !== 'add') oldLine += 1;
    if (kind !== 'del') newLine += 1;
  };
  return {
    push(text: string): boolean {
      const start = HUNK.exec(text);
      if (start) {
        open = hunkAt(start, text);
        [oldLine, newLine] = [open.oldStart, open.newStart];
        return true;
      }
      const kind = MARKER[text[0] ?? ''];
      // No `diff --git` line carries a marker, so one always reaches `header`.
      if (kind === undefined || open === undefined) {
        header(text);
        return true;
      }
      if ((to ?? from) === path) keep(open, kind, text);
      return fill.nextLine === undefined;
    },
    result: (): Page => ({ hunks, ...(fill.nextLine === undefined ? {} : { nextLine: fill.nextLine }) }),
  };
}

/** The lines of a byte stream, without their newlines; a final newline ends the last line rather than starting another. */
export async function* textLines(chunks: AsyncIterable<Buffer> | Iterable<Buffer>): AsyncGenerator<string> {
  let tail: Buffer[] = [];
  for await (const chunk of chunks) {
    let start = 0;
    for (let end = chunk.indexOf(10); end >= 0; end = chunk.indexOf(10, start)) {
      const last = chunk.subarray(start, end);
      yield (tail.length === 0 ? last : Buffer.concat([...tail, last])).toString('utf8');
      tail = [];
      start = end + 1;
    }
    if (start < chunk.length) tail.push(Buffer.from(chunk.subarray(start)));
  }
  if (tail.length > 0) yield Buffer.concat(tail).toString('utf8');
}

/** A file is told binary by a NUL in its first bytes, as git does. */
const BINARY_SAMPLE = 8192;

/** A whole file's lines: how many it has, the page of them from `startLine`, and no content for a binary file. */
export interface TextPage {
  readonly binary: boolean;
  readonly total: number;
  readonly bytes: number;
  readonly lines: readonly string[];
  readonly nextLine?: number;
}

export async function textPage(chunks: AsyncIterable<Buffer> | Iterable<Buffer>, startLine: number, size: PageSize): Promise<TextPage> {
  const fill = pageFill(startLine, size);
  const lines: string[] = [];
  let binary = false;
  // Told before lines are split, so that a large binary file without newlines is never held whole.
  async function* sampled() {
    let seen = 0;
    for await (const chunk of chunks) {
      if (seen < BINARY_SAMPLE && chunk.subarray(0, BINARY_SAMPLE - seen).includes(0)) {
        binary = true;
        return;
      }
      seen += chunk.length;
      yield chunk;
    }
  }
  for await (const line of textLines(sampled())) if (fill.take(line)) lines.push(line);
  if (binary) return { binary, total: 0, bytes: 0, lines: [] };
  return { binary, total: fill.total, bytes: fill.bytes, lines, ...(fill.nextLine === undefined ? {} : { nextLine: fill.nextLine }) };
}

/** Every file of one `git diff` range, from its `--numstat -z` and `--name-status -z`, in git's order, with the range's totals. */
export function listChanges(output: { numstat: string; nameStatus: string }): { changes: Change[]; additions: number; deletions: number } {
  const changes = readChanges(output.nameStatus, readNumstat(output.numstat));
  return {
    changes,
    additions: changes.reduce((sum, change) => sum + change.additions, 0),
    deletions: changes.reduce((sum, change) => sum + change.deletions, 0),
  };
}

/** Whether a change has lines to show that could fit `maxFileLines`, and so is worth asking git for its patch. */
export const wantsPatch = (change: Change, maxFileLines: number): boolean => {
  const lines = change.additions + change.deletions;
  return !change.binary && lines > 0 && lines <= maxFileLines;
};

/**
 * `changes` as files, each given the hunks of its own blocks in `patch` (matched by path, so files missing from the patch, as
 * those not worth one, cost nothing). A file whose patch (or line count) is over the budget keeps its path, status and counts but
 * no hunks, `truncated`; so does any file after the total budget is used up; a binary file has none.
 */
export function parseDiff(changes: readonly Change[], patch: string, spender: BudgetSpender): DiffFile[] {
  const blocks = blocksByPath(patch);
  return changes.map((change) => {
    // No lines to show (binary, an empty or renamed-only file): nothing to spend.
    if (change.binary || change.additions + change.deletions === 0) return fileOf(change, [], null);
    const own = blocks.get(change.path) ?? [];
    const bytes = own.reduce((sum, block) => sum + Buffer.byteLength(block), 0);
    const lines = own.reduce((sum, block) => sum + lineCount(block), 0);
    const reason = spender.admit(bytes, Math.max(lines, change.additions + change.deletions));
    return fileOf(change, reason === null ? own.flatMap(readHunks) : [], reason);
  });
}

/**
 * A file read as text (one git does not track yet, or an unchanged one), shown as wholly added. Among many files (`spender`
 * given) it keeps its hunks only when it fits whole; read alone, it answers the page asked for.
 */
export function addedFile(path: string, text: TextPage, startLine: number, spender: BudgetSpender | null): DiffFile {
  const change: Change = { path, oldPath: null, status: 'added', additions: text.total, deletions: 0, binary: text.binary };
  if (text.binary) return fileOf(change, [], null);
  const reason = spender === null ? null : text.nextLine === undefined ? spender.admit(text.bytes, text.total) : 'file_too_large';
  const hunks: DiffHunk[] = text.lines.length === 0 ? [] : [{
    header: `@@ -0,0 +1${text.total === 1 ? '' : `,${text.total}`} @@`, oldStart: 0, oldLines: 0, newStart: 1, newLines: text.total,
    lines: text.lines.map((line, at) => ({ kind: 'add', oldLine: null, newLine: startLine + at, text: line })),
  }];
  if (reason !== null) return fileOf(change, [], reason);
  return pagedFile(change, { hunks, ...(text.nextLine === undefined ? {} : { nextLine: text.nextLine }) });
}
