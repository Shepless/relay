// Zero-token polyglot codebase architecture scanner.
// Discovers top-level parts, reads static line counts / control-flow complexity / local imports, runs one bounded
// `git log` pass for edit counts and co-change groups, correlates project.db repair runs (`failedBuilds`), detects
// circular imports via Tarjan SCC, and checks Living Docs (`records/docs/*.md`) for freshness.
// All user-facing labels stay in plain human English.
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { basename, extname, join, posix, relative } from 'node:path';
import type { SqlConnection } from '@relay-v3/storage';
import { loadLivingDocs } from '../files/docs';
import { runGit } from '../git/git';

export type ArchitectureTone = 'calm' | 'watch' | 'trouble';

export type ArchitectureFindingKind =
  | 'too_much_in_one_file'
  | 'hard_to_change_safely'
  | 'split_across_files'
  | 'mixed_responsibilities'
  | 'circular_imports'
  | 'outdated_doc';

export interface ArchitectureFileMetric {
  readonly path: string;
  readonly name: string;
  readonly partId: string;
  readonly folder: string;
  readonly lines: number;
  readonly complexity: number;
  readonly edits: number;
  readonly failedBuilds: number;
  readonly imports: readonly string[];
  readonly importedByCount: number;
  readonly tone: ArchitectureTone;
  readonly subtitle: string;
}

export interface ArchitecturePart {
  readonly id: string;
  readonly name: string;
  readonly path: string;
  readonly fileCount: number;
  readonly totalLines: number;
  readonly troubleCount: number;
  readonly watchCount: number;
  readonly tone: ArchitectureTone;
  readonly statusLabel: string;
  readonly summary: string;
  readonly topFiles: readonly ArchitectureFileMetric[];
}

export interface ArchitectureLink {
  readonly from: string;
  readonly to: string;
  readonly count: number;
  readonly busy: boolean;
}

export interface ArchitectureCoChangeGroup {
  readonly primaryFile: string;
  readonly files: readonly string[];
  readonly sharedCommits: number;
  readonly totalCommits: number;
  readonly affinity: number;
  readonly label: string;
  readonly detail: string;
}

export interface ArchitectureOutdatedDoc {
  readonly path: string;
  readonly title: string;
  readonly reason: string;
  readonly detail: string;
  readonly daysOld: number;
}

export interface ArchitectureBentoTile {
  readonly id: string;
  readonly kind: 'file' | 'group';
  readonly partId: string;
  readonly label: string;
  readonly subtitle: string;
  readonly weight: number;
  readonly tone: ArchitectureTone;
  readonly path: string;
  readonly linkedFiles: readonly string[];
  readonly edits: number;
  readonly failedBuilds: number;
}

export interface ArchitectureFinding {
  readonly key: string;
  readonly kind: ArchitectureFindingKind;
  readonly label: string;
  readonly severity: 'trouble' | 'watch' | 'info';
  readonly subject: string;
  readonly path: string;
  readonly partId: string | null;
  readonly why: string;
  readonly stats: string;
  readonly linkedFiles: readonly string[];
  readonly actionLabel: 'Fix with Lead' | 'Update with Lead';
}

export interface ArchitectureScanOptions {
  readonly repoDir: string;
  readonly recordsDir?: string;
  readonly conn?: SqlConnection;
  readonly windowDays?: number;
  readonly maxFiles?: number;
  readonly maxCommits?: number;
  readonly nowMs?: number;
  readonly signal?: AbortSignal;
}

export interface ArchitectureScanSnapshot {
  readonly commitSha: string | null;
  readonly windowDays: number;
  readonly scannedAt: number;
  readonly fileCount: number;
  readonly healthPct: number;
  readonly watchPct: number;
  readonly troublePct: number;
  readonly troubleCount: number;
  readonly watchCount: number;
  readonly cycleCount: number;
  readonly cycles: readonly (readonly string[])[];
  readonly outdatedDocCount: number;
  readonly outdatedDocs: readonly ArchitectureOutdatedDoc[];
  readonly parts: readonly ArchitecturePart[];
  readonly links: readonly ArchitectureLink[];
  readonly files: readonly ArchitectureFileMetric[];
  readonly coChangeGroups: readonly ArchitectureCoChangeGroup[];
  readonly tiles: readonly ArchitectureBentoTile[];
  readonly findings: readonly ArchitectureFinding[];
  readonly changedFiles: number;
}

const DEFAULT_WINDOW_DAYS = 30;
const DEFAULT_MAX_FILES = 1500;
const DEFAULT_MAX_COMMITS = 300;
const MAX_FILE_BYTES = 512 * 1024;
const MAX_COMMIT_FILES_FOR_COCHANGE = 30;
const COCHANGE_MIN_COMMITS = 5;
const COCHANGE_MIN_AFFINITY = 0.75;
const MS_PER_DAY = 86_400_000;
const COMMIT_MARKER = '__RELAY_COMMIT__';

const SOURCE_EXTENSIONS = new Set([
  '.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs',
  '.py', '.go', '.rs', '.java',
]);
const JS_EXTENSIONS = ['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs'];
const IGNORED_DIRS = new Set([
  'node_modules', '.git', 'dist', 'build', 'out', 'target', '.next', '.turbo',
  'coverage', '__pycache__', '.venv', 'venv', 'vendor', '.relay-v3', 'fixtures',
]);
const MONOREPO_ROOTS = ['packages', 'apps', 'services'] as const;

const KNOWN_PART_NAMES: Readonly<Record<string, string>> = {
  web: 'Web App',
  server: 'Host Server',
  engine: 'Project Engine',
  storage: 'Database & Files',
  contract: 'Shared Types',
  core: 'Core',
  api: 'API Server',
  cli: 'Command Line',
};

const KNOWN_PART_SUMMARIES: Readonly<Record<string, string>> = {
  web: 'Screens, live updates & previews',
  server: 'Sign-in, AI accounts & web sockets',
  engine: 'Builds slices, runs tests & chats',
  storage: 'SQLite tables & saved project files',
  contract: 'Data shapes shared by every part',
};

const toPosix = (p: string): string => p.replaceAll('\\', '/');

function isIgnoredSourceFile(name: string): boolean {
  if (name.endsWith('.d.ts') || name.endsWith('.min.js')) return true;
  if (/\.(?:test|spec|generated)\.[^.]+$/.test(name)) return true;
  return /_test\.(?:go|py)$/.test(name) || /^test_.*\.py$/.test(name) || /Test\.java$/.test(name);
}

function collectSourceFiles(repoDir: string, maxFiles: number): string[] {
  const results: string[] = [];
  const stack: string[] = [repoDir];
  while (stack.length > 0 && results.length < maxFiles) {
    const dir = stack.pop();
    if (!dir) break;
    const entries = safeReadDir(dir);
    for (const entry of entries) {
      if (results.length >= maxFiles) break;
      if (entry.isDirectory()) {
        if (!IGNORED_DIRS.has(entry.name)) stack.push(join(dir, entry.name));
        continue;
      }
      if (entry.isFile() && isSupportedSource(entry.name)) {
        results.push(toPosix(relative(repoDir, join(dir, entry.name))));
      }
    }
  }
  return results.sort();
}

function safeReadDir(dir: string) {
  try {
    return readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
  } catch {
    return [];
  }
}

function isSupportedSource(name: string): boolean {
  return SOURCE_EXTENSIONS.has(extname(name)) && !isIgnoredSourceFile(name);
}

interface DiscoveredPart {
  readonly id: string;
  readonly path: string; // POSIX relative dir, or '.'
  readonly name: string;
  readonly packageName: string | null;
}

function humanizePartName(id: string): string {
  const known = KNOWN_PART_NAMES[id.toLowerCase()];
  if (known) return known;
  return id.split(/[-_]+/).filter(Boolean).map((word) => word[0] ? word[0].toUpperCase() + word.slice(1) : word).join(' ') || 'App';
}

function readPackageName(dir: string): string | null {
  const pkgPath = join(dir, 'package.json');
  if (!existsSync(pkgPath)) return null;
  try {
    const parsed = JSON.parse(readFileSync(pkgPath, 'utf8')) as { name?: unknown };
    return typeof parsed.name === 'string' && parsed.name.trim() ? parsed.name.trim() : null;
  } catch {
    return null;
  }
}

function discoverMonorepoParts(repoDir: string, files: readonly string[]): DiscoveredPart[] {
  const dirs = new Set<string>();
  for (const file of files) {
    const segs = file.split('/');
    if (segs.length >= 3 && (MONOREPO_ROOTS as readonly string[]).includes(segs[0] ?? '')) {
      dirs.add(`${segs[0]}/${segs[1]}`);
    }
  }
  return [...dirs].sort().map((partPath) => {
    const id = posix.basename(partPath);
    return { id, path: partPath, name: humanizePartName(id), packageName: readPackageName(join(repoDir, partPath)) };
  });
}

function discoverSrcParts(files: readonly string[]): DiscoveredPart[] | null {
  const srcDirs = new Set<string>();
  let hasRootSrcFile = false;
  for (const file of files) {
    const segs = file.split('/');
    if (segs[0] !== 'src') continue;
    if (segs.length >= 3) srcDirs.add(`src/${segs[1]}`);
    else hasRootSrcFile = true;
  }
  if (srcDirs.size === 0 && !hasRootSrcFile) return null;
  const parts: DiscoveredPart[] = [...srcDirs].sort().map((partPath) => {
    const id = posix.basename(partPath);
    return { id, path: partPath, name: humanizePartName(id), packageName: null };
  });
  if (hasRootSrcFile) {
    const rootId = srcDirs.size === 0 ? 'src' : parts.some((p) => p.id === 'core') ? 'root' : 'core';
    parts.unshift({ id: rootId, path: 'src', name: srcDirs.size > 0 ? humanizePartName(rootId) : 'Source', packageName: null });
  }
  return parts;
}

function discoverSinglePackageParts(files: readonly string[]): DiscoveredPart[] {
  const srcParts = discoverSrcParts(files);
  if (srcParts) return srcParts;
  const topDirs = new Set<string>();
  for (const file of files) {
    const segs = file.split('/');
    topDirs.add(segs.length >= 2 ? (segs[0] ?? '.') : '.');
  }
  return [...topDirs].sort().map((partPath) => {
    const id = partPath === '.' ? 'app' : posix.basename(partPath);
    return { id, path: partPath, name: humanizePartName(id), packageName: null };
  });
}

function discoverParts(repoDir: string, files: readonly string[]): DiscoveredPart[] {
  const monorepo = discoverMonorepoParts(repoDir, files);
  if (monorepo.length > 0) return monorepo;
  return discoverSinglePackageParts(files);
}

function assignPart(filePath: string, parts: readonly DiscoveredPart[]): DiscoveredPart {
  // Match longest prefix first so `src/auth/login.ts` picks `src/auth` over `src`.
  const sorted = [...parts].sort((a, b) => b.path.length - a.path.length);
  for (const part of sorted) {
    if (part.path === '.' || filePath.startsWith(`${part.path}/`)) return part;
  }
  return parts[0] ?? { id: 'app', path: '.', name: 'App', packageName: null };
}

function folderInsidePart(filePath: string, partPath: string): string {
  const rel = partPath === '.' ? filePath : filePath.slice(partPath.length + 1);
  const segs = rel.split('/');
  if (segs.length <= 1) return '.';
  return segs[0] === 'src' && segs.length >= 3 ? (segs[1] ?? '.') : (segs[0] ?? '.');
}

function countLines(text: string): number {
  if (text.length === 0) return 0;
  return text.replace(/\r?\n$/, '').split(/\r?\n/).length;
}

const QUOTE_CHARS = new Set(['\'', '"', '`']);

function skipComment(code: string, i: number, isPython: boolean): number | null {
  const ch = code[i] ?? '';
  if (isPython) return ch === '#' ? skipToNewline(code, i) : null;
  if (ch !== '/') return null;
  const peek = code[i + 1] ?? '';
  if (peek === '/') return skipToNewline(code, i);
  if (peek !== '*') return null;
  const end = code.indexOf('*/', i + 2);
  return end === -1 ? code.length : end + 2;
}

function skipCommentOrString(code: string, i: number, isPython: boolean): { next: number; emit: string } | null {
  const commentEnd = skipComment(code, i, isPython);
  if (commentEnd !== null) return { next: commentEnd, emit: '' };
  const ch = code[i] ?? '';
  return QUOTE_CHARS.has(ch) ? { next: skipQuotedString(code, i, ch), emit: '""' } : null;
}

/** Strips line/block comments and string literals so control-flow keywords inside them are not counted. */
function stripCodeNoise(code: string, isPython: boolean): string {
  let out = '';
  let i = 0;
  while (i < code.length) {
    const skipped = skipCommentOrString(code, i, isPython);
    if (skipped) {
      out += skipped.emit;
      i = skipped.next;
      continue;
    }
    out += code[i] ?? '';
    i += 1;
  }
  return out;
}

function skipToNewline(code: string, start: number): number {
  const end = code.indexOf('\n', start);
  return end === -1 ? code.length : end;
}

function skipQuotedString(code: string, start: number, quote: string): number {
  let i = start + 1;
  while (i < code.length) {
    if (code[i] === '\\') {
      i += 2;
      continue;
    }
    if (code[i] === quote) return i + 1;
    i += 1;
  }
  return code.length;
}

function measureComplexity(code: string, ext: string): number {
  const isPython = ext === '.py';
  const cleaned = stripCodeNoise(code, isPython);
  const keywordMatches = cleaned.match(/\b(?:if|else\s+if|elif|for|while|case|catch|except|match|when)\b/g)?.length ?? 0;
  const opMatches = isPython
    ? (cleaned.match(/\b(?:and|or)\b/g)?.length ?? 0)
    : (cleaned.match(/&&|\|\||\?\?|\?(?![.?])/g)?.length ?? 0);
  return 1 + keywordMatches + opMatches;
}

interface ResolverContext {
  readonly repoDir: string;
  readonly fileSet: ReadonlySet<string>;
  readonly javaSuffixMap: ReadonlyMap<string, string>;
  readonly packageEntryMap: ReadonlyMap<string, string>;
  readonly goModuleName: string | null;
  readonly goDirEntryMap: ReadonlyMap<string, string>;
}

function findPartEntry(partPath: string, files: readonly string[]): string | null {
  const candidates = [
    `${partPath}/src/index.ts`, `${partPath}/src/index.tsx`, `${partPath}/src/index.js`,
    `${partPath}/index.ts`, `${partPath}/index.js`, `${partPath}/src/lib.rs`, `${partPath}/src/main.ts`,
  ];
  const fileSet = new Set(files);
  for (const candidate of candidates) {
    if (fileSet.has(candidate)) return candidate;
  }
  return files.find((f) => f.startsWith(`${partPath}/`)) ?? null;
}

function readGoModuleName(repoDir: string): string | null {
  const goMod = join(repoDir, 'go.mod');
  if (!existsSync(goMod)) return null;
  try {
    const match = /^module\s+(\S+)/m.exec(readFileSync(goMod, 'utf8'));
    return match?.[1] ?? null;
  } catch {
    return null;
  }
}

function buildResolverContext(repoDir: string, files: readonly string[], parts: readonly DiscoveredPart[]): ResolverContext {
  const fileSet = new Set(files);
  const javaSuffixMap = new Map<string, string>();
  const goDirEntryMap = new Map<string, string>();
  for (const file of files) {
    if (file.endsWith('.java')) javaSuffixMap.set(file, file);
    if (file.endsWith('.go')) {
      const dir = posix.dirname(file);
      if (!goDirEntryMap.has(dir)) goDirEntryMap.set(dir, file);
    }
  }
  const packageEntryMap = new Map<string, string>();
  for (const part of parts) {
    if (!part.packageName) continue;
    const entry = findPartEntry(part.path, files);
    if (entry) packageEntryMap.set(part.packageName, entry);
  }
  return { repoDir, fileSet, javaSuffixMap, packageEntryMap, goModuleName: readGoModuleName(repoDir), goDirEntryMap };
}

function resolveJsCandidate(base: string, fileSet: ReadonlySet<string>): string | null {
  const normalized = posix.normalize(base);
  if (fileSet.has(normalized)) return normalized;
  const stem = normalized.replace(/\.(?:js|jsx|mjs|cjs)$/, '');
  for (const ext of JS_EXTENSIONS) {
    if (fileSet.has(`${normalized}${ext}`)) return `${normalized}${ext}`;
    if (fileSet.has(`${stem}${ext}`)) return `${stem}${ext}`;
  }
  for (const ext of JS_EXTENSIONS) {
    const idx = `${normalized}/index${ext}`;
    if (fileSet.has(idx)) return idx;
  }
  return null;
}

function extractJsImports(filePath: string, code: string, ctx: ResolverContext): string[] {
  const specs: string[] = [];
  const patterns = [
    /(?:import|export)\s+(?:type\s+)?(?:[\s\S]*?\s+from\s+)?['"]([^'"]+)['"]/g,
    /(?:import|require)\(\s*['"]([^'"]+)['"]\s*\)/g,
  ];
  for (const re of patterns) {
    for (const match of code.matchAll(re)) {
      if (match[1]) specs.push(match[1]);
    }
  }
  const resolved = new Set<string>();
  const dir = posix.dirname(filePath);
  for (const spec of specs) {
    const target = resolveJsSpec(dir, spec, ctx);
    if (target && target !== filePath) resolved.add(target);
  }
  return [...resolved];
}

function resolveJsSpec(dir: string, spec: string, ctx: ResolverContext): string | null {
  if (spec.startsWith('./') || spec.startsWith('../')) {
    return resolveJsCandidate(posix.join(dir, spec), ctx.fileSet);
  }
  const directPkg = ctx.packageEntryMap.get(spec);
  if (directPkg) return directPkg;
  for (const [pkg, entry] of ctx.packageEntryMap) {
    if (spec.startsWith(`${pkg}/`)) return entry;
  }
  return null;
}

function extractPythonImports(filePath: string, code: string, ctx: ResolverContext): string[] {
  const resolved = new Set<string>();
  const dir = posix.dirname(filePath);
  for (const match of code.matchAll(/^\s*from\s+(\.*)([\w.]*)\s+import\s+/gm)) {
    const dots = match[1] ?? '';
    const mod = (match[2] ?? '').replaceAll('.', '/');
    const base = dots.length > 0 ? posix.join(dir, '../'.repeat(dots.length - 1), mod) : mod;
    const hit = resolvePythonCandidate(base, ctx.fileSet);
    if (hit && hit !== filePath) resolved.add(hit);
  }
  for (const match of code.matchAll(/^\s*import\s+([\w.]+)/gm)) {
    const mod = (match[1] ?? '').replaceAll('.', '/');
    const hit = resolvePythonCandidate(mod, ctx.fileSet);
    if (hit && hit !== filePath) resolved.add(hit);
  }
  return [...resolved];
}

function resolvePythonCandidate(base: string, fileSet: ReadonlySet<string>): string | null {
  const clean = posix.normalize(base).replace(/^\.\//, '');
  if (fileSet.has(`${clean}.py`)) return `${clean}.py`;
  if (fileSet.has(`${clean}/__init__.py`)) return `${clean}/__init__.py`;
  return null;
}

function extractGoImports(filePath: string, code: string, ctx: ResolverContext): string[] {
  if (!ctx.goModuleName) return [];
  const specs: string[] = [];
  for (const match of code.matchAll(/^\s*import\s+(?:[\w.]+\s+)?"([^"]+)"/gm)) {
    if (match[1]) specs.push(match[1]);
  }
  for (const block of code.matchAll(/import\s*\(([\s\S]*?)\)/g)) {
    for (const line of (block[1] ?? '').matchAll(/"([^"]+)"/g)) {
      if (line[1]) specs.push(line[1]);
    }
  }
  const prefix = `${ctx.goModuleName}/`;
  const resolved = new Set<string>();
  for (const spec of specs) {
    if (!spec.startsWith(prefix)) continue;
    const hit = ctx.goDirEntryMap.get(spec.slice(prefix.length));
    if (hit && hit !== filePath) resolved.add(hit);
  }
  return [...resolved];
}

function extractRustImports(filePath: string, code: string, ctx: ResolverContext): string[] {
  const resolved = new Set<string>();
  const dir = posix.dirname(filePath);
  for (const match of code.matchAll(/^\s*(?:pub\s+)?mod\s+(\w+)\s*;/gm)) {
    const name = match[1];
    if (!name) continue;
    const hit = resolveRustCandidate(posix.join(dir, name), ctx.fileSet);
    if (hit && hit !== filePath) resolved.add(hit);
  }
  const srcRoot = filePath.includes('/src/') ? `${filePath.split('/src/')[0]}/src` : 'src';
  for (const match of code.matchAll(/\buse\s+crate::([\w:]+)/g)) {
    const segs = (match[1] ?? '').split('::').filter(Boolean);
    const full = resolveRustCandidate(posix.join(srcRoot, ...segs), ctx.fileSet);
    const parent = segs.length > 1 ? resolveRustCandidate(posix.join(srcRoot, ...segs.slice(0, -1)), ctx.fileSet) : null;
    const hit = full ?? parent;
    if (hit && hit !== filePath) resolved.add(hit);
  }
  return [...resolved];
}

function resolveRustCandidate(base: string, fileSet: ReadonlySet<string>): string | null {
  const clean = posix.normalize(base);
  if (fileSet.has(`${clean}.rs`)) return `${clean}.rs`;
  if (fileSet.has(`${clean}/mod.rs`)) return `${clean}/mod.rs`;
  return null;
}

function extractJavaImports(filePath: string, code: string, ctx: ResolverContext): string[] {
  const resolved = new Set<string>();
  for (const match of code.matchAll(/^\s*import\s+(?:static\s+)?([\w.]+)\s*;/gm)) {
    const suffix = `${(match[1] ?? '').replaceAll('.', '/')}.java`;
    for (const candidate of ctx.javaSuffixMap.keys()) {
      if (candidate.endsWith(suffix) && candidate !== filePath) {
        resolved.add(candidate);
        break;
      }
    }
  }
  return [...resolved];
}

function extractImports(filePath: string, code: string, ctx: ResolverContext): string[] {
  const ext = extname(filePath);
  if (JS_EXTENSIONS.includes(ext)) return extractJsImports(filePath, code, ctx);
  if (ext === '.py') return extractPythonImports(filePath, code, ctx);
  if (ext === '.go') return extractGoImports(filePath, code, ctx);
  if (ext === '.rs') return extractRustImports(filePath, code, ctx);
  if (ext === '.java') return extractJavaImports(filePath, code, ctx);
  return [];
}

/** Tarjan strongly connected components: returns every circular import loop (size >= 2), sorted deterministically. */
function findCircularImports(graph: ReadonlyMap<string, readonly string[]>): string[][] {
  let nextIndex = 0;
  const index = new Map<string, number>();
  const lowlink = new Map<string, number>();
  const onStack = new Set<string>();
  const stack: string[] = [];
  const cycles: string[][] = [];

  const popScc = (root: string): void => {
    const scc: string[] = [];
    while (stack.length > 0) {
      const w = stack.pop();
      if (!w) break;
      onStack.delete(w);
      scc.push(w);
      if (w === root) break;
    }
    if (scc.length >= 2) cycles.push(scc.sort());
  };

  const strongConnect = (node: string): void => {
    const nodeIdx = nextIndex++;
    index.set(node, nodeIdx);
    lowlink.set(node, nodeIdx);
    stack.push(node);
    onStack.add(node);

    for (const neighbor of graph.get(node) ?? []) {
      const currentLow = lowlink.get(node) ?? nodeIdx;
      if (!index.has(neighbor)) {
        strongConnect(neighbor);
        lowlink.set(node, Math.min(currentLow, lowlink.get(neighbor) ?? nodeIdx));
      } else if (onStack.has(neighbor)) {
        lowlink.set(node, Math.min(currentLow, index.get(neighbor) ?? nodeIdx));
      }
    }

    if (lowlink.get(node) === nodeIdx) popScc(node);
  };

  for (const node of [...graph.keys()].sort()) {
    if (!index.has(node)) strongConnect(node);
  }
  return cycles.sort((a, b) => (a[0] ?? '').localeCompare(b[0] ?? ''));
}

interface GitHistorySummary {
  readonly commitSha: string | null;
  readonly changedFiles: number;
  readonly editCounts: ReadonlyMap<string, number>;
  readonly lastCommitMs: ReadonlyMap<string, number>;
  readonly coChangeGroups: readonly ArchitectureCoChangeGroup[];
}

function emptyGitHistory(): GitHistorySummary {
  return { commitSha: null, changedFiles: 0, editCounts: new Map(), lastCommitMs: new Map(), coChangeGroups: [] };
}

function parseGitLog(stdout: string, fileSet: ReadonlySet<string>): {
  editCounts: Map<string, number>;
  lastCommitMs: Map<string, number>;
  pairCounts: Map<string, number>;
} {
  const editCounts = new Map<string, number>();
  const lastCommitMs = new Map<string, number>();
  const pairCounts = new Map<string, number>();
  let currentFiles = new Set<string>();
  let currentTs = 0;

  const flush = (): void => {
    if (currentFiles.size === 0) return;
    const files = [...currentFiles].sort();
    for (const file of files) {
      editCounts.set(file, (editCounts.get(file) ?? 0) + 1);
      if (currentTs > (lastCommitMs.get(file) ?? 0)) lastCommitMs.set(file, currentTs);
    }
    if (files.length >= 2 && files.length <= MAX_COMMIT_FILES_FOR_COCHANGE) {
      recordPairs(files, pairCounts);
    }
    currentFiles = new Set();
  };

  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    if (line.startsWith(COMMIT_MARKER)) {
      flush();
      const parts = line.slice(COMMIT_MARKER.length).split('|');
      currentTs = Number(parts[1] ?? 0) * 1000;
      continue;
    }
    const normalized = toPosix(line);
    if (fileSet.has(normalized)) currentFiles.add(normalized);
  }
  flush();
  return { editCounts, lastCommitMs, pairCounts };
}

function recordPairs(sortedFiles: readonly string[], pairCounts: Map<string, number>): void {
  for (let i = 0; i < sortedFiles.length; i += 1) {
    const a = sortedFiles[i];
    if (!a) continue;
    for (let j = i + 1; j < sortedFiles.length; j += 1) {
      const b = sortedFiles[j];
      if (!b) continue;
      const key = `${a}\0${b}`;
      pairCounts.set(key, (pairCounts.get(key) ?? 0) + 1);
    }
  }
}

interface QualifiedPair {
  readonly a: string;
  readonly b: string;
  readonly shared: number;
  readonly total: number;
  readonly affinity: number;
}

function buildCoChangeGroups(
  editCounts: ReadonlyMap<string, number>,
  pairCounts: ReadonlyMap<string, number>,
  lineCounts: ReadonlyMap<string, number>,
): ArchitectureCoChangeGroup[] {
  const qualified: QualifiedPair[] = [];
  const adjacency = new Map<string, Set<string>>();
  for (const [key, shared] of pairCounts) {
    if (shared < COCHANGE_MIN_COMMITS) continue;
    const [a, b] = key.split('\0');
    if (!a || !b) continue;
    const total = Math.max(editCounts.get(a) ?? 0, editCounts.get(b) ?? 0);
    if (total === 0) continue;
    const affinity = shared / total;
    if (affinity < COCHANGE_MIN_AFFINITY) continue;
    qualified.push({ a, b, shared, total, affinity });
    addEdge(adjacency, a, b);
    addEdge(adjacency, b, a);
  }
  return clusterCoChangePairs(adjacency, qualified, editCounts, lineCounts);
}

function addEdge(map: Map<string, Set<string>>, from: string, to: string): void {
  let set = map.get(from);
  if (!set) {
    set = new Set();
    map.set(from, set);
  }
  set.add(to);
}

function clusterCoChangePairs(
  adjacency: ReadonlyMap<string, ReadonlySet<string>>,
  pairs: readonly QualifiedPair[],
  editCounts: ReadonlyMap<string, number>,
  lineCounts: ReadonlyMap<string, number>,
): ArchitectureCoChangeGroup[] {
  const visited = new Set<string>();
  const groups: ArchitectureCoChangeGroup[] = [];
  for (const node of [...adjacency.keys()].sort()) {
    if (visited.has(node)) continue;
    const component = collectComponent(node, adjacency, visited);
    if (component.length < 2) continue;
    groups.push(summarizeCoChangeGroup(component, pairs, editCounts, lineCounts));
  }
  return groups.sort((a, b) => b.sharedCommits - a.sharedCommits || a.primaryFile.localeCompare(b.primaryFile));
}

function collectComponent(
  start: string,
  adjacency: ReadonlyMap<string, ReadonlySet<string>>,
  visited: Set<string>,
): string[] {
  const queue = [start];
  visited.add(start);
  const members: string[] = [];
  while (queue.length > 0) {
    const cur = queue.shift();
    if (!cur) break;
    members.push(cur);
    for (const next of adjacency.get(cur) ?? []) {
      if (!visited.has(next)) {
        visited.add(next);
        queue.push(next);
      }
    }
  }
  return members;
}

function summarizeCoChangeGroup(
  members: readonly string[],
  pairs: readonly QualifiedPair[],
  editCounts: ReadonlyMap<string, number>,
  lineCounts: ReadonlyMap<string, number>,
): ArchitectureCoChangeGroup {
  const memberSet = new Set(members);
  const sortedByWeight = [...members].sort((a, b) =>
    (editCounts.get(b) ?? 0) - (editCounts.get(a) ?? 0)
    || (lineCounts.get(b) ?? 0) - (lineCounts.get(a) ?? 0)
    || a.localeCompare(b),
  );
  const primaryFile = sortedByWeight[0] ?? members[0] ?? '';
  const groupPairs = pairs.filter((p) => memberSet.has(p.a) && memberSet.has(p.b));
  const bestPair = groupPairs.sort((a, b) => b.shared - a.shared || a.affinity - b.affinity)[0];
  const sharedCommits = bestPair?.shared ?? 0;
  const totalCommits = Math.max(editCounts.get(primaryFile) ?? 0, bestPair?.total ?? 0);
  const affinity = totalCommits > 0 ? sharedCommits / totalCommits : 0;
  const otherCount = members.length - 1;
  const label = members.length === 2
    ? `${basename(sortedByWeight[0] ?? '')} + ${basename(sortedByWeight[1] ?? '')}`
    : `${basename(primaryFile)} + ${otherCount} linked files`;
  return {
    primaryFile,
    files: [...members].sort(),
    sharedCommits,
    totalCommits,
    affinity,
    label,
    detail: `Edited together ${sharedCommits} of ${totalCommits} times`,
  };
}

async function readGitHistory(
  repoDir: string,
  fileSet: ReadonlySet<string>,
  lineCounts: ReadonlyMap<string, number>,
  windowDays: number,
  maxCommits: number,
  signal?: AbortSignal,
): Promise<GitHistorySummary> {
  let commitSha: string | null = null;
  try {
    commitSha = (await runGit(repoDir, ['rev-parse', '--verify', 'HEAD'], signal)).trim() || null;
  } catch {
    return emptyGitHistory();
  }
  const [logOut, statusOut] = await Promise.all([
    runGit(repoDir, [
      'log', '--no-merges', '--name-only', `--since=${windowDays}.days`, `--max-count=${maxCommits}`,
      `--pretty=format:${COMMIT_MARKER}%H|%ct`,
    ], signal).catch(() => ''),
    runGit(repoDir, ['status', '--porcelain'], signal).catch(() => ''),
  ]);
  const parsed = parseGitLog(logOut, fileSet);
  const changedFiles = statusOut.split(/\r?\n/).filter((line) => line.trim().length > 0).length;
  const coChangeGroups = buildCoChangeGroups(parsed.editCounts, parsed.pairCounts, lineCounts);
  return { commitSha, changedFiles, editCounts: parsed.editCounts, lastCommitMs: parsed.lastCommitMs, coChangeGroups };
}

/** Correlates project.db slice/dispatch repair runs and failed checks to individual repo file paths. */
function readFailedBuilds(
  conn: SqlConnection | undefined,
  fileSet: ReadonlySet<string>,
  sinceMs: number,
): Map<string, number> {
  const counts = new Map<string, number>();
  if (!conn) return counts;
  const fileEvents = new Map<string, Set<string>>();
  const record = (path: string, eventId: string): void => {
    const normalized = toPosix(path);
    if (!fileSet.has(normalized)) return;
    addEdge(fileEvents, normalized, eventId);
  };

  const directRows = conn.prepare(`
    SELECT fc.path AS path, 'dispatch:' || d.id AS eventId
    FROM file_changes AS fc
    JOIN step_dispatches AS d ON d.id = fc.dispatch_id
    WHERE fc.at >= ? AND (d.required_repair = 1 OR d.step_name LIKE '%repair%' OR d.verdict = 'changes_needed' OR d.outcome = 'failed')
    UNION ALL
    SELECT fc.path AS path, 'check:' || c.id AS eventId
    FROM file_changes AS fc
    JOIN check_runs AS c ON c.dispatch_id = fc.dispatch_id
    WHERE fc.at >= ? AND (c.outcome <> 'passed' OR c.failed > 0)
  `).all(sinceMs, sinceMs) as { path: string; eventId: string }[];
  for (const row of directRows) record(row.path, row.eventId);

  const sliceEvents = readSliceFailureEvents(conn, sinceMs);
  for (const [sliceId, eventIds] of sliceEvents) {
    const paths = readSlicePaths(conn, sliceId);
    for (const path of paths) {
      for (const eventId of eventIds) record(path, eventId);
    }
  }
  for (const [path, events] of fileEvents) counts.set(path, events.size);
  return counts;
}

function readSliceFailureEvents(conn: SqlConnection, sinceMs: number): Map<string, Set<string>> {
  const sliceEvents = new Map<string, Set<string>>();
  const rows = conn.prepare(`
    SELECT r.slice_id AS sliceId, 'dispatch:' || d.id AS eventId
    FROM step_dispatches AS d
    JOIN runs AS r ON r.id = d.run_id
    WHERE r.slice_id IS NOT NULL AND d.created_at >= ?
      AND (d.required_repair = 1 OR d.step_name LIKE '%repair%' OR d.verdict = 'changes_needed' OR d.outcome = 'failed')
    UNION ALL
    SELECT c.slice_id AS sliceId, 'check:' || c.id AS eventId
    FROM check_runs AS c
    WHERE c.slice_id IS NOT NULL AND c.created_at >= ? AND (c.outcome <> 'passed' OR c.failed > 0)
  `).all(sinceMs, sinceMs) as { sliceId: string; eventId: string }[];
  for (const row of rows) addEdge(sliceEvents, row.sliceId, row.eventId);
  return sliceEvents;
}

function readSlicePaths(conn: SqlConnection, sliceId: string): string[] {
  const paths = new Set<string>();
  const changeRows = conn.prepare('SELECT DISTINCT path FROM file_changes WHERE slice_id = ?').all(sliceId) as { path: string }[];
  for (const row of changeRows) paths.add(row.path);
  const landedRow = conn.prepare('SELECT landed_paths_json AS json FROM slices WHERE id = ?').get(sliceId) as { json: string | null } | undefined;
  if (landedRow?.json) {
    try {
      const parsed = JSON.parse(landedRow.json) as unknown;
      if (Array.isArray(parsed)) {
        for (const item of parsed) if (typeof item === 'string') paths.add(item);
      }
    } catch {
      /* ignore malformed legacy JSON */
    }
  }
  return [...paths];
}

function isTroubleFile(lines: number, complexity: number, edits: number, failedBuilds: number): boolean {
  if (failedBuilds >= 2) return true;
  return failedBuilds >= 1 && (complexity >= 25 || lines >= 400 || edits >= 6);
}

function isWatchFile(params: {
  lines: number;
  complexity: number;
  edits: number;
  failedBuilds: number;
  inCoChangeGroup: boolean;
  inCycle: boolean;
}): boolean {
  if (params.inCoChangeGroup || params.inCycle || params.failedBuilds === 1) return true;
  if (params.edits >= 8 && params.complexity >= 20) return true;
  return params.lines >= 600 && params.complexity >= 50 && params.edits >= 4;
}

function classifyTone(params: {
  lines: number;
  complexity: number;
  edits: number;
  failedBuilds: number;
  inCoChangeGroup: boolean;
  inCycle: boolean;
}): ArchitectureTone {
  if (isTroubleFile(params.lines, params.complexity, params.edits, params.failedBuilds)) return 'trouble';
  return isWatchFile(params) ? 'watch' : 'calm';
}

function fileSubtitle(metric: { lines: number; edits: number; failedBuilds: number; tone: ArchitectureTone }): string {
  const parts = [`${metric.lines} lines`];
  if (metric.failedBuilds > 0) {
    parts.push(`${metric.failedBuilds} failed ${metric.failedBuilds === 1 ? 'build' : 'builds'}`);
  } else if (metric.edits >= 4) {
    parts.push(`${metric.edits} edits`);
  } else if (metric.tone === 'calm') {
    parts.push('Stable');
  }
  return parts.join(' · ');
}

function buildLinks(files: readonly ArchitectureFileMetric[], pathToPart: ReadonlyMap<string, string>): ArchitectureLink[] {
  const counts = new Map<string, number>();
  for (const file of files) {
    for (const target of file.imports) {
      const toPart = pathToPart.get(target);
      if (!toPart || toPart === file.partId) continue;
      const key = `${file.partId}\0${toPart}`;
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
  }
  const values = [...counts.values()];
  const avg = values.length > 0 ? values.reduce((a, b) => a + b, 0) / values.length : 0;
  const busyThreshold = values.length > 1 ? Math.max(4, Math.ceil(avg * 1.5)) : 10;
  return [...counts.entries()]
    .map(([key, count]) => {
      const [from = '', to = ''] = key.split('\0');
      return { from, to, count, busy: count >= 10 || count >= busyThreshold };
    })
    .sort((a, b) => b.count - a.count || a.from.localeCompare(b.from) || a.to.localeCompare(b.to));
}

function countMigrationFiles(repoDir: string, scope: 'global' | 'project'): number {
  const dir = join(repoDir, 'packages/storage/src/migrations', scope);
  if (!existsSync(dir)) return 0;
  return safeReadDir(dir).filter((e) => e.isFile() && /^\d{3}_.*\.ts$/.test(e.name) && !e.name.endsWith('.test.ts')).length;
}

function detectMigrationDrift(body: string, repoDir: string): string | null {
  const checks: readonly ['project' | 'global', RegExp][] = [
    ['project', /project\s+001[–-](\d{3})/i],
    ['global', /global\s+001[–-](\d{3})/i],
  ];
  for (const [scope, pattern] of checks) {
    const match = pattern.exec(body);
    if (!match?.[1]) continue;
    const listed = Number(match[1]);
    const actual = countMigrationFiles(repoDir, scope);
    if (actual > listed) {
      return `Lists ${scope} migrations up to ${String(listed).padStart(3, '0')}; the code now has ${String(actual).padStart(3, '0')}.`;
    }
  }
  return null;
}

function detectDocPathDrift(
  body: string,
  docMtimeMs: number,
  fileSet: ReadonlySet<string>,
  lastCommitMs: ReadonlyMap<string, number>,
): string | null {
  const refs = new Set<string>();
  for (const match of body.matchAll(/\b(?:packages|apps|services|src)\/[\w./-]+\.(?:ts|tsx|js|jsx|py|go|rs|java)\b/g)) {
    if (match[0]) refs.add(toPosix(match[0]));
  }
  if (refs.size === 0) return null;
  const missing = [...refs].filter((ref) => !fileSet.has(ref));
  if (missing.length > 0) {
    return `References ${missing.length} ${missing.length === 1 ? 'file' : 'files'} no longer in the code.`;
  }
  const newer = [...refs].filter((ref) => (lastCommitMs.get(ref) ?? 0) > docMtimeMs + MS_PER_DAY);
  if (newer.length > 0) {
    return `Describes ${newer.length} ${newer.length === 1 ? 'file' : 'files'} updated more recently than this doc.`;
  }
  return null;
}

async function detectOutdatedDocs(
  recordsDir: string | undefined,
  repoDir: string,
  fileSet: ReadonlySet<string>,
  lastCommitMs: ReadonlyMap<string, number>,
  nowMs: number,
): Promise<ArchitectureOutdatedDoc[]> {
  if (!recordsDir) return [];
  const docs = await loadLivingDocs(recordsDir);
  const outdated: ArchitectureOutdatedDoc[] = [];
  for (const doc of docs) {
    let mtimeMs = nowMs;
    try {
      mtimeMs = Math.floor(statSync(join(recordsDir, doc.path)).mtimeMs);
    } catch {
      continue;
    }
    const reason = detectMigrationDrift(doc.body, repoDir) ?? detectDocPathDrift(doc.body, mtimeMs, fileSet, lastCommitMs);
    if (!reason) continue;
    const daysOld = Math.max(0, Math.floor((nowMs - mtimeMs) / MS_PER_DAY));
    outdated.push({
      path: doc.path,
      title: doc.title,
      reason,
      detail: daysOld === 0 ? 'updated today' : `updated ${daysOld} ${daysOld === 1 ? 'day' : 'days'} ago`,
      daysOld,
    });
  }
  return outdated.sort((a, b) => b.daysOld - a.daysOld || a.path.localeCompare(b.path));
}

function buildParts(discovered: readonly DiscoveredPart[], files: readonly ArchitectureFileMetric[]): ArchitecturePart[] {
  return discovered.map((part) => {
    const owned = files.filter((f) => f.partId === part.id);
    const totalLines = owned.reduce((sum, f) => sum + f.lines, 0);
    const troubleCount = owned.filter((f) => f.tone === 'trouble').length;
    const watchCount = owned.filter((f) => f.tone === 'watch').length;
    const activeSpots = troubleCount + watchCount;
    const tone: ArchitectureTone = troubleCount > 0 ? 'trouble' : watchCount > 0 ? 'watch' : 'calm';
    const statusLabel = activeSpots === 0 ? 'Clean' : `${activeSpots} trouble ${activeSpots === 1 ? 'spot' : 'spots'}`;
    const topFiles = [...owned]
      .sort((a, b) => toneRank(b.tone) - toneRank(a.tone) || b.lines - a.lines || a.path.localeCompare(b.path))
      .slice(0, 6);
    return {
      id: part.id,
      name: part.name,
      path: part.path,
      fileCount: owned.length,
      totalLines,
      troubleCount,
      watchCount,
      tone,
      statusLabel,
      summary: KNOWN_PART_SUMMARIES[part.id.toLowerCase()] ?? `${owned.length} ${owned.length === 1 ? 'file' : 'files'}`,
      topFiles,
    };
  });
}

const toneRank = (tone: ArchitectureTone): number => (tone === 'trouble' ? 2 : tone === 'watch' ? 1 : 0);

function buildTiles(
  files: readonly ArchitectureFileMetric[],
  groups: readonly ArchitectureCoChangeGroup[],
): ArchitectureBentoTile[] {
  const fileMap = new Map(files.map((f) => [f.path, f]));
  const groupedPaths = new Set(groups.flatMap((g) => g.files));
  const tiles: ArchitectureBentoTile[] = [];

  for (const group of groups) {
    const primary = fileMap.get(group.primaryFile);
    if (!primary) continue;
    const weight = group.files.reduce((sum, p) => sum + (fileMap.get(p)?.lines ?? 0), 0);
    const failedBuilds = group.files.reduce((sum, p) => sum + (fileMap.get(p)?.failedBuilds ?? 0), 0);
    tiles.push({
      id: `group:${group.primaryFile}`,
      kind: 'group',
      partId: primary.partId,
      label: group.label,
      subtitle: group.detail,
      weight,
      tone: failedBuilds >= 2 ? 'trouble' : 'watch',
      path: group.primaryFile,
      linkedFiles: group.files.filter((p) => p !== group.primaryFile),
      edits: group.sharedCommits,
      failedBuilds,
    });
  }

  for (const file of files) {
    if (groupedPaths.has(file.path)) continue;
    tiles.push({
      id: file.path,
      kind: 'file',
      partId: file.partId,
      label: file.name,
      subtitle: file.subtitle,
      weight: Math.max(1, file.lines),
      tone: file.tone,
      path: file.path,
      linkedFiles: [],
      edits: file.edits,
      failedBuilds: file.failedBuilds,
    });
  }

  return tiles.sort((a, b) => toneRank(b.tone) - toneRank(a.tone) || b.weight - a.weight || a.id.localeCompare(b.id));
}

function groupFinding(group: ArchitectureCoChangeGroup, fileMap: ReadonlyMap<string, ArchitectureFileMetric>): ArchitectureFinding {
  return {
    key: `group:${group.files.join(',')}`,
    kind: 'split_across_files',
    label: `Split across ${group.files.length} files`,
    severity: 'watch',
    subject: group.label,
    path: group.primaryFile,
    partId: fileMap.get(group.primaryFile)?.partId ?? null,
    why: `Changes to one of these ${group.files.length} files almost always need edits to the others.`,
    stats: group.detail.toLowerCase(),
    linkedFiles: group.files,
    actionLabel: 'Fix with Lead',
  };
}

function cycleFinding(cycle: readonly string[], fileMap: ReadonlyMap<string, ArchitectureFileMetric>): ArchitectureFinding {
  const first = cycle[0] ?? '';
  return {
    key: `cycle:${cycle.join(',')}`,
    kind: 'circular_imports',
    label: 'Circular imports',
    severity: 'watch',
    subject: `${basename(first)} + ${cycle.length - 1} more`,
    path: first,
    partId: fileMap.get(first)?.partId ?? null,
    why: `These ${cycle.length} files import each other in a loop, making changes harder to isolate.`,
    stats: `${cycle.length} files in loop`,
    linkedFiles: [...cycle],
    actionLabel: 'Fix with Lead',
  };
}

function docFinding(doc: ArchitectureOutdatedDoc): ArchitectureFinding {
  return {
    key: `doc:${doc.path}`,
    kind: 'outdated_doc',
    label: 'Outdated doc',
    severity: 'info',
    subject: doc.path,
    path: doc.path,
    partId: null,
    why: doc.reason,
    stats: doc.detail,
    linkedFiles: [],
    actionLabel: 'Update with Lead',
  };
}

function buildFindings(params: {
  files: readonly ArchitectureFileMetric[];
  groups: readonly ArchitectureCoChangeGroup[];
  cycles: readonly (readonly string[])[];
  outdatedDocs: readonly ArchitectureOutdatedDoc[];
  windowDays: number;
}): ArchitectureFinding[] {
  const fileMap = new Map(params.files.map((f) => [f.path, f]));
  const groupedPaths = new Set(params.groups.flatMap((g) => g.files));
  const findings: ArchitectureFinding[] = [];
  for (const file of params.files) {
    if (groupedPaths.has(file.path) && file.failedBuilds === 0) continue;
    const finding = fileFinding(file, params.windowDays);
    if (finding) findings.push(finding);
  }
  findings.push(...params.groups.map((group) => groupFinding(group, fileMap)));
  findings.push(...params.cycles.map((cycle) => cycleFinding(cycle, fileMap)));
  findings.push(...params.outdatedDocs.map(docFinding));
  const sevRank = (sev: ArchitectureFinding['severity']): number => (sev === 'trouble' ? 2 : sev === 'watch' ? 1 : 0);
  return findings.sort((a, b) => sevRank(b.severity) - sevRank(a.severity) || a.key.localeCompare(b.key));
}

function fileFinding(file: ArchitectureFileMetric, windowDays: number): ArchitectureFinding | null {
  if (file.tone === 'calm') return null;
  if (file.tone === 'trouble' && file.lines >= 600) {
    return {
      key: `file:${file.path}`,
      kind: 'too_much_in_one_file',
      label: 'Too much in one file',
      severity: 'trouble',
      subject: file.name,
      path: file.path,
      partId: file.partId,
      why: 'Several jobs share one large file, so small edits keep breaking builds.',
      stats: file.subtitle,
      linkedFiles: [],
      actionLabel: 'Fix with Lead',
    };
  }
  if (file.tone === 'trouble') {
    return {
      key: `file:${file.path}`,
      kind: 'hard_to_change_safely',
      label: 'Hard to change safely',
      severity: 'trouble',
      subject: file.name,
      path: file.path,
      partId: file.partId,
      why: 'Recent edits in this file failed builds or needed repairs.',
      stats: file.subtitle,
      linkedFiles: [],
      actionLabel: 'Fix with Lead',
    };
  }
  if (file.edits >= 4 || file.complexity >= 20 || file.failedBuilds === 1) {
    const why = file.failedBuilds === 1
      ? 'This file needed a repair after a recent edit.'
      : `Changed ${file.edits} times in ${windowDays} days with several decision branches.`;
    return {
      key: `file:${file.path}`,
      kind: 'mixed_responsibilities',
      label: 'Mixed responsibilities',
      severity: 'watch',
      subject: file.name,
      path: file.path,
      partId: file.partId,
      why,
      stats: file.subtitle,
      linkedFiles: [],
      actionLabel: 'Fix with Lead',
    };
  }
  return null;
}

function readSourceFile(fullPath: string): string | null {
  try {
    const info = statSync(fullPath);
    if (!info.isFile() || info.size > MAX_FILE_BYTES) return null;
    return readFileSync(fullPath, 'utf8');
  } catch {
    return null;
  }
}

function computeHealthPcts(fileCount: number, troubleCount: number, watchCount: number): {
  healthPct: number;
  watchPct: number;
  troublePct: number;
} {
  if (fileCount === 0) return { healthPct: 100, watchPct: 0, troublePct: 0 };
  const troublePct = Math.round((troubleCount / fileCount) * 100);
  const watchPct = Math.round((watchCount / fileCount) * 100);
  const healthPct = Math.max(0, 100 - troublePct - watchPct);
  return { healthPct, watchPct, troublePct };
}

/**
 * Scans a repository using zero LLM tokens: static file metrics, cross-part dependency links, circular imports,
 * bounded git edit churn & co-change groups, optional `project.db` repair correlation, and Living Doc freshness.
 */
export async function scanProjectArchitecture(options: ArchitectureScanOptions): Promise<ArchitectureScanSnapshot> {
  const windowDays = options.windowDays ?? DEFAULT_WINDOW_DAYS;
  const maxFiles = options.maxFiles ?? DEFAULT_MAX_FILES;
  const maxCommits = options.maxCommits ?? DEFAULT_MAX_COMMITS;
  const nowMs = options.nowMs ?? Date.now();
  const sinceMs = nowMs - windowDays * MS_PER_DAY;

  const filePaths = collectSourceFiles(options.repoDir, maxFiles);
  const fileSet = new Set(filePaths);
  const discoveredParts = discoverParts(options.repoDir, filePaths);
  const resolver = buildResolverContext(options.repoDir, filePaths, discoveredParts);

  const lineCounts = new Map<string, number>();
  const complexities = new Map<string, number>();
  const importGraph = new Map<string, string[]>();
  const importedByCounts = new Map<string, number>();

  for (const filePath of filePaths) {
    const content = readSourceFile(join(options.repoDir, filePath));
    if (content === null) continue;
    lineCounts.set(filePath, countLines(content));
    complexities.set(filePath, measureComplexity(content, extname(filePath)));
    const imports = extractImports(filePath, content, resolver);
    importGraph.set(filePath, imports);
    for (const target of imports) {
      importedByCounts.set(target, (importedByCounts.get(target) ?? 0) + 1);
    }
  }

  const cycles = findCircularImports(importGraph);
  const cycleFiles = new Set(cycles.flat());
  const git = await readGitHistory(options.repoDir, fileSet, lineCounts, windowDays, maxCommits, options.signal);
  const coChangeFiles = new Set(git.coChangeGroups.flatMap((g) => g.files));
  const failedBuilds = readFailedBuilds(options.conn, fileSet, sinceMs);
  const outdatedDocs = await detectOutdatedDocs(options.recordsDir, options.repoDir, fileSet, git.lastCommitMs, nowMs);

  const pathToPart = new Map<string, string>();
  const files: ArchitectureFileMetric[] = filePaths.map((filePath) => {
    const part = assignPart(filePath, discoveredParts);
    pathToPart.set(filePath, part.id);
    const lines = lineCounts.get(filePath) ?? 0;
    const complexity = complexities.get(filePath) ?? 1;
    const edits = git.editCounts.get(filePath) ?? 0;
    const builds = failedBuilds.get(filePath) ?? 0;
    const tone = classifyTone({
      lines,
      complexity,
      edits,
      failedBuilds: builds,
      inCoChangeGroup: coChangeFiles.has(filePath),
      inCycle: cycleFiles.has(filePath),
    });
    return {
      path: filePath,
      name: basename(filePath),
      partId: part.id,
      folder: folderInsidePart(filePath, part.path),
      lines,
      complexity,
      edits,
      failedBuilds: builds,
      imports: importGraph.get(filePath) ?? [],
      importedByCount: importedByCounts.get(filePath) ?? 0,
      tone,
      subtitle: fileSubtitle({ lines, edits, failedBuilds: builds, tone }),
    };
  });

  const parts = buildParts(discoveredParts, files);
  const links = buildLinks(files, pathToPart);
  const tiles = buildTiles(files, git.coChangeGroups);
  const findings = buildFindings({ files, groups: git.coChangeGroups, cycles, outdatedDocs, windowDays });
  const troubleCount = files.filter((f) => f.tone === 'trouble').length;
  const watchCount = files.filter((f) => f.tone === 'watch').length;
  const pcts = computeHealthPcts(files.length, troubleCount, watchCount);

  return {
    commitSha: git.commitSha,
    windowDays,
    scannedAt: nowMs,
    fileCount: files.length,
    ...pcts,
    troubleCount,
    watchCount,
    cycleCount: cycles.length,
    cycles,
    outdatedDocCount: outdatedDocs.length,
    outdatedDocs,
    parts,
    links,
    files,
    coChangeGroups: git.coChangeGroups,
    tiles,
    findings,
    changedFiles: git.changedFiles,
  };
}
