// Pure-TS cross-module duplicate logic detector over scanned source files (zero external binaries).
import { createHash } from 'node:crypto';
import { lstatSync } from 'node:fs';
import { resolve, sep } from 'node:path';
import { isReservedPath, isTestOrFixturePath } from '../guardrails/paths';
import { forEachFilePiece } from './archify-pieces';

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
const SNIPPET_LINES = 8;
const SNIPPET_CHARS = 600;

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

interface NormLine {
  readonly lineNo: number;
  readonly norm: string;
  /** This line and the raw ones after it, for a snippet that starts here. */
  readonly context: string[];
}

/** Slides a window of code lines over one file fed to it in pieces, so no file is ever held whole. */
function fileWindows(path: string, moduleId: string, buckets: Map<string, Occur[]>) {
  const window: NormLine[] = [];

  function indexWindow(): void {
    const norms = window.map((s) => s.norm);
    if (isBoilerplateWindow(norms)) return;
    const hash = createHash('sha1').update(norms.join('\n')).digest('hex').slice(0, 16);
    const list = buckets.get(hash) ?? [];
    if (list.length >= MAX_FILES_PER_HASH || list.some((o) => o.file === path)) return;
    const first = window[0]!;
    const last = window[window.length - 1]!;
    list.push({
      file: path,
      moduleId,
      line: first.lineNo,
      endLine: last.lineNo,
      snippet: first.context.slice(0, last.lineNo - first.lineNo + 1).join('\n').slice(0, SNIPPET_CHARS),
    });
    buckets.set(hash, list);
  }

  // A window is indexed once the line after it is seen, so its snippet has every raw line it needs.
  let pending = false;
  const flush = () => {
    if (pending) indexWindow();
    pending = false;
  };
  return {
    add(text: string, firstLine: number): void {
      const rawLines = text.split(/\r?\n/);
      for (let i = 0; i < rawLines.length; i++) {
        const raw = (rawLines[i] ?? '').slice(0, SNIPPET_CHARS);
        const norm = normalizeLine(rawLines[i] ?? '');
        // A blank or skipped line still belongs to the snippets before it.
        for (const kept of window) if (kept.context.length < SNIPPET_LINES) kept.context.push(raw);
        if (!norm) continue;
        flush();
        window.push({ lineNo: firstLine + i, norm, context: [raw] });
        if (window.length > WINDOW_LINES) window.shift();
        pending = window.length === WINDOW_LINES;
      }
    },
    end: flush,
  };
}

function eachSourcePiece(file: CapturedSourceFile, snapshotRoot: string | null, visit: (text: string, firstLine: number) => void): void {
  if (file.sourceText) return visit(file.sourceText, 1);
  if (!snapshotRoot || !file.path || file.path.startsWith('/')) return;
  try {
    const full = resolve(snapshotRoot, file.path);
    if (full !== snapshotRoot && !full.startsWith(snapshotRoot + sep)) return;
    if (lstatSync(full).isFile()) forEachFilePiece(full, visit);
  } catch {
    // A listed file that cannot be read has no windows to compare.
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
    const windows = fileWindows(file.path, moduleOfFile(file.path, fileModules), buckets);
    eachSourcePiece(file, snapshotRoot, windows.add);
    windows.end();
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
