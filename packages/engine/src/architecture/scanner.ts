// Zero-token polyglot codebase architecture scanner.
// Discovers workspace parts, delegates 18-language parsing & tsconfig alias resolution to `polyglot.ts`/`tsconfig-paths.ts`,
// runs bounded git history via `git-history.ts`, correlates project.db repair runs, finds circular imports via Tarjan SCC,
// and checks Living Docs (`records/docs/*.md`) for freshness. Only loops and stale docs are findings; everything else is
// supporting detail and review nominations (`candidates.ts`). All user-facing labels stay in plain human English.
import { ARCHITECTURE_SEVERITY_LABELS, architectureKindLabel, type RpcOutput } from '@relay-v3/contract';
import type { SqlConnection } from '@relay-v3/storage';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { readFile, readdir, stat } from 'node:fs/promises';
import { basename, extname, join, relative } from 'node:path';
import { DEFAULT_MAX_FILES, spreadAcrossFolders } from '../guardrails/sampling';
import { digestSource, nominateCandidates, type ArchitectureCandidate, type SourceDigest } from './candidates';
import { analysableCode, countDecisions } from './complexity';
import { detectOutdatedDocs, type ArchitectureOutdatedDoc } from './doc-drift';
import { readGitHistory } from './git-history';
import {
  buildResolverContext, collectDeclarations, discoverParts, extractImports,
  IGNORED_DIRS, isProductSource, isSourceExtension, isSupportedSource, resolveDeferredRefs, testMatcher, type DiscoveredPart,
} from './polyglot';
import { digestStructure, nominateStructure, type StructureDigest } from './structure-candidates';

type ArchView = RpcOutput<'architecture.get'>;
type ArchitectureTone = ArchView['parts'][number]['tone'];
type ArchitectureFileMetric = ArchView['parts'][number]['topFiles'][number];
type ArchitecturePart = Omit<ArchView['parts'][number], 'overview' | 'keyFiles' | 'folderSummaries'>;
type ArchitectureLink = ArchView['links'][number];
type ArchitectureCoChangeGroup = ArchView['coChangeGroups'][number];
type ArchitectureFinding = Omit<ArchView['findings'][number], 'keptAsIs' | 'note'>;

export interface ArchitectureScanOptions {
  readonly repoDir: string; readonly recordsDir?: string; readonly conn?: SqlConnection;
  readonly windowDays?: number; readonly maxFiles?: number; readonly maxCommits?: number;
  readonly nowMs?: number; readonly signal?: AbortSignal;
}

export interface ArchitectureFolderCount {
  readonly partId: string;
  /** `.` holds the files sitting directly in the part. */
  readonly name: string; readonly path: string; readonly fileCount: number;
}

/** What the files read in full weigh and hash to, and how many listed files were not read, by reason. */
interface ArchitectureSourceMetrics {
  /** `bytes` and the SHA-256 `digest` are of the file as stored on disk. */
  readonly files: readonly { readonly path: string; readonly bytes: number; readonly digest: string }[];
  readonly oversized: number;
  /** Listed, then gone or no longer a file when read. */
  readonly vanished: number;
  /** Past the file cap. */
  readonly skipped: number;
}

export interface ArchitectureScanSnapshot {
  readonly scannerVersion: number;
  readonly commitSha: string | null;
  readonly historyUnavailable: boolean;
  readonly hasBuildHistory: boolean;
  readonly truncated: boolean;
  readonly windowDays: number; readonly scannedAt: number; readonly fileCount: number;
  readonly healthPct: number; readonly watchPct: number; readonly troublePct: number;
  readonly troubleCount: number; readonly watchCount: number; readonly cycleCount: number;
  readonly cycles: readonly (readonly string[])[]; readonly outdatedDocCount: number;
  readonly outdatedDocs: readonly ArchitectureOutdatedDoc[]; readonly parts: readonly ArchitecturePart[];
  readonly links: readonly ArchitectureLink[]; readonly files: readonly ArchitectureFileMetric[];
  /** Exact file count of every folder in every part, including files past the deep-parse cap; absent on older snapshots. */
  readonly folders?: readonly ArchitectureFolderCount[];
  /** Internal, never part of a view; absent on older snapshots. */
  readonly sourceMetrics?: ArchitectureSourceMetrics;
  readonly coChangeGroups: readonly ArchitectureCoChangeGroup[];
  /** Places for the quality review to inspect; never shown as problems. */
  readonly candidates: readonly ArchitectureCandidate[];
  /** Top-level folders (`.` is the repo root) with files left out by the file cap. */
  readonly skippedFolders: readonly { readonly folder: string; readonly skipped: number }[];
  readonly findings: readonly ArchitectureFinding[]; readonly changedFiles: number;
}

export const SCANNER_VERSION = 8;

const DEFAULT_WINDOW_DAYS = 30;
export { DEFAULT_MAX_FILES, spreadAcrossFolders };
const DEFAULT_MAX_COMMITS = 5000;
const MAX_FILE_BYTES = 512 * 1024;
const SOURCE_BATCH_SIZE = 8;
const MS_PER_DAY = 86_400_000;

const toPosix = (p: string): string => p.replaceAll('\\', '/');
const toneRank = (tone: ArchitectureTone): number => (tone === 'trouble' ? 2 : tone === 'watch' ? 1 : 0);

const topFolder = (path: string): string => (path.includes('/') ? path.slice(0, path.indexOf('/')) : '.');

/** Vendored `deps/` sits at the repo root; deeper folders of that name are usually the owner's own. */
const isSkippedDir = (name: string, atRoot: boolean): boolean => IGNORED_DIRS.has(name) || (atRoot && name === 'deps');

/** `found` is what gets scanned; `all` adds the test files beside it, which are only ever matched by name. */
async function listSourceFiles(repoDir: string, signal?: AbortSignal): Promise<{ found: string[]; all: string[]; paths: Set<string> }> {
  const paths = new Set<string>();
  const all: string[] = [];
  const stack: string[] = [repoDir];
  while (stack.length > 0) {
    signal?.throwIfAborted();
    const dir = stack.pop();
    if (!dir) break;
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      if (entry.isDirectory()) {
        if (!isSkippedDir(entry.name, dir === repoDir)) stack.push(join(dir, entry.name));
      } else if (entry.isFile()) {
        const path = toPosix(relative(repoDir, join(dir, entry.name)));
        paths.add(path);
        if (isSourceExtension(entry.name)) all.push(path);
      }
    }
  }
  all.sort();
  return { found: all.filter((path) => isSupportedSource(basename(path))), all, paths };
}

/** Picks the files to read in full. Every listed file is still counted and placed in a part. */
function pickDeepParse(found: string[], maxFiles: number) {
  if (found.length <= maxFiles) return { filePaths: found, skippedFolders: [] };
  const ordered = spreadAcrossFolders(found);
  const skipped = new Map<string, number>();
  for (const path of ordered.slice(maxFiles)) skipped.set(topFolder(path), (skipped.get(topFolder(path)) ?? 0) + 1);
  return {
    filePaths: ordered.slice(0, maxFiles).sort(),
    skippedFolders: [...skipped].map(([folder, count]) => ({ folder, skipped: count })).sort((a, b) => a.folder.localeCompare(b.folder)),
  };
}

function folderInsidePart(filePath: string, partPath: string): { name: string; path: string } {
  const rel = partPath === '.' ? filePath : filePath.slice(partPath.length + 1);
  const segs = rel.split('/');
  if (segs.length <= 1) return { name: '.', path: partPath };
  const depth = segs[0] === 'src' && segs.length >= 3 ? 2 : 1;
  const inner = segs.slice(0, depth).join('/');
  return { name: segs[depth - 1] ?? '.', path: partPath === '.' ? inner : `${partPath}/${inner}` };
}

function countFolders(paths: readonly string[], byFile: ReadonlyMap<string, DiscoveredPart>): ArchitectureFolderCount[] {
  const counts = new Map<string, ArchitectureFolderCount>();
  for (const filePath of paths) {
    const part = byFile.get(filePath);
    if (!part) continue;
    const folder = folderInsidePart(filePath, part.path);
    const key = `${part.id}\0${folder.path}`;
    counts.set(key, { partId: part.id, ...folder, fileCount: (counts.get(key)?.fileCount ?? 0) + 1 });
  }
  return [...counts.values()];
}

function countLines(text: string): number {
  return text.length === 0 ? 0 : text.replace(/\r?\n$/, '').split(/\r?\n/).length;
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
      const curLow = lowlink.get(node) ?? nodeIdx;
      if (!index.has(neighbor)) {
        strongConnect(neighbor);
        lowlink.set(node, Math.min(curLow, lowlink.get(neighbor) ?? nodeIdx));
      } else if (onStack.has(neighbor)) {
        lowlink.set(node, Math.min(curLow, index.get(neighbor) ?? nodeIdx));
      }
    }
    if (lowlink.get(node) === nodeIdx) popScc(node);
  };

  for (const node of [...graph.keys()].sort()) if (!index.has(node)) strongConnect(node);
  return cycles.sort((a, b) => (a[0] ?? '').localeCompare(b[0] ?? ''));
}

const WORKTREE_RELATIVE_PATH = /^(?:\/|[A-Za-z]:\/).*?\/worktrees\/(?:build|look)\/[^/]+\/(.+)$/;

function normalizeRepoPath(raw: string, repoPrefix: string): string {
  const normalized = toPosix(raw).trim();
  const withoutRepo = repoPrefix && normalized.startsWith(repoPrefix) ? normalized.slice(repoPrefix.length) : normalized;
  return (WORKTREE_RELATIVE_PATH.exec(withoutRepo)?.[1] ?? withoutRepo).replace(/^\.\//, '');
}

/** A repair counts only when the step before it (retried repairs aside) was a failed test, not a review asking for changes. */
const FAILED_BUILDS_SQL = `
  WITH recent AS (
    SELECT rowid AS seq, id, run_id, step_type, created_at
    FROM step_dispatches WHERE ended_at IS NOT NULL AND created_at >= :since
    UNION ALL
    SELECT rowid AS seq, id, run_id, step_type, created_at
    FROM step_dispatches INDEXED BY step_dispatches_active WHERE ended_at IS NULL AND created_at >= :since
  ), blame_dispatches(slice_id, dispatch_id) AS MATERIALIZED (
    SELECT r.slice_id, d.id FROM recent AS d JOIN runs AS r ON r.id = d.run_id
    WHERE d.step_type = 'repair' AND (
      SELECT p.outcome = 'failed' AND (p.step_type = 'command' OR (p.step_type = 'merge' AND p.failure_kind = 'tests_failed')) FROM step_dispatches AS p
      WHERE p.run_id = d.run_id AND p.step_type <> 'repair' AND (p.created_at, p.rowid) < (d.created_at, d.seq)
      ORDER BY p.created_at DESC, p.rowid DESC LIMIT 1
    )
  ), repaired_slices(slice_id) AS MATERIALIZED (
    SELECT DISTINCT slice_id FROM blame_dispatches
  )
  SELECT slice_id AS sliceId, path, source FROM (
    SELECT bd.slice_id, fc.path, 'direct' AS source
    FROM blame_dispatches AS bd CROSS JOIN file_changes AS fc ON fc.dispatch_id = bd.dispatch_id
    UNION ALL
    SELECT fs.slice_id, p.value AS path, 'landed' AS source
    FROM repaired_slices AS fs JOIN slices AS s ON s.id = fs.slice_id
    JOIN json_each(CASE WHEN json_valid(s.landed_paths_json) THEN s.landed_paths_json ELSE '[]' END) AS p
    WHERE NOT EXISTS (SELECT 1 FROM file_changes AS fc WHERE fc.slice_id = fs.slice_id)
      AND json_valid(s.landed_paths_json) AND json_type(s.landed_paths_json) = 'array'
      AND json_array_length(s.landed_paths_json) BETWEEN 1 AND 3
      AND p.type = 'text' AND typeof(p.key) = 'integer'
    UNION ALL
    SELECT '' AS slice_id, '' AS path, 'history' AS source
    WHERE EXISTS (SELECT 1 FROM check_runs LIMIT 1)
       OR EXISTS (SELECT 1 FROM step_dispatches LIMIT 1)
  )`;

/** Correlates project.db test-failure repairs to the files they edited (with a narrow <=3-file landed fallback) and reports whether build history exists. */
function readFailedBuilds(
  conn: SqlConnection | undefined, fileSet: ReadonlySet<string>, sinceMs: number, repoDir: string,
): { counts: Map<string, number>; hasBuildHistory: boolean } {
  const counts = new Map<string, number>();
  if (!conn) return { counts, hasBuildHistory: false };
  const rows = conn.prepare(FAILED_BUILDS_SQL).all({ ':since': sinceMs }) as { sliceId: string; path: string; source: 'direct' | 'landed' | 'history' }[];
  const hasBuildHistory = rows.some((r) => r.source === 'history');
  const cleanRepo = toPosix(repoDir).replace(/\/+$/, '');
  const repoPrefix = cleanRepo ? `${cleanRepo}/` : '';
  const directSlices = new Set<string>();
  const slicesByPath = new Map<string, Set<string>>();
  const record = (sliceId: string, rawPath: string): void => {
    const normalized = normalizeRepoPath(rawPath, repoPrefix);
    if (!fileSet.has(normalized)) return;
    let set = slicesByPath.get(normalized);
    if (!set) { set = new Set(); slicesByPath.set(normalized, set); }
    set.add(sliceId);
  };
  for (const row of rows) if (row.source === 'direct') { directSlices.add(row.sliceId); record(row.sliceId, row.path); }
  for (const row of rows) if (row.source === 'landed' && !directSlices.has(row.sliceId)) record(row.sliceId, row.path);
  for (const [path, slices] of slicesByPath) counts.set(path, slices.size);
  return { counts, hasBuildHistory };
}

/** Density-based tone for a part or folder so isolated single files do not paint an entire region red. */
function groupTone(fileCount: number, troubleCount: number, watchCount: number): ArchitectureTone {
  if (fileCount <= 0) return 'calm';
  const troubleRatio = troubleCount / fileCount;
  if ((troubleCount >= 3 && troubleRatio >= 0.04) || troubleRatio >= 0.15) return 'trouble';
  return troubleCount > 0 || watchCount >= 2 ? 'watch' : 'calm';
}

function fileSubtitle(metric: { lines: number; edits: number; failedBuilds: number }, historyUnavailable: boolean): string {
  const parts = [`${metric.lines} lines`];
  if (metric.failedBuilds > 0) parts.push(metric.failedBuilds === 1 ? '1 repair after a failed test' : `${metric.failedBuilds} repairs after failed tests`);
  else if (metric.edits >= 4) parts.push(`${metric.edits} edits`);
  else parts.push(historyUnavailable ? 'History unavailable' : 'Stable');
  return parts.join(' · ');
}

function buildLinks(files: readonly ArchitectureFileMetric[], byFile: ReadonlyMap<string, DiscoveredPart>,
  packageImports: ReadonlyMap<string, string[]>): ArchitectureLink[] {
  const counts = new Map<string, number>();
  for (const file of files) {
    const targets = file.imports.map(target => byFile.get(target)?.id);
    for (const toPart of [...targets, ...(packageImports.get(file.path) ?? [])]) {
      if (!toPart || toPart === file.partId) continue;
      const key = `${file.partId}\0${toPart}`;
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
  }
  const values = [...counts.values()];
  const avg = values.length > 0 ? values.reduce((a, b) => a + b, 0) / values.length : 0;
  const busyThreshold = values.length > 1 ? Math.max(4, Math.ceil(avg * 1.5)) : 10;
  return [...counts.entries()]
    .map(([key, count]) => { const [from = '', to = ''] = key.split('\0'); return { from, to, count, busy: count >= busyThreshold }; })
    .sort((a, b) => b.count - a.count || a.from.localeCompare(b.from) || a.to.localeCompare(b.to));
}

function buildParts(
  discovered: readonly DiscoveredPart[], files: readonly ArchitectureFileMetric[], folders: readonly ArchitectureFolderCount[],
): ArchitecturePart[] {
  return discovered.flatMap((part) => {
    const owned = files.filter((f) => f.partId === part.id);
    const fileCount = folders.reduce((sum, f) => (f.partId === part.id ? sum + f.fileCount : sum), 0);
    if (fileCount === 0) return [];
    const watchCount = owned.filter((f) => f.tone === 'watch').length;
    const statusLabel = watchCount > 0 ? `${ARCHITECTURE_SEVERITY_LABELS.watch}: ${watchCount}` : 'Clean';
    const topFiles = [...owned].sort((a, b) => toneRank(b.tone) - toneRank(a.tone) || b.lines - a.lines || a.path.localeCompare(b.path)).slice(0, 6);
    return [{
      id: part.id, name: part.name, path: part.path, fileCount,
      totalLines: owned.reduce((sum, f) => sum + f.lines, 0), troubleCount: 0, watchCount,
      tone: groupTone(owned.length, 0, watchCount), statusLabel,
      summary: `${fileCount} ${fileCount === 1 ? 'file' : 'files'}`,
      topFiles,
    }];
  });
}

const cycleFindingOf = (c: readonly string[], map: ReadonlyMap<string, ArchitectureFileMetric>): ArchitectureFinding => {
  const first = c[0] ?? '';
  return {
    key: `cycle:${c.join(',')}`, kind: 'circular_imports', label: architectureKindLabel('circular_imports'), severity: 'watch',
    subject: `${basename(first)} + ${c.length - 1} more`, path: first, partId: map.get(first)?.partId ?? null,
    why: `These ${c.length} files import each other in a loop, making changes harder to isolate.`, stats: `${c.length} files in loop`,
    linkedFiles: [...c], actionLabel: 'Fix with Lead',
  };
};

const docFindingOf = (d: ArchitectureOutdatedDoc): ArchitectureFinding => ({
  key: `doc:${d.path}`, kind: 'outdated_doc', label: architectureKindLabel('outdated_doc'), severity: 'info',
  subject: d.path, path: d.path, partId: null, why: d.reason, stats: d.detail, linkedFiles: [], actionLabel: 'Update with Lead',
});

/** Hard facts only: import loops (largest first), then docs that no longer match the code. */
function buildFindings(
  files: readonly ArchitectureFileMetric[], cycles: readonly (readonly string[])[], outdatedDocs: readonly ArchitectureOutdatedDoc[],
): ArchitectureFinding[] {
  const fileMap = new Map(files.map((f) => [f.path, f]));
  return [
    ...[...cycles].sort((a, b) => b.length - a.length).map((c) => cycleFindingOf(c, fileMap)),
    ...outdatedDocs.map(docFindingOf),
  ];
}

type SourceRead = { readonly content: string; readonly bytes: number; readonly digest: string } | 'oversized' | 'vanished';

async function readSourceFile(fullPath: string, signal?: AbortSignal): Promise<SourceRead> {
  try {
    const info = await stat(fullPath);
    if (!info.isFile()) return 'vanished';
    if (info.size > MAX_FILE_BYTES) return 'oversized';
    const raw = await readFile(fullPath, { signal });
    return { content: raw.toString('utf8'), bytes: raw.length, digest: createHash('sha256').update(raw).digest('hex') };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 'vanished';
    throw error;
  }
}

async function* readSourceBatches(paths: readonly string[], { repoDir, signal }: ArchitectureScanOptions) {
  for (let i = 0; i < paths.length; i += SOURCE_BATCH_SIZE) {
    signal?.throwIfAborted();
    const batch = paths.slice(i, i + SOURCE_BATCH_SIZE);
    const sources = await Promise.all(batch.map(async (filePath) => ({ filePath, source: await readSourceFile(join(repoDir, filePath), signal) })));
    signal?.throwIfAborted();
    yield* sources;
  }
}

/** Tallies each read into the metrics and hands back the text of the ones that can be parsed. */
function sourceTally(skipped: number) {
  const files: ArchitectureSourceMetrics['files'][number][] = [];
  const unread = { oversized: 0, vanished: 0 };
  return {
    take(path: string, source: SourceRead): string | null {
      if (typeof source === 'string') { unread[source] += 1; return null; }
      files.push({ path, bytes: source.bytes, digest: source.digest });
      return source.content;
    },
    metrics: (): ArchitectureSourceMetrics => ({ files, ...unread, skipped }),
  };
}

function computeHealthPcts(fileCount: number, watchCount: number) {
  const watchPct = fileCount === 0 ? 0 : Math.round((watchCount / fileCount) * 100);
  return { healthPct: 100 - watchPct, watchPct, troublePct: 0 };
}

/** Product files with the two signals only nomination needs. */
function candidateFiles(
  files: readonly ArchitectureFileMetric[], digests: ReadonlyMap<string, SourceDigest>, all: readonly string[],
) {
  const hasTest = testMatcher(all);
  return files.filter((f) => digests.has(f.path))
    .map((f) => ({ ...f, importsCount: f.imports.length, hasMatchingTest: digests.get(f.path)?.inlineTests === true || hasTest(f.path) }));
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
  const { found, all, paths } = await listSourceFiles(options.repoDir, options.signal);
  const { filePaths, skippedFolders } = pickDeepParse(found, maxFiles);
  const tree = {
    paths,
    readText: (path: string) => paths.has(path) ? readFileSync(join(options.repoDir, path), 'utf8') : null,
  };
  const { parts: discoveredParts, byFile, partForDirectory } = discoverParts(tree, found);
  // The live scanner treats a part's include directory as a quoted-header search root.
  const resolver = buildResolverContext(tree, found, discoveredParts, byFile, (path, angle) => {
    if (angle) return [];
    const root = byFile.get(path)?.path;
    return root ? [root === '.' ? 'include' : root + '/include'] : [];
  });
  const lineCounts = new Map<string, number>();
  const complexities = new Map<string, number>();
  const importGraph = new Map<string, string[]>();
  const packageImports = new Map<string, string[]>();
  const runtimeGraph = new Map<string, string[]>();
  const importedByCounts = new Map<string, number>();
  const digests = new Map<string, SourceDigest>();
  const structures = new Map<string, StructureDigest>();

  type Sites = ReturnType<typeof extractImports>['sites'];
  const declarationIndex = new Map<string, string | null>();
  const deferredRefs: { filePath: string; sites: Sites }[] = [];
  const packageOwners = (roots: ReadonlySet<string>): string[] => {
    const owners: string[] = [];
    for (const root of roots) {
      const part = partForDirectory(root);
      if (part) owners.push(part.id);
    }
    return owners;
  };
  const recordImports = (filePath: string, sites: Sites): void => {
    const imports = new Set<string>();
    const runtimeImports = new Set<string>();
    const roots = new Set<string>();
    for (const { targetPath, targetRoot, typeOnly, deferred } of sites) {
      if (!targetPath && targetRoot) roots.add(targetRoot);
      if (!targetPath || targetPath === filePath) continue;
      imports.add(targetPath);
      if (!typeOnly && !deferred) runtimeImports.add(targetPath);
    }
    if (roots.size) packageImports.set(filePath, packageOwners(roots));
    importGraph.set(filePath, [...imports]);
    // Test and data files keep their links but can never be part of a reported loop.
    if (digests.has(filePath)) runtimeGraph.set(filePath, [...runtimeImports]);
    for (const target of imports) importedByCounts.set(target, (importedByCounts.get(target) ?? 0) + 1);
  };

  const tally = sourceTally(found.length - filePaths.length);
  for await (const { filePath, source } of readSourceBatches(filePaths, options)) {
    const content = tally.take(filePath, source);
    if (content === null) continue;
    lineCounts.set(filePath, countLines(content));
    const cleaned = analysableCode(content, extname(filePath));
    complexities.set(filePath, 1 + countDecisions(cleaned, extname(filePath)));
    if (isProductSource(filePath, content)) {
      digests.set(filePath, digestSource(filePath, content, cleaned));
      structures.set(filePath, digestStructure(filePath, content, cleaned));
    }
    const { sites, declarations } = extractImports(filePath, content, resolver);
    if (declarations) {
      collectDeclarations(filePath, declarations, declarationIndex);
      deferredRefs.push({ filePath, sites });
    } else recordImports(filePath, sites);
  }
  for (const { filePath, sites } of deferredRefs) {
    recordImports(filePath, resolveDeferredRefs(sites, declarationIndex));
  }

  const readFileSet = new Set(lineCounts.keys());
  const cycles = findCircularImports(runtimeGraph);
  const cycleFiles = new Set(cycles.flat());
  const git = await readGitHistory(options.repoDir, readFileSet, lineCounts, sinceMs, maxCommits, options.signal);
  const { counts: failedBuilds, hasBuildHistory } = readFailedBuilds(options.conn, readFileSet, sinceMs, options.repoDir);
  const outdatedDocs = await detectOutdatedDocs({ recordsDir: options.recordsDir, repoDir: options.repoDir, filePaths: found, lastCommitMs: git.lastCommitMs, nowMs });
  options.signal?.throwIfAborted();

  const files: ArchitectureFileMetric[] = Array.from(byFile).flatMap(([filePath, part]) => {
    const lines = lineCounts.get(filePath);
    if (lines === undefined) return [];
    const complexity = complexities.get(filePath) ?? 1;
    const edits = git.editCounts.get(filePath) ?? 0;
    const builds = failedBuilds.get(filePath) ?? 0;
    const imports = (importGraph.get(filePath) ?? []).filter((target) => readFileSet.has(target));
    const tone: ArchitectureTone = cycleFiles.has(filePath) ? 'watch' : 'calm';
    return [{
      path: filePath, name: basename(filePath), partId: part.id, folder: folderInsidePart(filePath, part.path).name,
      lines, complexity, edits, failedBuilds: builds, imports, importedByCount: importedByCounts.get(filePath) ?? 0,
      tone, subtitle: fileSubtitle({ lines, edits, failedBuilds: builds }, git.historyUnavailable),
    }];
  });

  // Files past the cap still count; files read and rejected (too large, gone) do not.
  const deepSet = new Set(filePaths);
  const counted = found.filter((path) => !deepSet.has(path) || readFileSet.has(path));
  const folders = countFolders(counted, byFile);
  const watchCount = files.filter((f) => f.tone === 'watch').length;
  const product = candidateFiles(files, digests, all);
  return {
    scannerVersion: SCANNER_VERSION, commitSha: git.commitSha, historyUnavailable: git.historyUnavailable, hasBuildHistory,
    truncated: skippedFolders.length > 0, skippedFolders, windowDays, scannedAt: nowMs, fileCount: counted.length,
    ...computeHealthPcts(files.length, watchCount), troubleCount: 0, watchCount,
    cycleCount: cycles.length, cycles, outdatedDocCount: outdatedDocs.length, outdatedDocs,
    parts: buildParts(discoveredParts, files, folders), links: buildLinks(files, byFile, packageImports), files, folders, sourceMetrics: tally.metrics(),
    coChangeGroups: git.coChangeGroups,
    candidates: [
      ...nominateCandidates(product, digests, { truncated: skippedFolders.length > 0 }),
      ...nominateStructure({ files: product, parts: discoveredParts, digests: structures, runtimeImports: runtimeGraph }),
    ],
    findings: buildFindings(files, cycles, outdatedDocs),
    changedFiles: git.changedFiles,
  };
}
