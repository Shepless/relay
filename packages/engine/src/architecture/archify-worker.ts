// Off-main-thread static architecture scanner & layout compiler worker (never blocks engine event loop).
import type { SubsystemOwner } from '@relay-v3/contract';
import { execFileSync } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import { parentPort, workerData } from 'node:worker_threads';
import {
  buildGraph,
  evaluateGraph,
  extractFacts,
  loadConfig,
} from 'archify-repository/archify/modules/code-analysis/lib/analysis.mjs';
import type { CallIndexFunction, CallIndexImport, RawCallIndex } from './archify-callgraph';
import type { ArchifyIrDocument, CompiledArchitectureLayout } from './archify-compile';
import { detectCrossModuleDuplicates, type CapturedSourceFile } from './archify-duplicates';
import {
  detectGuardrailBoundaryViolations,
  type RawArchifyFindings,
  type RawArchifyGraph,
  type RawArchifyScan,
} from './archify-findings';
import { compileArchitectureIr } from './archify-layout-compiler';
import { clipText, isNoisePath } from './archify-normalize';
import { buildLayoutIr, collectOverviewDrilldownScopeIds } from './archify-pure';
import { resolveWorkspaceImports } from './archify-workspaces';
import { forEachFilePiece } from './archify-pieces';
import { groupByFolder, languageOf, mergeLanguageMaps, READS_IMPORTS, type LanguageMap } from './archify-languages';

const COMMIT_SHA_RE = /^[a-f0-9]{40}(?:[a-f0-9]{24})?$/i;
const SKIP_DIRS = new Set(['.git', 'node_modules', 'dist', 'build', 'vendor', 'coverage', '.next', '.turbo', 'target', 'out', '__pycache__']);

export type WorkerScanRequest = {
  readonly mode?: 'scan';
  readonly repoDir: string;
  readonly commitSha: string | null;
  readonly owners?: readonly SubsystemOwner[];
};

type WorkerLayoutRequest = {
  readonly mode: 'layout';
  readonly ir: ArchifyIrDocument;
};

type WorkerRequest = WorkerScanRequest | WorkerLayoutRequest;

export interface WorkerScanResponse {
  readonly ok: true;
  readonly scan: RawArchifyScan;
  readonly precompiledLayouts: Readonly<Record<string, CompiledArchitectureLayout>>;
}

export interface WorkerLayoutResponse {
  readonly ok: true;
  readonly layout: CompiledArchitectureLayout;
}

export interface WorkerErrorResponse {
  readonly ok: false;
  readonly error: string;
}

function parseImportRow(imp: Record<string, unknown>): CallIndexImport | null {
  if (!imp.resolved || typeof imp.from !== 'string' || typeof imp.to !== 'string') return null;
  const syms = Array.isArray(imp.symbols)
    ? imp.symbols.filter((s): s is string => typeof s === 'string').slice(0, 12)
    : [];
  return {
    from: imp.from,
    to: imp.to,
    line: typeof imp.line === 'number' ? imp.line : 1,
    ...(syms.length ? { symbols: syms } : {}),
  };
}

function parseFunctionRow(fn: Record<string, unknown>): CallIndexFunction | null {
  if (typeof fn.file !== 'string' || typeof fn.line !== 'number') return null;
  const name = typeof fn.qualname === 'string' && fn.qualname ? fn.qualname : typeof fn.name === 'string' ? fn.name : '';
  if (!name) return null;
  return { file: fn.file, name, line: fn.line, endLine: typeof fn.endLine === 'number' ? fn.endLine : fn.line };
}

function buildCompactCallIndex(facts: Record<string, unknown>): RawCallIndex {
  const rawImports = Array.isArray(facts.imports) ? (facts.imports as Record<string, unknown>[]) : [];
  const rawFns = Array.isArray(facts.functions) ? (facts.functions as Record<string, unknown>[]) : [];
  return {
    imports: rawImports.map(parseImportRow).filter((r): r is CallIndexImport => r !== null),
    functions: rawFns.map(parseFunctionRow).filter((r): r is CallIndexFunction => r !== null),
  };
}

/** Materializes an immutable pinned Git commit into a clean temp folder so scans never read uncommitted edits. */
function exportPinnedCommit(repoDir: string, commitSha: string): { readonly root: string; readonly cleanup: () => void } {
  const staging = mkdtempSync(join(tmpdir(), 'relay-arch-scan-'));
  const treeDir = join(staging, 'tree');
  const gitFailed = join(staging, 'git-failed');
  try {
    mkdirSync(treeDir, { recursive: true });
    // Git's archive is unpacked as it streams, never written to disk. A pipe reports only `tar`'s exit, so git's is marked.
    execFileSync('sh', ['-c', '{ git -C "$1" archive --format=tar "$2" || : > "$3"; } | tar -xf - -C "$4"', 'sh', repoDir, commitSha, gitFailed, treeDir], {
      stdio: ['ignore', 'ignore', 'pipe'],
    });
    if (existsSync(gitFailed)) throw new Error(`git archive could not export commit ${commitSha}`);
    return {
      root: treeDir,
      cleanup: () => rmSync(staging, { recursive: true, force: true }),
    };
  } catch (error) {
    rmSync(staging, { recursive: true, force: true });
    throw error;
  }
}

function readDirSafe(dir: string) {
  try {
    return readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
}

/** Every source file outside tests, fixtures and scripts, or all of them when a repository holds nothing else. */
function collectSourceFiles(scanRoot: string): string[] {
  const found: string[] = [];
  const walk = (dir: string, relPrefix: string) => {
    for (const entry of readDirSafe(dir)) {
      if (entry.isSymbolicLink()) continue;
      const rel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        if (!SKIP_DIRS.has(entry.name) && !entry.name.startsWith('.')) walk(join(dir, entry.name), rel);
      } else if (entry.isFile() && languageOf(rel)) {
        found.push(rel);
      }
    }
  };
  walk(scanRoot, '');
  const production = found.filter((file) => !isNoisePath(file));
  return production.length ? production : found;
}

/** The real file at `relPath` inside the snapshot, never one a symlink or `..` leads out to. */
function snapshotPath(scanRoot: string, relPath: string): string | null {
  try {
    const root = resolve(scanRoot);
    const full = resolve(root, relPath);
    if (full !== root && !full.startsWith(root + sep)) return null;
    return lstatSync(full).isFile() ? full : null;
  } catch {
    return null;
  }
}

/** A whole project file (`package.json`, `tsconfig.json`) for import resolution. */
function readSnapshotFile(scanRoot: string, relPath: string): string | null {
  const full = snapshotPath(scanRoot, relPath);
  try {
    return full === null ? null : readFileSync(full, 'utf8');
  } catch {
    return null;
  }
}

function countLines(scanRoot: string, relPath: string): number {
  const full = snapshotPath(scanRoot, relPath);
  let lines = 0;
  if (full !== null) forEachFilePiece(full, (text, firstLine) => { lines = firstLine + text.split('\n').length - 1; });
  return lines;
}

function precompileTopLevelLayouts(
  scan: RawArchifyScan,
  owners: readonly SubsystemOwner[],
): Record<string, CompiledArchitectureLayout> {
  const layouts: Record<string, CompiledArchitectureLayout> = {};
  layouts[''] = compileArchitectureIr(buildLayoutIr(scan, owners, null, null));
  for (const scopeId of collectOverviewDrilldownScopeIds(scan, owners)) {
    layouts[scopeId] = compileArchitectureIr(buildLayoutIr(scan, owners, scopeId, null));
  }
  return layouts;
}

/** Runs the code analysis for one language. Throws when its tools or project file are missing. */
export function analyzeLanguage(scanRoot: string, language: string): LanguageMap {
  const cfg = loadConfig();
  const extracted = extractFacts(scanRoot, { language, config: cfg }).facts;
  const facts = language === 'ts'
    ? resolveWorkspaceImports(extracted, (path) => readSnapshotFile(scanRoot, path))
    : extracted;
  const graph = buildGraph(facts, cfg);
  const findings = evaluateGraph(graph, cfg, facts, { root: scanRoot }) as unknown as RawArchifyFindings;
  return {
    language,
    graph: graph as unknown as RawArchifyGraph,
    diagnostics: findings.diagnostics,
    files: Array.isArray(facts.files) ? (facts.files as CapturedSourceFile[]) : [],
    callIndex: buildCompactCallIndex(facts),
  };
}

/** Maps every language in the repository: with its dependencies where they can be read, and by folder where they cannot. */
function mapRepository(scanRoot: string, sourceFiles: readonly string[]) {
  const byLanguage = new Map<string, string[]>();
  for (const file of sourceFiles) {
    const language = languageOf(file)!;
    byLanguage.set(language, [...(byLanguage.get(language) ?? []), file]);
  }
  const maps: LanguageMap[] = [];
  const unread: { language: string; files: number; reason: string }[] = [];
  const folderOnly: string[] = [];
  for (const [language, files] of [...byLanguage].sort((a, b) => b[1].length - a[1].length || a[0].localeCompare(b[0]))) {
    let reason = 'Relay cannot read the imports of this language yet.';
    let missing = files;
    if (READS_IMPORTS.has(language)) {
      try {
        const map = analyzeLanguage(scanRoot, language);
        const read = new Set(map.files.map((file) => file.path));
        maps.push(map);
        // Declaration files hold no code of their own.
        missing = files.filter((file) => !read.has(file) && !file.endsWith('.d.ts'));
        reason = 'These files are outside the project that was analyzed.';
      } catch (error) {
        reason = clipText(error instanceof Error ? error.message : String(error), 300);
      }
    }
    if (!missing.length) continue;
    for (const file of missing) folderOnly.push(file);
    unread.push({ language, files: missing.length, reason });
  }
  const folders = groupByFolder(folderOnly, (file) => countLines(scanRoot, file));
  return { ...mergeLanguageMaps(maps, folders), languages: maps.map((map) => map.language), unread, folderOnly };
}

export function runArchifyStaticScan(req: WorkerScanRequest): WorkerScanResponse {
  const started = Date.now();
  const owners = req.owners ?? [];
  const pinnedSha = req.commitSha && COMMIT_SHA_RE.test(req.commitSha) ? req.commitSha : null;
  const exported = pinnedSha ? exportPinnedCommit(req.repoDir, pinnedSha) : null;
  const scanRoot = exported ? exported.root : req.repoDir;

  try {
    const sourceFiles = collectSourceFiles(scanRoot);
    if (!sourceFiles.length) throw new Error('No source files were found to map in this repository.');
    const { graph, diagnostics, files, callIndex, languages, unread, folderOnly } = mapRepository(scanRoot, sourceFiles);
    const allFiles: CapturedSourceFile[] = [...files, ...folderOnly.map((path) => ({ path }))];
    const duplicates = detectCrossModuleDuplicates(allFiles, graph.fileModules ?? {}, scanRoot);
    const boundaryViolations = detectGuardrailBoundaryViolations(
      sourceFiles,
      (rel, visit) => {
        const full = snapshotPath(scanRoot, rel);
        if (full !== null) forEachFilePiece(full, visit);
      },
      owners,
    );

    const scan: RawArchifyScan = {
      commitSha: pinnedSha,
      scannedAt: Date.now(),
      scanMs: Math.max(1, Date.now() - started),
      language: languages.join(', ') || null,
      filesCount: allFiles.length,
      omittedFiles: folderOnly.length,
      unreadLanguages: unread,
      moduleGraph: graph,
      findings: { diagnostics },
      duplicates: duplicates.items,
      duplicatesTotal: duplicates.total,
      boundaryViolations,
      callIndex,
    };
    const precompiledLayouts = precompileTopLevelLayouts(scan, owners);
    return { ok: true, scan, precompiledLayouts };
  } finally {
    exported?.cleanup();
  }
}

function handleRequest(req: WorkerRequest): WorkerScanResponse | WorkerLayoutResponse | WorkerErrorResponse {
  try {
    if (req.mode === 'layout') {
      return { ok: true, layout: compileArchitectureIr(req.ir) };
    }
    return runArchifyStaticScan(req);
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}

if (parentPort) {
  if (workerData) {
    parentPort.postMessage(handleRequest(workerData as WorkerRequest));
  } else {
    parentPort.on('message', (req: WorkerRequest | null) => {
      if (!req) {
        parentPort?.postMessage(null);
        return;
      }
      parentPort?.postMessage(handleRequest(req));
    });
  }
}
