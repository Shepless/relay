// Pinned, secret-screened full-file chunking, barrel detection, and function-body extraction for Stage-2 AI & Explainer passes.
import type { CallGraphIndex } from './archify-callgraph';
import { isNoisePath, overviewBucket, type RawArchifyScan } from './archify-pure';
import type { PinnedSourceReader } from './archify-source';

const SINGLE_FILE_SLICE_LINES = 450;
const DEFAULT_CHUNK_BYTES = 90_000;

interface FileChunkSection {
  readonly file: string;
  readonly startLine: number;
  readonly endLine: number;
  readonly totalLines: number;
  readonly content: string;
}

/** True when a file only re-exports symbols from other modules (barrel `index.ts`), so it shouldn't trigger mixed-responsibility warnings. */
export async function isPureBarrelFile(reader: PinnedSourceReader, relPath: string): Promise<boolean> {
  if (!/(^|\/)index\.[cm]?[jt]sx?$/i.test(relPath)) return false;
  const lines = await reader.readLines(relPath, false);
  if (!lines) return false;
  let exportLines = 0;
  for (const raw of lines) {
    const line = raw.replace(/\/\/.*$/, '').trim();
    if (!line || line.startsWith('/*') || line.startsWith('*') || line.endsWith('*/')) continue;
    if (/^(export|import)\b/.test(line) || /^[{}(),;\w\s,*]+from\s+['"]/.test(line) || /^[\w\s,*]+,?$/.test(line)) {
      if (line.startsWith('export')) exportLines += 1;
      continue;
    }
    return false;
  }
  return exportLines > 0;
}

function formatNumberedSlice(lines: readonly string[], startIdx: number, endIdx: number): string {
  return lines.slice(startIdx, endIdx).map((l, i) => `${startIdx + i + 1}: ${l}`).join('\n');
}

/** Reads a complete secret-screened numbered source file from the pinned scan snapshot (or null if excluded/secret). */
export async function readFullNumberedFile(reader: PinnedSourceReader, relPath: string): Promise<string | null> {
  const lines = await reader.readLines(relPath, true);
  if (!lines || lines.length === 0) return null;
  return `### ${relPath} (${lines.length} lines)\n${formatNumberedSlice(lines, 0, lines.length)}`;
}

async function readFullFileSlices(reader: PinnedSourceReader, relPath: string, maxBytes: number): Promise<FileChunkSection[] | null> {
  const lines = await reader.readLines(relPath, true);
  if (!lines) return null;
  const totalLines = lines.length;
  const headerBytes = Buffer.byteLength(`### ${relPath} (lines ${totalLines}-${totalLines} of ${totalLines})\n`, 'utf8');
  const out: FileChunkSection[] = [];
  // A slice ends at its line or byte limit, whichever comes first, so a large file stays prompt-sized.
  for (let start = 0, end = 0; start < totalLines; start = end) {
    let bytes = headerBytes;
    while (end < totalLines && end - start < SINGLE_FILE_SLICE_LINES) {
      bytes += Buffer.byteLength(`${end + 1}: ${lines[end]!}\n`, 'utf8');
      if (bytes > maxBytes) break;
      end += 1;
    }
    if (end === start) return null; // one line no prompt can hold
    const body = formatNumberedSlice(lines, start, end);
    const header = totalLines > end - start
      ? `### ${relPath} (lines ${start + 1}-${end} of ${totalLines})\n`
      : `### ${relPath} (${totalLines} lines)\n`;
    out.push({ file: relPath, startLine: start + 1, endLine: end, totalLines, content: `${header}${body}` });
  }
  return out;
}

export interface PackedFiles {
  readonly chunks: readonly string[];
  /** Files left out because they hold a secret, are not text, or are too large to read. */
  readonly omitted: readonly string[];
}

/** Packs complete secret-screened file slices into chunks of at most `maxChunkBytes` UTF-8 bytes, and names every file it could not include. */
export async function packFullFileChunks(
  reader: PinnedSourceReader,
  files: readonly string[],
  maxChunkBytes = DEFAULT_CHUNK_BYTES,
): Promise<PackedFiles> {
  const sections: FileChunkSection[] = [];
  const omitted: string[] = [];
  const seen = new Set<string>();
  for (const file of files) {
    if (!file || seen.has(file) || isNoisePath(file)) continue;
    seen.add(file);
    const slices = await readFullFileSlices(reader, file, maxChunkBytes);
    if (slices) sections.push(...slices);
    else omitted.push(file);
  }

  const chunks: string[] = [];
  let current: string[] = [];
  let size = 0;
  for (const sec of sections) {
    const len = Buffer.byteLength(sec.content, 'utf8') + 2;
    if (current.length > 0 && size + len > maxChunkBytes) {
      chunks.push(current.join('\n\n'));
      current = [];
      size = 0;
    }
    current.push(sec.content);
    size += len;
  }
  if (current.length > 0) chunks.push(current.join('\n\n'));
  return { chunks, omitted };
}

/** Reads the complete enclosing function body when known in Stage-1's AST index, or a generous 100-line window around `line`. */
export async function readEnclosingFunctionBody(
  reader: PinnedSourceReader,
  relPath: string,
  line: number,
  callIndex: CallGraphIndex,
): Promise<string> {
  const lines = await reader.readLines(relPath, true);
  if (!lines || lines.length === 0) return '';
  const fns = callIndex.functionsByFile.get(relPath) ?? [];
  const enclosing = fns
    .filter((fn) => fn.line <= line && fn.endLine >= line)
    .sort((a, b) => (a.endLine - a.line) - (b.endLine - b.line))[0];

  const startIdx = enclosing
    ? Math.max(0, enclosing.line - 3)
    : Math.max(0, line > 15 ? line - 15 : 0);
  const endIdx = enclosing
    ? Math.min(lines.length, Math.max(enclosing.endLine + 2, startIdx + 20), startIdx + 220)
    : Math.min(lines.length, startIdx + 100);
  return formatNumberedSlice(lines, startIdx, endIdx).slice(0, 12_000);
}

function isServiceWorkerOrConfig(file: string): boolean {
  return /(^|\/)(sw|service-worker|vite\.config|vitest\.config|eslint\.config)\.[cm]?[jt]sx?$/i.test(file);
}

/** Picks the best representative file for summarizing a module (preferring `src/` code over root service workers/configs). */
export function pickPrimaryModuleEntry(
  mod: RawArchifyScan['moduleGraph']['modules'][number],
  allModFiles: readonly string[],
): string | null {
  const candidates = [...new Set([...(mod.entry ?? []), ...allModFiles])].filter((f) => !isNoisePath(f));
  const preferred = candidates.find((f) => f.includes('/src/') && !isServiceWorkerOrConfig(f));
  if (preferred) return preferred;
  const nonConfig = candidates.find((f) => !isServiceWorkerOrConfig(f));
  return nonConfig ?? candidates[0] ?? null;
}

/** Reads up to 90 numbered lines of a module's primary entry file for Phase-1 summarization. */
export async function readModuleEntryPreview(reader: PinnedSourceReader, relPath: string): Promise<string> {
  const lines = await reader.readLines(relPath, true);
  if (!lines || lines.length === 0) return '';
  const end = Math.min(lines.length, 90);
  return formatNumberedSlice(lines, 0, end).slice(0, 4_500);
}

/** Expands declared owner path prefixes into real production files from Stage 1's file index. */
export function expandOwnerPathsToFiles(
  ownerPaths: readonly string[],
  scan: RawArchifyScan,
): string[] {
  if (ownerPaths.length === 0) return [];
  const norm = ownerPaths.map((p) => p.replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '')).filter(Boolean);
  const files = Object.keys(scan.moduleGraph.fileModules ?? {});
  const out: string[] = [];
  for (const f of files) {
    if (isNoisePath(f)) continue;
    const clean = f.replace(/\\/g, '/').replace(/^\.\//, '');
    if (norm.some((prefix) => clean === prefix || clean.startsWith(`${prefix}/`))) {
      out.push(f);
    }
  }
  return out.sort();
}

/** The map boxes a concern may name: every top-level area of the scan, largest first. */
export function buildBoxCatalog(scan: RawArchifyScan): { readonly ids: ReadonlySet<string>; readonly text: string } {
  const files = new Map<string, number>();
  for (const mod of scan.moduleGraph.modules) {
    if (isNoisePath(mod.path)) continue;
    const { id } = overviewBucket(mod.path);
    files.set(id, (files.get(id) ?? 0) + mod.files);
  }
  const entries = [...files].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  return {
    ids: new Set(entries.map(([id]) => id)),
    text: entries.map(([id, count]) => `- ${id} (${count} files)`).join('\n'),
  };
}
