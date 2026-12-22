// Zero-token polyglot codebase architecture scanner.
// Discovers workspace parts, delegates 18-language parsing & tsconfig alias resolution to `polyglot.ts`/`tsconfig-paths.ts`,
// runs bounded git history via `git-history.ts`, correlates project.db repair runs, finds circular imports via Tarjan SCC,
// and checks Living Docs (`records/docs/*.md`) for freshness. All user-facing labels stay in plain human English.
import type { RpcOutput } from '@relay-v3/contract';
import type { SqlConnection } from '@relay-v3/storage';
import { existsSync, statSync } from 'node:fs';
import { readFile, readdir, stat } from 'node:fs/promises';
import { basename, extname, join, relative } from 'node:path';
import { loadLivingDocs } from '../files/docs';
import { readGitHistory } from './git-history';
import {
  buildResolverContext, collectDeferredRefs, discoverParts, extractImports,
  IGNORED_DIRS, isSupportedSource, measureComplexity, resolveDeferredRefs, type DiscoveredPart,
} from './polyglot';

type ArchView = RpcOutput<'architecture.get'>;
type ArchitectureTone = ArchView['parts'][number]['tone'];
type ArchitectureFileMetric = ArchView['files'][number];
type ArchitecturePart = Omit<ArchView['parts'][number], 'overview' | 'flowSteps'>;
type ArchitectureLink = ArchView['links'][number];
type ArchitectureCoChangeGroup = ArchView['coChangeGroups'][number];
type ArchitectureOutdatedDoc = ArchView['outdatedDocs'][number];
type ArchitectureBentoTile = ArchView['tiles'][number];
type ArchitectureFinding = Omit<ArchView['findings'][number], 'keptAsIs' | 'note'>;

export interface ArchitectureScanOptions {
  readonly repoDir: string; readonly recordsDir?: string; readonly conn?: SqlConnection;
  readonly windowDays?: number; readonly maxFiles?: number; readonly maxCommits?: number;
  readonly nowMs?: number; readonly signal?: AbortSignal;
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
  readonly coChangeGroups: readonly ArchitectureCoChangeGroup[]; readonly tiles: readonly ArchitectureBentoTile[];
  readonly findings: readonly ArchitectureFinding[]; readonly changedFiles: number;
}

export const SCANNER_VERSION = 3;

const DEFAULT_WINDOW_DAYS = 30;
const DEFAULT_MAX_FILES = 5000;
const DEFAULT_MAX_COMMITS = 5000;
const MAX_FILE_BYTES = 512 * 1024;
const SOURCE_BATCH_SIZE = 8;
const MS_PER_DAY = 86_400_000;

const toPosix = (p: string): string => p.replaceAll('\\', '/');
const toneRank = (tone: ArchitectureTone): number => (tone === 'trouble' ? 2 : tone === 'watch' ? 1 : 0);

async function collectSourceFiles(repoDir: string, maxFiles: number, signal?: AbortSignal) {
  const filePaths: string[] = [];
  const stack: string[] = [repoDir];
  while (stack.length > 0) {
    signal?.throwIfAborted();
    const dir = stack.pop();
    if (!dir) break;
    const entries = await readdir(dir, { withFileTypes: true });
    entries.sort((a, b) => a.name.localeCompare(b.name));
    const children: string[] = [];
    for (const entry of entries) {
      if (entry.isDirectory()) {
        if (!IGNORED_DIRS.has(entry.name)) children.push(join(dir, entry.name));
      } else if (entry.isFile() && isSupportedSource(entry.name)) {
        if (filePaths.length >= maxFiles) return { filePaths: filePaths.sort(), truncated: true };
        filePaths.push(toPosix(relative(repoDir, join(dir, entry.name))));
      }
    }
    for (const child of children.reverse()) stack.push(child);
  }
  return { filePaths: filePaths.sort(), truncated: false };
}

function folderInsidePart(filePath: string, partPath: string): string {
  const rel = partPath === '.' ? filePath : filePath.slice(partPath.length + 1);
  const segs = rel.split('/');
  if (segs.length <= 1) return '.';
  return segs[0] === 'src' && segs.length >= 3 ? (segs[1] ?? '.') : (segs[0] ?? '.');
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

const FAILED_BUILDS_SQL = `
  WITH recent AS (
    SELECT id, run_id, step_name, outcome
    FROM step_dispatches WHERE ended_at IS NOT NULL AND created_at >= :since
    UNION ALL
    SELECT id, run_id, step_name, outcome
    FROM step_dispatches INDEXED BY step_dispatches_active WHERE ended_at IS NULL AND created_at >= :since
  ), failed_slices(slice_id) AS MATERIALIZED (
    SELECT DISTINCT r.slice_id FROM recent AS d JOIN runs AS r ON r.id = d.run_id WHERE d.outcome = 'failed'
    UNION
    SELECT slice_id FROM check_runs INDEXED BY check_runs_created WHERE created_at >= :since AND (outcome <> 'passed' OR failed > 0)
  ), blame_dispatches(slice_id, dispatch_id) AS MATERIALIZED (
    SELECT r.slice_id, d.id FROM recent AS d
    JOIN runs AS r ON r.id = d.run_id JOIN failed_slices AS fs ON fs.slice_id = r.slice_id
    WHERE d.outcome = 'failed' OR d.step_name LIKE '%repair%'
  )
  SELECT slice_id AS sliceId, path, source FROM (
    SELECT bd.slice_id, fc.path, 'direct' AS source
    FROM blame_dispatches AS bd CROSS JOIN file_changes AS fc ON fc.dispatch_id = bd.dispatch_id
    UNION ALL
    SELECT fs.slice_id, p.value AS path, 'landed' AS source
    FROM failed_slices AS fs JOIN slices AS s ON s.id = fs.slice_id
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

/** Correlates project.db failed slices to directly-repaired files (with a narrow <=3-file landed fallback) and reports whether build history exists. */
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

interface ToneInput {
  readonly lines: number; readonly complexity: number; readonly importCount: number;
  readonly edits: number; readonly failedBuilds: number; readonly inCoChangeGroup: boolean; readonly inCycle: boolean;
}

function isTroubleTone(input: ToneInput, failRate: number): boolean {
  if ((input.lines >= 1000 && input.complexity >= 150) || (input.edits === 0 && input.failedBuilds >= 2)) return true;
  if (input.lines >= 700 && input.complexity >= 130 && input.failedBuilds >= 2) return true;
  return input.failedBuilds >= 3 && failRate >= 0.12 && (input.lines >= 250 || input.complexity >= 45 || failRate >= 0.25);
}

const isStaticWatch = (i: ToneInput): boolean =>
  (i.lines >= 700 && (i.complexity >= 110 || i.importCount >= 25)) || (i.lines >= 500 && i.importCount >= 35);

const isModerateFriction = (i: ToneInput, failRate: number): boolean =>
  i.failedBuilds >= 2 && failRate >= 0.10 && (i.lines >= 200 || i.complexity >= 30 || i.failedBuilds >= 3);

function isWatchTone(input: ToneInput, failRate: number): boolean {
  return input.inCycle || input.inCoChangeGroup || (input.edits === 0 && input.failedBuilds === 1)
    || isStaticWatch(input) || isModerateFriction(input, failRate);
}

function classifyTone(input: ToneInput): ArchitectureTone {
  const failRate = input.edits > 0 ? input.failedBuilds / input.edits : 0;
  return isTroubleTone(input, failRate) ? 'trouble' : isWatchTone(input, failRate) ? 'watch' : 'calm';
}

/** Density-based tone for a part or folder so isolated single files do not paint an entire region red. */
export function groupTone(fileCount: number, troubleCount: number, watchCount: number): ArchitectureTone {
  if (fileCount <= 0) return 'calm';
  const troubleRatio = troubleCount / fileCount;
  if ((troubleCount >= 3 && troubleRatio >= 0.04) || troubleRatio >= 0.15) return 'trouble';
  return troubleCount > 0 || watchCount >= 2 ? 'watch' : 'calm';
}

function fileSubtitle(metric: { lines: number; edits: number; failedBuilds: number; tone: ArchitectureTone }, historyUnavailable: boolean): string {
  const parts = [`${metric.lines} lines`];
  if (metric.failedBuilds > 0) parts.push(`${metric.failedBuilds} failed ${metric.failedBuilds === 1 ? 'build' : 'builds'}`);
  else if (metric.edits >= 4) parts.push(`${metric.edits} edits`);
  else if (metric.tone === 'calm') parts.push(historyUnavailable ? 'History unavailable' : 'Stable');
  return parts.join(' · ');
}

function buildLinks(files: readonly ArchitectureFileMetric[], byFile: ReadonlyMap<string, DiscoveredPart>): ArchitectureLink[] {
  const counts = new Map<string, number>();
  for (const file of files) {
    for (const target of file.imports) {
      const toPart = byFile.get(target)?.id;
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

const DOC_PATH_RE = /(?:https?:\/\/[^\s"'`)>]+)|(?<![A-Za-z0-9_./:-])([A-Za-z0-9_-]+(?:\/[A-Za-z0-9_.-]+)+\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs|vue|svelte|astro|py|go|rs|java|kt|kts|scala|c|h|cc|cpp|cxx|hpp|hh|hxx|cs|swift|dart|rb|php|ex|exs|lua|sh|bash))\b/g;

function detectDocPathDrift(body: string, docMtimeMs: number, repoDir: string, lastCommitMs: ReadonlyMap<string, number>): string | null {
  const refs = new Set<string>();
  for (const match of body.matchAll(DOC_PATH_RE)) {
    const candidate = match[1];
    if (candidate && !candidate.split('/').includes('..')) refs.add(candidate);
  }
  if (refs.size === 0) return null;
  const missing = [...refs].filter((ref) => !existsSync(join(repoDir, ref)));
  if (missing.length > 0) return `References ${missing.length} ${missing.length === 1 ? 'file' : 'files'} no longer in the code.`;
  const newer = [...refs].filter((ref) => (lastCommitMs.get(ref) ?? 0) > docMtimeMs + MS_PER_DAY);
  if (newer.length > 0) return `Describes ${newer.length} ${newer.length === 1 ? 'file' : 'files'} updated more recently than this doc.`;
  return null;
}

async function detectOutdatedDocs(recordsDir: string | undefined, repoDir: string, lastCommitMs: ReadonlyMap<string, number>, nowMs: number): Promise<ArchitectureOutdatedDoc[]> {
  if (!recordsDir) return [];
  const docs = await loadLivingDocs(recordsDir);
  const outdated: ArchitectureOutdatedDoc[] = [];
  for (const doc of docs) {
    let mtimeMs = nowMs;
    try { mtimeMs = Math.floor(statSync(join(recordsDir, doc.path)).mtimeMs); } catch { continue; }
    const reason = detectDocPathDrift(doc.body, mtimeMs, repoDir, lastCommitMs);
    if (!reason) continue;
    const daysOld = Math.max(0, Math.floor((nowMs - mtimeMs) / MS_PER_DAY));
    outdated.push({ path: doc.path, title: doc.title, reason, detail: daysOld === 0 ? 'updated today' : `updated ${daysOld} ${daysOld === 1 ? 'day' : 'days'} ago`, daysOld });
  }
  return outdated.sort((a, b) => b.daysOld - a.daysOld || a.path.localeCompare(b.path));
}

function buildParts(discovered: readonly DiscoveredPart[], files: readonly ArchitectureFileMetric[]): ArchitecturePart[] {
  return discovered.flatMap((part) => {
    const owned = files.filter((f) => f.partId === part.id);
    if (owned.length === 0) return [];
    const troubleCount = owned.filter((f) => f.tone === 'trouble').length;
    const watchCount = owned.filter((f) => f.tone === 'watch').length;
    const statusLabel = troubleCount > 0 ? `${troubleCount} trouble ${troubleCount === 1 ? 'spot' : 'spots'}` : watchCount > 0 ? `${watchCount} worth a look` : 'Clean';
    const topFiles = [...owned].sort((a, b) => toneRank(b.tone) - toneRank(a.tone) || b.lines - a.lines || a.path.localeCompare(b.path)).slice(0, 6);
    return [{
      id: part.id, name: part.name, path: part.path, fileCount: owned.length,
      totalLines: owned.reduce((sum, f) => sum + f.lines, 0), troubleCount, watchCount,
      tone: groupTone(owned.length, troubleCount, watchCount), statusLabel,
      summary: `${owned.length} ${owned.length === 1 ? 'file' : 'files'}`,
      topFiles,
    }];
  });
}

function buildTiles(files: readonly ArchitectureFileMetric[], groups: readonly ArchitectureCoChangeGroup[]): ArchitectureBentoTile[] {
  const fileMap = new Map(files.map((f) => [f.path, f]));
  const groupedPaths = new Set(groups.flatMap((g) => g.files));
  const tiles: ArchitectureBentoTile[] = [];
  for (const group of groups) {
    const primary = fileMap.get(group.primaryFile);
    if (!primary) continue;
    const weight = group.files.reduce((sum, p) => sum + (fileMap.get(p)?.lines ?? 0), 0);
    const failedBuilds = group.files.reduce((sum, p) => sum + (fileMap.get(p)?.failedBuilds ?? 0), 0);
    tiles.push({
      id: `group:${group.primaryFile}`, kind: 'group', partId: primary.partId, label: group.label, subtitle: group.detail,
      weight, tone: failedBuilds >= 2 ? 'trouble' : 'watch', path: group.primaryFile,
      linkedFiles: group.files.filter((p) => p !== group.primaryFile), edits: group.sharedCommits, failedBuilds,
    });
  }
  for (const file of files) {
    if (!groupedPaths.has(file.path)) {
      tiles.push({
        id: file.path, kind: 'file', partId: file.partId, label: file.name, subtitle: file.subtitle,
        weight: Math.max(1, file.lines), tone: file.tone, path: file.path, linkedFiles: [], edits: file.edits, failedBuilds: file.failedBuilds,
      });
    }
  }
  return tiles.sort((a, b) => toneRank(b.tone) - toneRank(a.tone) || b.weight - a.weight || a.id.localeCompare(b.id));
}

function troubleFinding(file: ArchitectureFileMetric, windowDays: number): ArchitectureFinding {
  if (file.failedBuilds >= 2) {
    return {
      key: `file:${file.path}`, kind: file.lines >= 600 ? 'too_much_in_one_file' : 'hard_to_change_safely',
      label: 'Repeated repair history', severity: 'trouble', subject: file.name, path: file.path, partId: file.partId,
      why: `Touched by ${file.failedBuilds} failed or repaired slices in the last ${windowDays} days (${file.lines} lines, ${file.complexity} decision points).`,
      stats: file.subtitle, linkedFiles: [], actionLabel: 'Fix with Lead',
    };
  }
  return {
    key: `file:${file.path}`, kind: 'too_much_in_one_file', label: 'Large complex file', severity: 'trouble',
    subject: file.name, path: file.path, partId: file.partId,
    why: `${file.lines} lines with ${file.complexity} decision points, making future edits harder to isolate.`,
    stats: file.subtitle, linkedFiles: [], actionLabel: 'Fix with Lead',
  };
}

function staticWatchReason(file: ArchitectureFileMetric) {
  if (file.lines >= 500 && file.imports.length >= 35) {
    return { kind: 'too_much_in_one_file' as const, label: 'Many dependencies', why: `Imports ${file.imports.length} local files in one ${file.lines}-line file, so upstream changes can ripple here.` };
  }
  if (file.lines >= 700 && (file.complexity >= 110 || file.imports.length >= 25)) {
    const label = file.imports.length >= 25 && file.complexity < 110 ? 'Many dependencies' : 'Large complex file';
    return { kind: 'too_much_in_one_file' as const, label, why: `${file.lines} lines with ${file.complexity} decision points and ${file.imports.length} local imports.` };
  }
  return null;
}

function historyWatchReason(file: ArchitectureFileMetric, windowDays: number) {
  if (file.failedBuilds >= 1) {
    const repeated = file.failedBuilds >= 2;
    return { kind: 'hard_to_change_safely' as const, label: repeated ? 'Repeated repair history' : 'Recent repair history', why: `Touched by ${file.failedBuilds} failed or repaired ${repeated ? 'slices' : 'slice'} in the last ${windowDays} days.` };
  }
  if (file.edits > 0 && file.complexity >= 20) {
    return { kind: 'hard_to_change_safely' as const, label: 'Large complex file', why: `Changed ${file.edits} ${file.edits === 1 ? 'time' : 'times'} in ${windowDays} days with ${file.complexity} decision points.` };
  }
  return null;
}

function watchFinding(file: ArchitectureFileMetric, windowDays: number): ArchitectureFinding | null {
  const reason = staticWatchReason(file) ?? historyWatchReason(file, windowDays);
  return reason ? { key: `file:${file.path}`, ...reason, severity: 'watch', subject: file.name, path: file.path, partId: file.partId, stats: file.subtitle, linkedFiles: [], actionLabel: 'Fix with Lead' } : null;
}

function fileFinding(file: ArchitectureFileMetric, windowDays: number): ArchitectureFinding | null {
  if (file.tone === 'calm') return null;
  return file.tone === 'trouble' ? troubleFinding(file, windowDays) : watchFinding(file, windowDays);
}

const SEV_RANK: Readonly<Record<ArchitectureFinding['severity'], number>> = { trouble: 2, watch: 1, info: 0 };

const findingRank = (f: ArchitectureFinding, map: ReadonlyMap<string, ArchitectureFileMetric>) => {
  const file = map.get(f.path);
  return [SEV_RANK[f.severity], file?.failedBuilds ?? 0, file?.lines ?? 0, f.linkedFiles.length] as const;
};

function compareFindings(fileMap: ReadonlyMap<string, ArchitectureFileMetric>, a: ArchitectureFinding, b: ArchitectureFinding): number {
  const [ra, rb] = [findingRank(a, fileMap), findingRank(b, fileMap)];
  for (let i = 0; i < ra.length; i += 1) if (rb[i] !== ra[i]) return (rb[i] ?? 0) - (ra[i] ?? 0);
  return a.key.localeCompare(b.key);
}

const groupFindingOf = (g: ArchitectureCoChangeGroup, map: ReadonlyMap<string, ArchitectureFileMetric>): ArchitectureFinding => ({
  key: `group:${g.files.join(',')}`, kind: 'split_across_files', label: `Split across ${g.files.length} files`, severity: 'watch',
  subject: g.label, path: g.primaryFile, partId: map.get(g.primaryFile)?.partId ?? null,
  why: `Changes to one of these ${g.files.length} files almost always need edits to the others.`, stats: g.detail.toLowerCase(),
  linkedFiles: g.files, actionLabel: 'Fix with Lead',
});

const cycleFindingOf = (c: readonly string[], map: ReadonlyMap<string, ArchitectureFileMetric>): ArchitectureFinding => {
  const first = c[0] ?? '';
  return {
    key: `cycle:${c.join(',')}`, kind: 'circular_imports', label: 'Circular imports', severity: 'watch',
    subject: `${basename(first)} + ${c.length - 1} more`, path: first, partId: map.get(first)?.partId ?? null,
    why: `These ${c.length} files import each other in a loop, making changes harder to isolate.`, stats: `${c.length} files in loop`,
    linkedFiles: [...c], actionLabel: 'Fix with Lead',
  };
};

const docFindingOf = (d: ArchitectureOutdatedDoc): ArchitectureFinding => ({
  key: `doc:${d.path}`, kind: 'outdated_doc', label: 'Outdated doc', severity: 'info',
  subject: d.path, path: d.path, partId: null, why: d.reason, stats: d.detail, linkedFiles: [], actionLabel: 'Update with Lead',
});

function buildFindings(params: {
  files: readonly ArchitectureFileMetric[];
  groups: readonly ArchitectureCoChangeGroup[];
  cycles: readonly (readonly string[])[];
  outdatedDocs: readonly ArchitectureOutdatedDoc[];
  windowDays: number;
}): ArchitectureFinding[] {
  const fileMap = new Map(params.files.map((f) => [f.path, f]));
  const groupedPaths = new Set(params.groups.flatMap((g) => g.files));
  const fileFindings = params.files.flatMap((file) => {
    if (groupedPaths.has(file.path) && file.failedBuilds === 0) return [];
    const f = fileFinding(file, params.windowDays);
    return f ? [f] : [];
  });
  return [
    ...fileFindings,
    ...params.groups.map((g) => groupFindingOf(g, fileMap)),
    ...params.cycles.map((c) => cycleFindingOf(c, fileMap)),
    ...params.outdatedDocs.map(docFindingOf),
  ].sort((a, b) => compareFindings(fileMap, a, b));
}

async function readSourceFile(fullPath: string, signal?: AbortSignal): Promise<string | null> {
  try {
    const info = await stat(fullPath);
    if (!info.isFile() || info.size > MAX_FILE_BYTES) return null;
    return await readFile(fullPath, { encoding: 'utf8', signal });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

async function* readSourceBatches(paths: readonly string[], { repoDir, signal }: ArchitectureScanOptions) {
  for (let i = 0; i < paths.length; i += SOURCE_BATCH_SIZE) {
    signal?.throwIfAborted();
    const batch = paths.slice(i, i + SOURCE_BATCH_SIZE);
    const sources = await Promise.all(batch.map(async (filePath) => ({ filePath, content: await readSourceFile(join(repoDir, filePath), signal) })));
    signal?.throwIfAborted();
    yield* sources;
  }
}

function computeHealthPcts(fileCount: number, troubleCount: number, watchCount: number) {
  if (fileCount === 0) return { healthPct: 100, watchPct: 0, troublePct: 0 };
  const troublePct = Math.round((troubleCount / fileCount) * 100);
  const watchPct = Math.round((watchCount / fileCount) * 100);
  return { healthPct: Math.max(0, 100 - troublePct - watchPct), watchPct, troublePct };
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
  const { filePaths, truncated } = await collectSourceFiles(options.repoDir, maxFiles, options.signal);
  const { parts: discoveredParts, byFile } = discoverParts(options.repoDir, filePaths);
  const resolver = buildResolverContext(options.repoDir, filePaths, discoveredParts, byFile);
  const lineCounts = new Map<string, number>();
  const complexities = new Map<string, number>();
  const importGraph = new Map<string, string[]>();
  const runtimeGraph = new Map<string, string[]>();
  const importedByCounts = new Map<string, number>();

  const deferredRefs: { filePath: string; refs: string[] }[] = [];
  const recordImports = (filePath: string, imports: string[], runtimeImports: string[]): void => {
    importGraph.set(filePath, imports);
    runtimeGraph.set(filePath, runtimeImports);
    for (const target of imports) importedByCounts.set(target, (importedByCounts.get(target) ?? 0) + 1);
  };

  for await (const { filePath, content } of readSourceBatches(filePaths, options)) {
    if (content === null) continue;
    lineCounts.set(filePath, countLines(content));
    complexities.set(filePath, measureComplexity(content, extname(filePath)));
    const deferred = collectDeferredRefs(filePath, content, resolver);
    if (deferred) deferredRefs.push({ filePath, refs: deferred });
    else recordImports(filePath, extractImports(filePath, content, resolver), extractImports(filePath, content, resolver, { runtimeOnly: true }));
  }
  for (const { filePath, refs } of deferredRefs) {
    const resolved = resolveDeferredRefs(filePath, refs, resolver);
    recordImports(filePath, resolved, resolved);
  }

  const readFileSet = new Set(lineCounts.keys());
  const cycles = findCircularImports(runtimeGraph);
  const cycleFiles = new Set(cycles.flat());
  const git = await readGitHistory(options.repoDir, readFileSet, lineCounts, sinceMs, maxCommits, options.signal);
  const coChangeFiles = new Set(git.coChangeGroups.flatMap((g) => g.files));
  const { counts: failedBuilds, hasBuildHistory } = readFailedBuilds(options.conn, readFileSet, sinceMs, options.repoDir);
  const outdatedDocs = await detectOutdatedDocs(options.recordsDir, options.repoDir, git.lastCommitMs, nowMs);
  options.signal?.throwIfAborted();

  const files: ArchitectureFileMetric[] = Array.from(byFile).flatMap(([filePath, part]) => {
    const lines = lineCounts.get(filePath);
    if (lines === undefined) return [];
    const complexity = complexities.get(filePath) ?? 1;
    const edits = git.editCounts.get(filePath) ?? 0;
    const builds = failedBuilds.get(filePath) ?? 0;
    const imports = (importGraph.get(filePath) ?? []).filter((target) => readFileSet.has(target));
    const tone = classifyTone({ lines, complexity, importCount: imports.length, edits, failedBuilds: builds, inCoChangeGroup: coChangeFiles.has(filePath), inCycle: cycleFiles.has(filePath) });
    return [{
      path: filePath, name: basename(filePath), partId: part.id, folder: folderInsidePart(filePath, part.path),
      lines, complexity, edits, failedBuilds: builds, imports, importedByCount: importedByCounts.get(filePath) ?? 0,
      tone, subtitle: fileSubtitle({ lines, edits, failedBuilds: builds, tone }, git.historyUnavailable),
    }];
  });

  const troubleCount = files.filter((f) => f.tone === 'trouble').length;
  const watchCount = files.filter((f) => f.tone === 'watch').length;
  return {
    scannerVersion: SCANNER_VERSION, commitSha: git.commitSha, historyUnavailable: git.historyUnavailable, hasBuildHistory,
    truncated: truncated || lineCounts.size < filePaths.length, windowDays, scannedAt: nowMs, fileCount: files.length,
    ...computeHealthPcts(files.length, troubleCount, watchCount), troubleCount, watchCount,
    cycleCount: cycles.length, cycles, outdatedDocCount: outdatedDocs.length, outdatedDocs,
    parts: buildParts(discoveredParts, files), links: buildLinks(files, byFile), files,
    coChangeGroups: git.coChangeGroups, tiles: buildTiles(files, git.coChangeGroups),
    findings: buildFindings({ files, groups: git.coChangeGroups, cycles, outdatedDocs, windowDays }),
    changedFiles: git.changedFiles,
  };
}
