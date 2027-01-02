// Pure projection from static code-analysis JSON + Relay Modules + AI enrichment to diagram IR and views (zero vendor imports).
import {
  ARCHIFY_LIMITS,
  type ArchifyBox,
  type ArchifyConcernView,
  type ArchifyDiagramStats,
  type ArchifyDiagramView,
  type ArchifyFinding,
  type ArchifyFindingCategory,
  type ArchifyRoute,
  type ArchifySuggestedQuestion,
  type SubsystemOwner,
} from '@relay-v3/contract';
import {
  fallbackArchitectureLayout,
  type ArchifyComponentKind,
  type ArchifyIrBoundary,
  type ArchifyIrComponent,
  type ArchifyIrConnection,
  type ArchifyIrDocument,
  type CompiledArchitectureLayout,
} from './archify-compile';
import {
  buildBoundaryFindings,
  buildDuplicateFindings,
  buildStableFindings,
  buildStaticFindings,
  buildUncoveredFindings,
  cleanEvidence,
  mergeStage2Findings,
  normalizePath,
  pathMatches,
  titleCaseSegment,
  type AggregatedEdge,
  type FindingDecisionRecord,
  type ModuleGroup,
  type RawArchifyEdge,
  type RawArchifyGraph,
  type RawArchifyModule,
  type RawArchifyScan,
  type Stage2Enrichment,
} from './archify-findings';
import { boundedId, cleanIds, cleanLocations, clipText, isNoisePath, normalizeArchitectureText } from './archify-normalize';
import {
  buildStaticConcerns,
  classifyTopologyLayer,
  computeArchitectureDrift,
  type LayerId,
  type SnapshotFingerprint,
} from './archify-rules';

export { isNoisePath } from './archify-normalize';
export type {
  FindingDecisionRecord,
  RawArchifyScan,
  Stage2Enrichment,
  Stage2FindingUpgrade,
  Stage2ModuleRole,
} from './archify-findings';

const LAYER_META: Readonly<Record<LayerId, { readonly label: string; readonly kind: ArchifyComponentKind; readonly order: number }>> = {
  interface: { label: 'UI / Interface', kind: 'frontend', order: 0 },
  core: { label: 'Logic / Core', kind: 'backend', order: 1 },
  data: { label: 'Storage / Data', kind: 'database', order: 2 },
  external: { label: 'Infrastructure / External', kind: 'external', order: 3 },
  shared: { label: 'Contracts & Shared', kind: 'cloud', order: 4 },
};

const MAX_OVERVIEW_BOXES = 8;
const MAX_SCOPED_BOXES = 28;
const MAX_DIAGRAM_EDGES = 22;

function findOwner(modulePath: string, owners: readonly SubsystemOwner[]): SubsystemOwner | null {
  const norm = normalizePath(modulePath);
  let best: SubsystemOwner | null = null;
  let bestLen = -1;
  for (const owner of owners) {
    for (const candidate of owner.paths) {
      const clean = normalizePath(candidate);
      if ((norm === clean || norm.startsWith(`${clean}/`) || clean.startsWith(`${norm}/`)) && clean.length > bestLen) {
        best = owner;
        bestLen = clean.length;
      }
    }
  }
  return best;
}

function classifyLayerForGroup(node: {
  readonly id: string;
  readonly path: string;
  readonly label: string;
  readonly fanIn: number;
  readonly fanOut: number;
  readonly instability: number;
}): { readonly layer: LayerId; readonly kind: ArchifyComponentKind } {
  const layer = classifyTopologyLayer(node);
  const text = `${node.path} ${node.label}`.toLowerCase();
  if (layer === 'core' && /\b(auth|security|crypto|policy|guardrails)\b/.test(text)) {
    return { layer: 'core', kind: 'security' };
  }
  return { layer, kind: LAYER_META[layer].kind };
}

/** The top-level map box a module belongs to. */
export function overviewBucket(modPath: string): { readonly id: string; readonly label: string; readonly path: string } {
  const clean = normalizePath(modPath);
  const parts = clean.split('/').filter(Boolean);
  if (parts[0] === 'packages' && parts.length >= 2) {
    const pkg = parts[1]!;
    return { id: `packages/${pkg}`, label: titleCaseSegment(pkg), path: `packages/${pkg}` };
  }
  if ((parts[0] === 'src' || parts[0] === 'app' || parts[0] === 'apps') && parts.length >= 2) {
    const sub = parts[1]!;
    return { id: `${parts[0]}/${sub}`, label: titleCaseSegment(sub), path: `${parts[0]}/${sub}` };
  }
  const top = parts[0] || 'root';
  return { id: top, label: titleCaseSegment(top), path: top };
}

function scopedBucket(modPath: string, fallback: string, scopeId: string): { readonly id: string; readonly label: string; readonly path: string } {
  const clean = normalizePath(modPath);
  const scopeClean = normalizePath(scopeId);
  let rel = clean === scopeClean ? '' : clean.startsWith(`${scopeClean}/`) ? clean.slice(scopeClean.length + 1) : clean;
  const skipSrc = rel === 'src' || rel.startsWith('src/');
  if (rel === 'src') rel = '';
  else if (rel.startsWith('src/')) rel = rel.slice(4);
  const basePrefix = skipSrc ? `${scopeClean}/src` : scopeClean;
  const nextSeg = rel.split('/').filter(Boolean)[0];
  if (nextSeg) {
    const keyPath = `${basePrefix}/${nextSeg}`;
    return { id: keyPath, label: titleCaseSegment(nextSeg), path: keyPath };
  }
  const scopeTail = scopeClean.split('/').filter((p) => p !== 'src').pop() ?? fallback;
  return { id: basePrefix, label: `${titleCaseSegment(scopeTail)} core`, path: basePrefix };
}

function filesByModule(graph: RawArchifyGraph): Map<string, string[]> {
  const map = new Map<string, string[]>();
  for (const [file, modId] of Object.entries(graph.fileModules ?? {})) {
    const list = map.get(modId);
    if (list) list.push(file);
    else map.set(modId, [file]);
  }
  for (const list of map.values()) list.sort();
  return map;
}

function selectModulesForScope(graph: RawArchifyGraph, scopeId: string | null): readonly RawArchifyModule[] {
  if (!scopeId) {
    const appMods = graph.modules.filter((m) => !isNoisePath(m.path));
    return appMods.length ? appMods : graph.modules;
  }
  const scoped = graph.modules.filter((m) => m.id === scopeId || pathMatches(m.path, scopeId));
  return scoped.length ? scoped : graph.modules;
}

function preferAppFiles(files: readonly string[]): string[] {
  const prod = files.filter((f) => !isNoisePath(f));
  return (prod.length ? prod : [...files]).sort().slice(0, 40);
}

function countSubBuckets(files: readonly string[], memberPaths: readonly string[], bucketPath: string): number {
  const cleanBucket = normalizePath(bucketPath);
  const subs = new Set<string>();
  for (const p of [...memberPaths, ...files]) {
    const clean = normalizePath(p);
    if (!clean.startsWith(`${cleanBucket}/`)) continue;
    let rel = clean.slice(cleanBucket.length + 1);
    if (rel.startsWith('src/')) rel = rel.slice(4);
    const parts = rel.split('/').filter(Boolean);
    if (parts.length >= 2) subs.add(parts[0]!);
  }
  return subs.size;
}

/** Every area in the view, largest first. The map may draw fewer, but counts and findings use them all. */
function buildModuleGroups(
  modules: readonly RawArchifyModule[],
  fileMap: ReadonlyMap<string, string[]>,
  owners: readonly SubsystemOwner[],
  scopeId: string | null,
): { readonly groups: readonly ModuleGroup[]; readonly moduleToGroup: ReadonlyMap<string, string> } {
  const acc = new Map<string, {
    id: string; label: string; path: string; files: string[]; entryFiles: string[]; memberPaths: string[];
    fileCount: number; loc: number; rawFanIn: number; rawFanOut: number; memberIds: string[];
  }>();
  const moduleToGroup = new Map<string, string>();

  for (const mod of modules) {
    const bucket = scopeId ? scopedBucket(mod.path, mod.label, scopeId) : overviewBucket(mod.path);
    moduleToGroup.set(mod.id, bucket.id);
    const modFiles = fileMap.get(mod.id) ?? [...(mod.entry ?? [])];
    const entries = [...(mod.entry ?? [])].filter((f) => !isNoisePath(f));
    const existing = acc.get(bucket.id);
    if (existing) {
      for (const file of modFiles) existing.files.push(file);
      for (const file of entries) existing.entryFiles.push(file);
      existing.memberPaths.push(mod.path);
      existing.fileCount += mod.files;
      existing.loc += mod.loc;
      existing.rawFanIn += mod.fanIn;
      existing.rawFanOut += mod.fanOut;
      existing.memberIds.push(mod.id);
    } else {
      acc.set(bucket.id, {
        id: bucket.id, label: bucket.label, path: bucket.path, files: [...modFiles], entryFiles: entries,
        memberPaths: [mod.path], fileCount: mod.files, loc: mod.loc, rawFanIn: mod.fanIn, rawFanOut: mod.fanOut,
        memberIds: [mod.id],
      });
    }
  }

  const sorted = [...acc.values()].sort((a, b) => b.fileCount - a.fileCount || a.id.localeCompare(b.id));
  const groups: ModuleGroup[] = sorted.map((g) => {
    const owner = findOwner(g.path, owners);
    const totalDeg = g.rawFanIn + g.rawFanOut;
    const instability = totalDeg > 0 ? Math.round((g.rawFanOut / totalDeg) * 1000) / 1000 : 0.5;
    const readingWeight = Math.round(g.loc * (1 + Math.log2(1 + g.rawFanIn)));
    const { layer, kind } = classifyLayerForGroup({
      id: g.id, path: g.path, label: owner?.job ?? g.label, fanIn: g.rawFanIn, fanOut: g.rawFanOut, instability,
    });
    const cleanFiles = preferAppFiles([...new Set(g.files)]);
    const childSubBuckets = g.memberIds.length > 1
      ? g.memberIds.length
      : countSubBuckets(cleanFiles, g.memberPaths, g.path);
    return {
      ...g, layer, kind, owner, instability, readingWeight, childSubBuckets,
      entryFiles: [...new Set(g.entryFiles)].sort().slice(0, 10),
      files: cleanFiles,
    };
  });
  return { groups, moduleToGroup };
}

function mergeEdge(byKey: Map<string, AggregatedEdge>, from: string, to: string, edge: RawArchifyEdge): void {
  const id = `${from}->${to}`;
  const evList = cleanEvidence(edge.evidence);
  const existing = byKey.get(id);
  if (!existing) {
    byKey.set(id, { id, from, to, weight: edge.weight, evidence: evList });
    return;
  }
  existing.weight += edge.weight;
  for (const ev of evList) {
    if (existing.evidence.length < 12) existing.evidence.push(ev);
  }
}

function aggregateEdges(
  rawEdges: readonly RawArchifyEdge[],
  moduleToGroup: ReadonlyMap<string, string>,
): { readonly edges: readonly AggregatedEdge[]; readonly fanIn: Map<string, number>; readonly fanOut: Map<string, number> } {
  const byKey = new Map<string, AggregatedEdge>();
  for (const edge of rawEdges) {
    const from = moduleToGroup.get(edge.from);
    const to = moduleToGroup.get(edge.to);
    if (from && to && from !== to) mergeEdge(byKey, from, to, edge);
  }
  const all = [...byKey.values()].sort((a, b) => b.weight - a.weight || a.id.localeCompare(b.id));
  const fanIn = new Map<string, number>();
  const fanOut = new Map<string, number>();
  for (const e of all) {
    fanOut.set(e.from, (fanOut.get(e.from) ?? 0) + 1);
    fanIn.set(e.to, (fanIn.get(e.to) ?? 0) + 1);
  }
  return { edges: all, fanIn, fanOut };
}

/** The boxes and arrows that fit on the map: the largest areas, or the focused one and its neighbours first. */
function selectDrawn(
  groups: readonly ModuleGroup[],
  edges: readonly AggregatedEdge[],
  scopeId: string | null,
  focusId: string | null,
) {
  const inView = focusId ? edges.filter((e) => e.from === focusId || e.to === focusId) : edges;
  const neighbours = new Set(focusId ? inView.flatMap((e) => [e.from, e.to]) : []);
  const rank = (g: ModuleGroup) => (g.id === focusId ? 0 : neighbours.has(g.id) ? 1 : 2);
  const ordered = [...groups].sort((a, b) => rank(a) - rank(b));
  const max = scopeId ? MAX_SCOPED_BOXES : MAX_OVERVIEW_BOXES;
  const boxes = ordered.slice(0, max);
  const boxIds = new Set(boxes.map((g) => g.id));
  const drawn = inView.filter((e) => boxIds.has(e.from) && boxIds.has(e.to)).slice(0, MAX_DIAGRAM_EDGES);
  return { boxes, hidden: ordered.slice(max), drawn, undrawnDeps: inView.length - drawn.length };
}

function buildMapView(scan: RawArchifyScan, owners: readonly SubsystemOwner[], scopeId: string | null, focusId: string | null) {
  const { groups, moduleToGroup } = buildModuleGroups(selectModulesForScope(scan.moduleGraph, scopeId), filesByModule(scan.moduleGraph), owners, scopeId);
  const { edges, fanIn, fanOut } = aggregateEdges(scan.moduleGraph.edges, moduleToGroup);
  return { groups, moduleToGroup, edges, fanIn, fanOut, ...selectDrawn(groups, edges, scopeId, focusId) };
}

function buildBoundaries(groups: readonly ModuleGroup[]): ArchifyIrBoundary[] {
  const byLayer = new Map<LayerId, string[]>();
  for (const g of groups) {
    const list = byLayer.get(g.layer);
    if (list) list.push(g.id);
    else byLayer.set(g.layer, [g.id]);
  }
  return [...byLayer.entries()]
    .sort(([a], [b]) => LAYER_META[a].order - LAYER_META[b].order)
    .map(([layer, wraps]) => ({ id: `layer-${layer}`, label: LAYER_META[layer].label, kind: 'region', wraps }));
}

function buildIrFromGroups(
  groups: readonly ModuleGroup[],
  drawn: readonly AggregatedEdge[],
  emphasisIds: ReadonlySet<string>,
): ArchifyIrDocument {
  const components: ArchifyIrComponent[] = groups.map((g) => ({
    id: g.id,
    type: g.kind,
    label: g.label,
    sublabel: `${g.fileCount} ${g.fileCount === 1 ? 'file' : 'files'}`,
    size: [192, 68],
  }));
  const connections: ArchifyIrConnection[] = drawn.map((e) => ({
    id: e.id,
    from: e.from,
    to: e.to,
    label: `${e.weight}`,
    variant: emphasisIds.has(e.id) ? 'emphasis' : 'default',
  }));
  return {
    schema_version: 2,
    meta: { title: 'System Architecture', locale: 'en' },
    layout: { mode: 'auto' },
    components,
    boundaries: buildBoundaries(groups),
    connections,
  };
}

/** Pure IR builder shared with the off-thread worker so layout compilation never blocks the engine event loop. */
export function buildLayoutIr(
  scan: RawArchifyScan,
  owners: readonly SubsystemOwner[],
  scopeId: string | null,
  focusId: string | null,
): ArchifyIrDocument {
  const { groups, moduleToGroup, boxes, drawn } = buildMapView(scan, owners, scopeId, focusId);
  const staticOut = buildStaticFindings(scan, moduleToGroup, drawn, new Map(), 0, scopeId);
  const boundaryOut = buildBoundaryFindings(scan, groups, moduleToGroup, new Map(), 0, scopeId);
  const emphasis = new Set([...boundaryOut.violatingEdgeIds, ...staticOut.importCyclePairs, ...staticOut.cycleEdgePairs]);
  return buildIrFromGroups(boxes, drawn, emphasis);
}

/** Returns top-level drill-down scope IDs so the scan worker can pre-compile them off-thread in the same pass. */
export function collectOverviewDrilldownScopeIds(scan: RawArchifyScan, owners: readonly SubsystemOwner[]): string[] {
  return buildMapView(scan, owners, null, null).boxes.filter((g) => g.childSubBuckets > 1).map((g) => g.id);
}

function buildSuggestedQuestions(
  groups: readonly ModuleGroup[],
  findings: readonly ArchifyFinding[],
  edges: readonly AggregatedEdge[],
): ArchifySuggestedQuestion[] {
  const suggestions: ArchifySuggestedQuestion[] = [];
  const topBox = groups[0];
  if (topBox) {
    suggestions.push({
      id: 'q-overview',
      label: 'How do the layers fit together?',
      question: 'How do the main packages and layers depend on each other?',
      target: null,
    });
    suggestions.push({
      id: `q-box-${topBox.id}`,
      label: `How does ${topBox.label} work?`,
      question: `Explain the role and dependencies of ${topBox.label}.`,
      target: { kind: 'box', id: topBox.id },
    });
  }
  const topCycle = findings.find((f) => f.category === 'cycle' && f.status === 'open');
  if (topCycle) {
    suggestions.push({
      id: 'q-cycle',
      label: 'Why is there a dependency cycle?',
      question: `Explain the dependency cycle "${topCycle.title}" and how to untangle it.`,
      target: { kind: 'finding', id: topCycle.id },
    });
  }
  const topBoundary = findings.find((f) => f.category === 'boundary' && f.status === 'open');
  if (topBoundary) {
    suggestions.push({
      id: 'q-boundary',
      label: 'Where are module boundaries bypassed?',
      question: `Explain "${topBoundary.title}" and the safest way to route it cleanly.`,
      target: { kind: 'finding', id: topBoundary.id },
    });
  }
  const heaviest = edges[0];
  if (heaviest) {
    const fromLabel = groups.find((g) => g.id === heaviest.from)?.label ?? heaviest.from;
    const toLabel = groups.find((g) => g.id === heaviest.to)?.label ?? heaviest.to;
    suggestions.push({
      id: 'q-flow',
      label: `Trace ${fromLabel} → ${toLabel}`,
      question: `Trace the dependencies and calls from ${fromLabel} to ${toLabel}.`,
      target: { kind: 'edge', id: heaviest.id },
    });
  }
  return suggestions.slice(0, 5);
}

/** How many modules sit in each layer, in the layers' order. Every module is in exactly one. */
export function countModuleLayers(graph: RawArchifyGraph): { id: LayerId; label: string; order: number; moduleCount: number }[] {
  const counts = new Map<LayerId, number>();
  for (const mod of graph.modules) {
    const degree = mod.fanIn + mod.fanOut;
    const layer = classifyTopologyLayer({ ...mod, instability: degree > 0 ? mod.fanOut / degree : 0.5 });
    counts.set(layer, (counts.get(layer) ?? 0) + 1);
  }
  return Object.entries(LAYER_META).map(([id, meta]) => ({
    id: id as LayerId, label: meta.label, order: meta.order, moduleCount: counts.get(id as LayerId) ?? 0,
  }));
}

export interface BuiltArchifyWorkspace {
  readonly diagram: ArchifyDiagramView;
  readonly findings: readonly ArchifyFinding[];
}

function emptyStats(): ArchifyDiagramStats {
  return {
    files: 0, modules: 0, edges: 0, findings: 0, cycles: 0, hubs: 0, hotspots: 0,
    internalLeaks: 0, undrawnDeps: 0, boundaryViolations: 0, uncoveredFolders: 0,
  };
}

export function emptyDiagramView(
  status: ArchifyDiagramView['status'],
  error: string | null = null,
): ArchifyDiagramView {
  return {
    status,
    scannedAt: null,
    commitSha: null,
    scanMs: null,
    language: null,
    error,
    scopeId: null,
    focusId: null,
    stats: emptyStats(),
    viewBox: [640, 320],
    enclosures: [],
    boxes: [],
    routes: [],
    suggestedQuestions: [],
  };
}

function countByCategory(findings: readonly ArchifyFinding[], boxId: string) {
  const counts = {
    total: 0, importCycle: 0, cycle: 0, hotspot: 0, boundary: 0, stable: 0, duplicate: 0,
    hasError: false, hasWarning: false,
  };
  for (const f of findings) {
    if (f.status !== 'open' || !f.boxIds.includes(boxId)) continue;
    counts.total += 1;
    if (f.severity === 'error') counts.hasError = true;
    else if (f.severity === 'warning') counts.hasWarning = true;
    if (f.category === 'import_cycle') counts.importCycle += 1;
    else if (f.category === 'cycle') counts.cycle += 1;
    else if (f.category === 'hotspot') counts.hotspot += 1;
    else if (f.category === 'boundary') counts.boundary += 1;
    else if (f.category === 'stable_dependency') counts.stable += 1;
    else if (f.category === 'duplicate') counts.duplicate += 1;
  }
  return counts;
}

/** Every concern passes here, so the map can always show it whatever the scan or an older review saved. */
function fitConcern(c: ArchifyConcernView): ArchifyConcernView {
  const limits = ARCHIFY_LIMITS.concern;
  return {
    ...c,
    id: boundedId(c.id),
    label: clipText(c.label, limits.label) || 'Shared concern',
    summary: clipText(c.summary, limits.summary),
    ownerBoxIds: cleanIds(c.ownerBoxIds, null, limits.owners),
    participatingBoxIds: cleanIds(c.participatingBoxIds, null, limits.participants),
    bypassEdgeIds: cleanIds(c.bypassEdgeIds, null, limits.bypasses, ARCHIFY_LIMITS.edgeId),
    where: cleanLocations(c.where, null, limits.where),
  };
}

function mergeConcerns(staticConcerns: readonly ArchifyConcernView[], aiConcerns: readonly ArchifyConcernView[]): ArchifyConcernView[] {
  const byId = new Map<string, ArchifyConcernView>();
  for (const c of [...staticConcerns, ...aiConcerns].map(fitConcern)) byId.set(c.id, c);
  const rank = { inconsistent: 0, bypassed: 1, split: 2, one_owner: 3 };
  return [...byId.values()].sort((a, b) => rank[a.state] - rank[b.state] || a.label.localeCompare(b.label)).slice(0, 60);
}

function resolveRouteKind(
  edgeId: string,
  violatingEdgeIds: ReadonlySet<string>,
  importCyclePairs: ReadonlySet<string>,
  cycleEdgePairs: ReadonlySet<string>,
  stableEdgeIds: ReadonlySet<string>,
): ArchifyRoute['kind'] {
  if (violatingEdgeIds.has(edgeId)) return 'boundary';
  if (importCyclePairs.has(edgeId)) return 'import_cycle';
  if (cycleEdgePairs.has(edgeId)) return 'cycle';
  if (stableEdgeIds.has(edgeId)) return 'stable_violation';
  return 'dependency';
}

function buildDiagramStats(
  scan: RawArchifyScan,
  allFindings: readonly ArchifyFinding[],
  concerns: readonly ArchifyConcernView[],
  view: ReturnType<typeof buildMapView>,
): ArchifyDiagramStats {
  const open = allFindings.filter((f) => f.status === 'open');
  const isSemantic = (c: ArchifyFindingCategory) =>
    c === 'mixed_responsibilities' || c === 'split_concern' || c === 'conflicting_rules';
  const duplicateCount = open.filter((f) => f.category === 'duplicate').length;
  return {
    files: scan.filesCount,
    omittedFiles: scan.omittedFiles ?? 0,
    modules: scan.moduleGraph.modules.length,
    edges: scan.moduleGraph.edges.length,
    findings: open.length,
    importCycles: open.filter((f) => f.category === 'import_cycle').length,
    cycles: open.filter((f) => f.category === 'cycle').length,
    hubs: 0,
    hotspots: open.filter((f) => f.category === 'hotspot').length,
    internalLeaks: 0,
    undrawnDeps: view.undrawnDeps,
    areas: view.groups.length,
    hiddenAreas: view.hidden.length,
    boundaryViolations: open.filter((f) => f.category === 'boundary').length,
    stableViolations: open.filter((f) => f.category === 'stable_dependency').length,
    duplicates: duplicateCount,
    duplicatesTotal: Math.max(duplicateCount, scan.duplicatesTotal ?? duplicateCount),
    semanticIssues: open.filter((f) => isSemantic(f.category)).length,
    splitConcerns: open.filter((f) => f.category === 'split_concern').length,
    mixedResponsibilities: open.filter((f) => f.category === 'mixed_responsibilities').length,
    conflictingRules: open.filter((f) => f.category === 'conflicting_rules').length,
    uncoveredFolders: open.filter((f) => f.category === 'uncovered').length,
    concerns: concerns.length,
    concernsWithIssues: concerns.filter((c) => c.state !== 'one_owner').length,
  };
}

function roleForGroup(g: ModuleGroup, enrichment: Stage2Enrichment | null): { readonly role: string | null; readonly source: 'static' | 'ai'; readonly cohesion: 'clean' | 'mixed' | 'god' } {
  const orderedMembers = [...g.memberIds].sort((a, b) => Number(b.includes('-src')) - Number(a.includes('-src')));
  const hit = enrichment?.roles.get(g.id) ?? orderedMembers.map((id) => enrichment?.roles.get(id)).find(Boolean);
  if (hit) return { role: normalizeArchitectureText(hit.plainRole, 220), source: 'ai', cohesion: hit.cohesion };
  if (g.owner?.job) return { role: g.owner.job, source: 'static', cohesion: 'clean' };
  return { role: null, source: 'static', cohesion: 'clean' };
}

function boxHealthOf(
  counts: ReturnType<typeof countByCategory>,
  cohesion: 'clean' | 'mixed' | 'god',
): 'clean' | 'warning' | 'error' {
  if (counts.hasError || counts.boundary > 0 || counts.importCycle > 0) return 'error';
  if (counts.hasWarning || counts.cycle > 0 || counts.stable > 0 || counts.duplicate > 0 || cohesion !== 'clean') return 'warning';
  return 'clean';
}

function buildCompiledBoxes(input: {
  readonly compiledBoxes: readonly CompiledArchitectureLayout['boxes'][number][];
  readonly groupById: ReadonlyMap<string, ModuleGroup>;
  readonly allFindings: readonly ArchifyFinding[];
  readonly enrichment: Stage2Enrichment | null;
  readonly ownersConfigured: boolean;
  readonly fanIn: ReadonlyMap<string, number>;
  readonly fanOut: ReadonlyMap<string, number>;
  readonly newEdgeIds: ReadonlySet<string> | null;
  readonly drawn: readonly AggregatedEdge[];
}): ArchifyBox[] {
  const { compiledBoxes, groupById, allFindings, enrichment, ownersConfigured, fanIn, fanOut, newEdgeIds, drawn } = input;
  return compiledBoxes.flatMap((cb) => {
    const g = groupById.get(cb.id);
    if (!g) return [];
    const counts = countByCategory(allFindings, g.id);
    const roleInfo = roleForGroup(g, enrichment);
    const isNew = newEdgeIds ? drawn.some((e) => newEdgeIds.has(e.id) && (e.from === g.id || e.to === g.id)) : false;
    return [{
      id: g.id, label: g.label, sublabel: clipText(roleInfo.role ?? cb.sublabel, ARCHIFY_LIMITS.boxSublabel), kind: g.kind, layer: LAYER_META[g.layer].label,
      x: cb.x, y: cb.y, width: cb.width, height: cb.height, path: g.path, fileCount: g.fileCount, loc: g.loc,
      fanIn: fanIn.get(g.id) ?? 0, fanOut: fanOut.get(g.id) ?? 0, instability: g.instability,
      readingWeight: g.readingWeight, entryFiles: g.entryFiles, plainRole: roleInfo.role,
      roleSource: roleInfo.source, cohesion: roleInfo.cohesion, health: boxHealthOf(counts, roleInfo.cohesion),
      isNew, childCount: g.childSubBuckets > 1 ? g.childSubBuckets : 0, uncovered: ownersConfigured && !g.owner,
      ownerId: g.owner?.id ?? null, ownerJob: g.owner?.job ?? null, files: g.files, findingsCount: counts.total,
      importCycleCount: counts.importCycle, cycleCount: counts.cycle, hubCount: 0, hotspotCount: counts.hotspot,
      leakCount: 0, boundaryCount: counts.boundary, stableViolationCount: counts.stable,
      duplicateCount: counts.duplicate, undrawnCount: 0,
    }];
  });
}

function buildCompiledRoutes(input: {
  readonly compiledEdges: readonly CompiledArchitectureLayout['edges'][number][];
  readonly drawn: readonly AggregatedEdge[];
  readonly violatingEdgeIds: ReadonlySet<string>;
  readonly importCyclePairs: ReadonlySet<string>;
  readonly cycleEdgePairs: ReadonlySet<string>;
  readonly stableEdgeIds: ReadonlySet<string>;
  readonly newEdgeIds: ReadonlySet<string> | null;
}): ArchifyRoute[] {
  const drawnById = new Map(input.drawn.map((e) => [e.id, e]));
  return input.compiledEdges.map((ce) => {
    const agg = drawnById.get(ce.id) ?? input.drawn.find((e) => e.from === ce.from && e.to === ce.to);
    return {
      id: ce.id,
      from: ce.from,
      to: ce.to,
      label: agg ? `${agg.weight} ${agg.weight === 1 ? 'import' : 'imports'}` : ce.label,
      kind: resolveRouteKind(ce.id, input.violatingEdgeIds, input.importCyclePairs, input.cycleEdgePairs, input.stableEdgeIds),
      weight: agg?.weight ?? 1,
      isNew: input.newEdgeIds ? input.newEdgeIds.has(ce.id) : false,
      points: ce.points,
      labelRect: ce.labelRect,
      evidence: agg?.evidence ?? [],
    };
  });
}

function resolveLayout(
  groups: readonly ModuleGroup[],
  drawn: readonly AggregatedEdge[],
  emphasis: ReadonlySet<string>,
  compiledLayout: CompiledArchitectureLayout | null | undefined,
  skipCompile: boolean | undefined,
): CompiledArchitectureLayout {
  if (skipCompile) return { viewBox: [640, 320], boxes: [], enclosures: [], edges: [] };
  if (compiledLayout) return compiledLayout;
  return fallbackArchitectureLayout(buildIrFromGroups(groups, drawn, emphasis));
}

/** Pure projection from static scan + Relay owners + SQLite decisions + Stage-2 enrichment to diagram & findings. */
export function buildArchifyWorkspace(input: {
  readonly scan: RawArchifyScan;
  readonly owners: readonly SubsystemOwner[];
  readonly ownersConfigured: boolean;
  readonly decisions: ReadonlyMap<string, FindingDecisionRecord>;
  readonly scopeId: string | null;
  readonly focusId: string | null;
  readonly now: number;
  readonly compiledLayout?: CompiledArchitectureLayout | null;
  readonly skipCompile?: boolean;
  readonly enrichment?: Stage2Enrichment | null;
  readonly previousSnapshot?: SnapshotFingerprint | null;
  readonly driftMode?: boolean;
}): BuiltArchifyWorkspace {
  const { scan, owners, ownersConfigured, decisions, scopeId, focusId, now } = input;
  const enrichment = input.enrichment ?? null;
  const view = buildMapView(scan, owners, scopeId, focusId);
  const { groups, moduleToGroup, edges, drawn, fanIn, fanOut } = view;
  const staticOut = buildStaticFindings(scan, moduleToGroup, drawn, decisions, now, scopeId);
  const boundaryOut = buildBoundaryFindings(scan, groups, moduleToGroup, decisions, now, scopeId);
  const stableOut = buildStableFindings(scan, moduleToGroup, decisions, now, scopeId);
  const rawFindings = [
    ...staticOut.findings,
    ...boundaryOut.findings,
    ...stableOut.findings,
    ...buildDuplicateFindings(scan, moduleToGroup, decisions, now, scopeId),
    ...buildUncoveredFindings(groups, ownersConfigured, decisions, now),
  ];

  const drift = computeArchitectureDrift(input.previousSnapshot ?? null, drawn.map((e) => e.id), rawFindings.map((f) => f.id));
  const newFindingIds = drift ? drift.newFindingIds : null;
  const newEdgeIds = drift ? drift.newEdgeIds : null;
  const allFindings = mergeStage2Findings(rawFindings, enrichment, decisions, now, scopeId, newFindingIds);
  const emphasis = new Set([...boundaryOut.violatingEdgeIds, ...staticOut.importCyclePairs, ...staticOut.cycleEdgePairs]);
  const compiled = resolveLayout(view.boxes, drawn, emphasis, input.compiledLayout, input.skipCompile);

  const boxes = buildCompiledBoxes({
    compiledBoxes: compiled.boxes, groupById: new Map(groups.map((g) => [g.id, g])), allFindings, enrichment,
    ownersConfigured, fanIn, fanOut, newEdgeIds, drawn,
  });
  const routes = buildCompiledRoutes({
    compiledEdges: compiled.edges, drawn, violatingEdgeIds: boundaryOut.violatingEdgeIds,
    importCyclePairs: staticOut.importCyclePairs, cycleEdgePairs: staticOut.cycleEdgePairs,
    stableEdgeIds: stableOut.stableEdgeIds, newEdgeIds,
  });
  const staticConcerns = buildStaticConcerns({
    owners,
    boxById: new Map(groups.map((g) => [g.id, { id: g.id, label: g.label, path: g.path }])),
    edges: edges.map((e) => ({ ...e, boundaryBreak: boundaryOut.violatingEdgeIds.has(e.id) })),
    duplicates: scan.duplicates ?? [],
    moduleToBox: moduleToGroup,
  });
  const concerns = mergeConcerns(staticConcerns, enrichment ? enrichment.concerns : []);

  return {
    diagram: {
      status: 'ready',
      scannedAt: scan.scannedAt,
      commitSha: scan.commitSha,
      scanMs: scan.scanMs,
      language: scan.language,
      unreadLanguages: [...(scan.unreadLanguages ?? [])],
      error: null,
      scopeId,
      focusId,
      driftMode: Boolean(input.driftMode),
      drift: drift ? drift.summary : null,
      stage2: enrichment ? enrichment.progress : null,
      stats: buildDiagramStats(scan, allFindings, concerns, view),
      viewBox: compiled.viewBox,
      enclosures: compiled.enclosures,
      boxes,
      routes,
      otherAreas: view.hidden.slice(0, ARCHIFY_LIMITS.otherAreas).map(({ id, label, fileCount }) => ({ id, label, fileCount })),
      concerns,
      suggestedQuestions: buildSuggestedQuestions(view.boxes, allFindings, drawn),
    },
    findings: allFindings,
  };
}
