// Pure-TS cross-module duplicate logic detector over scanned source files (zero external binaries).
import { createHash } from 'node:crypto';
import { lstatSync, readFileSync } from 'node:fs';
import { resolve, sep } from 'node:path';
import { isReservedPath, isTestOrFixturePath } from '../guardrails/paths';

export interface CapturedSourceFile {
  readonly path: string;
  readonly role?: string;
  readonly sourceText?: string;
}

export interface DuplicateBlockFinding {
  readonly id: string;
  readonly lines: number;
  readonly left: { readonly file: string; readonly line: number; readonly endLine: number; readonly moduleId: string };
  readonly right: { readonly file: string; readonly line: number; readonly endLine: number; readonly moduleId: string };
  readonly snippet: string;
}

export interface DuplicateDetectionResult {
  readonly items: readonly DuplicateBlockFinding[];
  readonly total: number;
}

const WINDOW_LINES = 6;
const MIN_CHARS_PER_WINDOW = 180;
const MAX_DUPLICATES = 40;
const MAX_FILES_PER_HASH = 4;
const MAX_FILE_BYTES = 512_000;

const GENERATED_PATH = /(^|\/)(dist|build|vendor|generated|migrations|stories)(\/|$)|\.d\.[a-z0-9]+$/i;

function isSkippedDuplicatePath(path: string): boolean {
  return isReservedPath(path) || isTestOrFixturePath(path) || GENERATED_PATH.test(path);
}

function normalizeLine(line: string): string {
  const trimmed = line.replace(/\/\/.*$/, '').trim();
  if (!trimmed || trimmed.startsWith('import ') || trimmed.startsWith('export type ') || trimmed.startsWith('*') || trimmed.startsWith('/*')) {
    return '';
  }
  return trimmed.replace(/\s+/g, ' ');
}

function isBoilerplateWindow(lines: readonly string[]): boolean {
  const meaningful = lines.filter((l) => l.length > 6 && !/^[{}()[\],;]+$/.test(l));
  if (meaningful.length < 5) return true;
  const joined = meaningful.join('\n');
  if (joined.length < MIN_CHARS_PER_WINDOW) return true;
  const uniqueTokens = new Set(joined.match(/[a-zA-Z_][a-zA-Z0-9_]{2,}/g) ?? []);
  return uniqueTokens.size < 7;
}

function moduleOfFile(file: string, fileModules: Readonly<Record<string, string>>): string {
  return fileModules[file] ?? file.split('/').slice(0, 3).join('/');
}

interface Occur {
  readonly file: string;
  readonly moduleId: string;
  readonly line: number;
  readonly endLine: number;
  readonly snippet: string;
}

function indexFileWindows(
  file: CapturedSourceFile,
  moduleId: string,
  buckets: Map<string, Occur[]>,
): void {
  const rawLines = (file.sourceText ?? '').split(/\r?\n/);
  const normLines: { readonly lineNo: number; readonly norm: string; readonly raw: string }[] = [];
  for (let i = 0; i < rawLines.length; i++) {
    const norm = normalizeLine(rawLines[i] ?? '');
    if (norm) normLines.push({ lineNo: i + 1, norm, raw: rawLines[i] ?? '' });
  }
  if (normLines.length < WINDOW_LINES) return;

  for (let i = 0; i <= normLines.length - WINDOW_LINES; i += 1) {
    const slice = normLines.slice(i, i + WINDOW_LINES);
    const norms = slice.map((s) => s.norm);
    if (isBoilerplateWindow(norms)) continue;
    const hash = createHash('sha1').update(norms.join('\n')).digest('hex').slice(0, 16);
    const list = buckets.get(hash) ?? [];
    if (list.length >= MAX_FILES_PER_HASH || list.some((o) => o.file === file.path)) continue;
    const first = slice[0]!;
    const last = slice[slice.length - 1]!;
    list.push({
      file: file.path,
      moduleId,
      line: first.lineNo,
      endLine: last.lineNo,
      snippet: rawLines.slice(first.lineNo - 1, Math.min(last.lineNo, first.lineNo + 7)).join('\n').slice(0, 600),
    });
    buckets.set(hash, list);
  }
}

function readSourceText(file: CapturedSourceFile, snapshotRoot: string | null): string | null {
  if (file.sourceText) return file.sourceText;
  if (!snapshotRoot || !file.path || file.path.startsWith('/')) return null;
  try {
    const full = resolve(snapshotRoot, file.path);
    if (full !== snapshotRoot && !full.startsWith(snapshotRoot + sep)) return null;
    const st = lstatSync(full);
    if (!st.isFile() || st.isSymbolicLink() || st.size > MAX_FILE_BYTES) return null;
    return readFileSync(full, 'utf8');
  } catch {
    return null;
  }
}

/**
 * Finds meaningful duplicated code blocks across *different* modules using normalized line windows.
 * Reports both the capped preview list (up to 40) and the exact total count so truncation is never silent.
 */
export function detectCrossModuleDuplicates(
  files: readonly CapturedSourceFile[],
  fileModules: Readonly<Record<string, string>>,
  snapshotDir?: string,
): DuplicateDetectionResult {
  const buckets = new Map<string, Occur[]>();
  const snapshotRoot = snapshotDir ? resolve(snapshotDir) : null;
  for (const file of files) {
    if (file.role === 'test' || file.role === 'generated' || isSkippedDuplicatePath(file.path)) continue;
    const sourceText = readSourceText(file, snapshotRoot);
    if (!sourceText) continue;
    indexFileWindows({ ...file, sourceText }, moduleOfFile(file.path, fileModules), buckets);
  }

  const out: DuplicateBlockFinding[] = [];
  const seenPairs = new Set<string>();
  let total = 0;
  for (const [hash, list] of buckets.entries()) {
    if (list.length < 2) continue;
    const left = list[0]!;
    const right = list.find((o) => o.moduleId !== left.moduleId);
    if (!right) continue;
    const pairKey = [left.file, right.file].sort().join('\0');
    if (seenPairs.has(pairKey)) continue;
    seenPairs.add(pairKey);
    total += 1;
    if (out.length < MAX_DUPLICATES) {
      out.push({
        id: `DUP-${hash}`,
        lines: Math.max(WINDOW_LINES, left.endLine - left.line + 1),
        left: { file: left.file, line: left.line, endLine: left.endLine, moduleId: left.moduleId },
        right: { file: right.file, line: right.line, endLine: right.endLine, moduleId: right.moduleId },
        snippet: left.snippet,
      });
    }
  }
  return { items: out, total };
}
