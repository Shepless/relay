// Pure finding normalization, canonical guardrail boundary detection, duplicate/stability rules, and Stage-2 merging.
import {
  ARCHIFY_LIMITS,
  FINDING_CATEGORY_META,
  type ArchifyConcernView,
  type ArchifyFinding,
  type ArchifyFindingCategory,
  type ArchifyStage2Progress,
  type SubsystemOwner,
} from '@relay-v3/contract';
import { matchSource } from '../guardrails/match';
import { rulesFor } from '../guardrails/rules';
import type { RawCallIndex } from './archify-callgraph';
import type { ArchifyComponentKind } from './archify-compile';
import type { DuplicateBlockFinding } from './archify-duplicates';
import {
  boundedId, cleanIds, cleanLocations, clipText, defaultWhyForCategory, isNoisePath, normalizeArchitectureText,
} from './archify-normalize';
import { detectStableDependencyViolations, type LayerId } from './archify-rules';

const LIMITS = ARCHIFY_LIMITS.finding;

export interface RawArchifyModule {
  readonly id: string;
  readonly label: string;
  readonly path: string;
  readonly files: number;
  readonly loc: number;
  readonly fanIn: number;
  readonly fanOut: number;
  readonly instability?: number;
  readonly entry?: readonly string[];
}

export interface RawArchifyEdgeEvidence {
  readonly file: string;
  readonly line: number;
  readonly to: string;
}

export interface RawArchifyEdge {
  readonly from: string;
  readonly to: string;
  readonly weight: number;
  readonly kinds?: Readonly<Record<string, number>>;
  readonly evidence?: readonly RawArchifyEdgeEvidence[];
}

export interface RawArchifyGraph {
  readonly repository?: { readonly language?: string; readonly revision?: string };
  readonly modules: readonly RawArchifyModule[];
  readonly edges: readonly RawArchifyEdge[];
  readonly fileModules?: Readonly<Record<string, string>>;
}

export interface RawArchifyDiagnostic {
  readonly id: string;
  readonly code: string;
  readonly dimension?: string;
  readonly severity: 'error' | 'warning' | 'info';
  readonly message: string;
  readonly subject?: {
    readonly file?: string;
    readonly module?: string;
    readonly function?: string;
    readonly line?: number;
    readonly endLine?: number;
    readonly modules?: readonly string[];
    readonly files?: readonly string[];
  };
  readonly evidence?: Record<string, unknown>;
  readonly supportedFixes?: readonly string[];
}

export interface RawArchifyFindings {
  readonly diagnostics: readonly RawArchifyDiagnostic[];
}

export interface GuardrailBoundaryHit {
  readonly id: string;
  readonly kind: 'outside' | 'pure';
  readonly ownerId: string;
  readonly ownerJob: string;
  readonly ownerPath: string;
  readonly pattern: string;
  readonly file: string;
  readonly line: number;
}

export interface RawArchifyScan {
  readonly commitSha: string | null;
  readonly scannedAt: number;
  readonly scanMs: number;
  readonly language: string | null;
  readonly filesCount: number;
  /** Files shown by folder only, because their dependencies could not be read. */
  readonly omittedFiles?: number;
  readonly unreadLanguages?: readonly { readonly language: string; readonly files: number; readonly reason: string }[];
  readonly moduleGraph: RawArchifyGraph;
  readonly findings: RawArchifyFindings;
  readonly duplicates?: readonly DuplicateBlockFinding[];
  readonly duplicatesTotal?: number;
  readonly boundaryViolations?: readonly GuardrailBoundaryHit[];
  readonly callIndex?: RawCallIndex;
}

export interface Stage2ModuleRole {
  readonly plainRole: string;
  readonly subsystem: string | null;
  readonly cohesion: 'clean' | 'mixed' | 'god';
}

export interface Stage2FindingUpgrade {
  readonly category: ArchifyFindingCategory;
  readonly severity: 'error' | 'warning' | 'info';
  readonly title: string;
  readonly summary: string;
  readonly whyItMatters: string | null;
  readonly howToFix: string;
  readonly verify: string | null;
  readonly provenance: 'static' | 'static+ai' | 'ai';
  readonly boxIds: readonly string[];
  readonly edgeIds: readonly string[];
  readonly where: readonly { readonly file: string; readonly line: number; readonly endLine?: number | null }[];
  readonly suppressedAsExpected: boolean;
}

export interface Stage2Enrichment {
  readonly roles: ReadonlyMap<string, Stage2ModuleRole>;
  readonly concerns: readonly ArchifyConcernView[];
  readonly findingUpgrades: ReadonlyMap<string, Stage2FindingUpgrade>;
  readonly progress: ArchifyStage2Progress | null;
}

export interface FindingDecisionRecord {
  readonly status: 'open' | 'ignored';
  readonly reason: string | null;
  readonly expiresAt: number | null;
}

export interface AggregatedEdge {
  readonly id: string;
  readonly from: string;
  readonly to: string;
  weight: number;
  readonly evidence: RawArchifyEdgeEvidence[];
}

export interface ModuleGroup {
  readonly id: string;
  readonly label: string;
  readonly path: string;
  readonly layer: LayerId;
  readonly kind: ArchifyComponentKind;
  readonly files: string[];
  readonly entryFiles: string[];
  readonly fileCount: number;
  readonly loc: number;
  readonly rawFanIn: number;
  readonly rawFanOut: number;
  readonly instability: number;
  readonly readingWeight: number;
  readonly childSubBuckets: number;
  readonly memberIds: string[];
  readonly owner: SubsystemOwner | null;
}

export function normalizePath(value: string): string {
  return value.replaceAll('\\', '/').replace(/^\.\//, '').replace(/\/+$/, '');
}

export function pathMatches(filePath: string, ownerPath: string): boolean {
  const file = normalizePath(filePath);
  const owned = normalizePath(ownerPath);
  if (!owned) return false;
  return file === owned || file.startsWith(`${owned}/`);
}

export function titleCaseSegment(segment: string): string {
  if (!segment) return '';
  const cleaned = segment.replace(/[-_]+/g, ' ').trim();
  return cleaned.charAt(0).toUpperCase() + cleaned.slice(1);
}

function friendlyModuleLabel(modPath: string, fallback: string): string {
  const clean = normalizePath(modPath);
  if (!clean || clean === '.') return fallback || 'Root';
  const parts = clean.split('/').filter((p) => p !== 'src');
  if (parts[0] === 'packages' && parts.length === 2) return titleCaseSegment(parts[1]!);
  if (parts[0] === 'packages' && parts.length >= 3) return `${titleCaseSegment(parts[1]!)} / ${parts[2]}`;
  return parts.slice(-2).map(titleCaseSegment).join(' / ') || fallback;
}

export function cleanEvidence(list?: readonly RawArchifyEdgeEvidence[]): RawArchifyEdgeEvidence[] {
  const all = (list ?? []).map((ev) => ({ file: ev.file, line: ev.line, to: ev.to }));
  const prod = all.filter((ev) => !isNoisePath(ev.file) && !isNoisePath(ev.to));
  return (prod.length ? prod : all).slice(0, 12);
}

function recordRuleHits(
  hits: GuardrailBoundaryHit[],
  seen: Set<string>,
  kind: 'outside' | 'pure',
  owners: readonly SubsystemOwner[],
  file: string,
  line: number,
  pattern: string,
): void {
  for (const owner of owners) {
    const key = `${kind}:${owner.id}:${file}:${pattern}`;
    if (seen.has(key)) continue;
    seen.add(key);
    hits.push({
      id: boundedId(`BOUNDARY-${kind === 'pure' ? 'PURE' : 'OUT'}-${owner.id}-${file}-${pattern}`),
      kind,
      ownerId: owner.id,
      ownerJob: owner.job,
      ownerPath: owner.paths[0] ?? file,
      pattern,
      file,
      line,
    });
  }
}

/**
 * Evaluates Relay's canonical guardrail boundary rules (`rulesFor` + `matchSource`) over pinned source files.
 * Flags protected patterns used outside their owner paths and forbidden patterns inside pure roots,
 * without falsely flagging ordinary public imports into a module folder.
 */
export function detectGuardrailBoundaryViolations(
  files: readonly string[],
  /** Hands the file's text to `visit` in bounded pieces, each with the line it starts on. */
  readSource: (relPath: string, visit: (text: string, firstLine: number) => void) => void,
  owners: readonly SubsystemOwner[],
): GuardrailBoundaryHit[] {
  if (!owners.length) return [];
  const hits: GuardrailBoundaryHit[] = [];
  const seen = new Set<string>();
  for (const rawFile of files) {
    const file = normalizePath(rawFile);
    if (!file || isNoisePath(file)) continue;
    const { outside, pure } = rulesFor(file, owners);
    const patterns = [...new Set([...outside.keys(), ...pure.keys()])];
    if (!patterns.length) continue;
    readSource(file, (text, firstLine) => {
      for (const occ of matchSource(file, text, patterns).occurrences) {
        const line = firstLine + occ.line - 1;
        const outsideList = outside.get(occ.pattern);
        if (outsideList) recordRuleHits(hits, seen, 'outside', outsideList, file, line, occ.pattern);
        const pureList = pure.get(occ.pattern);
        if (pureList) recordRuleHits(hits, seen, 'pure', pureList, file, line, occ.pattern);
      }
    });
  }
  return hits;
}

function categoryOfCode(code: string): ArchifyFindingCategory | null {
  if (code === 'coupling/import-cycle') return 'import_cycle';
  if (code.includes('cycle')) return 'cycle';
  if (code.includes('complexity')) return 'hotspot';
  if (code.includes('boundary')) return 'boundary';
  return null;
}

function isNoiseDiagnostic(diag: RawArchifyDiagnostic, locations: readonly ArchifyFinding['where'][number][]): boolean {
  if (diag.subject?.file && isNoisePath(diag.subject.file)) return true;
  if (diag.subject?.files?.length && diag.subject.files.every(isNoisePath)) return true;
  if (locations.length > 0 && locations.every((l) => isNoisePath(l.file))) return true;
  return false;
}

function cleanFindingSummary(raw: string): string {
  const cleaned = raw
    .replace(/\s*See\s+[\w/-]+\s+for\s+whether\s+any\s+file\s+actually\s+cycles\.?/gi, '')
    .replace(/\.<locals>\./g, ' → ');
  return normalizeArchitectureText(cleaned, LIMITS.summary);
}

function shortFile(file?: string): string {
  if (!file) return '';
  const clean = normalizePath(file);
  const parts = clean.split('/');
  return parts.length > 2 ? parts.slice(-2).join('/') : clean;
}

function resolveModuleLabel(modId: string, moduleLabels: ReadonlyMap<string, string>): string {
  return moduleLabels.get(modId) ?? friendlyModuleLabel(modId, modId);
}

function moduleCycleTitle(subj: RawArchifyDiagnostic['subject'], moduleLabels: ReadonlyMap<string, string>): string | null {
  if (!subj) return null;
  if (subj.modules && subj.modules.length >= 2) {
    const first = resolveModuleLabel(subj.modules[0]!, moduleLabels);
    const second = resolveModuleLabel(subj.modules[1]!, moduleLabels);
    const extra = subj.modules.length > 2 ? ` (+${subj.modules.length - 2})` : '';
    return `Circular dependency: ${first} ↔ ${second}${extra}`;
  }
  if (subj.module) return `Circular dependency in ${resolveModuleLabel(subj.module, moduleLabels)}`;
  return null;
}

function fileCycleTitle(diag: RawArchifyDiagnostic): string {
  const ev = diag.evidence as { cycle?: readonly string[]; chain?: readonly string[] } | undefined;
  const chain = ev?.cycle ?? ev?.chain ?? diag.subject?.files ?? [];
  if (chain.length >= 2) return `Circular import: ${shortFile(chain[0])} ↔ ${shortFile(chain[1])}`;
  if (diag.subject?.file) return `Circular import involving ${shortFile(diag.subject.file)}`;
  return 'Circular dependency';
}

function boundaryTitle(subj: RawArchifyDiagnostic['subject']): string {
  const b = (subj as { boundary?: { from?: string; to?: string } } | undefined)?.boundary;
  return b?.from && b?.to ? `Boundary violation: ${b.from} → ${b.to}` : 'Boundary violation';
}

function titleOfDiagnostic(
  diag: RawArchifyDiagnostic,
  category: ArchifyFindingCategory,
  moduleLabels: ReadonlyMap<string, string>,
): string {
  if (category === 'import_cycle') return fileCycleTitle(diag);
  if (category === 'cycle') return moduleCycleTitle(diag.subject, moduleLabels) ?? fileCycleTitle(diag);
  if (category === 'hotspot') return diag.subject?.function ? `Complex function: ${diag.subject.function.replace(/\.<locals>\./g, ' → ')}` : 'Complex function';
  if (category === 'boundary') return boundaryTitle(diag.subject);
  return diag.code;
}

function diagnosticBoxes(
  diag: RawArchifyDiagnostic,
  moduleToGroup: ReadonlyMap<string, string>,
  fileModules: Readonly<Record<string, string>>,
): string[] {
  const ids = new Set<string>();
  const addMod = (modId?: string) => {
    if (!modId) return;
    const g = moduleToGroup.get(modId);
    if (g) ids.add(g);
  };
  addMod(diag.subject?.module);
  for (const m of diag.subject?.modules ?? []) addMod(m);
  if (diag.subject?.file) addMod(fileModules[diag.subject.file]);
  for (const f of diag.subject?.files ?? []) addMod(fileModules[f]);
  return [...ids];
}

function diagnosticLocations(diag: RawArchifyDiagnostic): ArchifyFinding['where'] {
  const out: { file: string; line: number; endLine?: number }[] = [];
  if (diag.subject?.file) {
    out.push({
      file: diag.subject.file,
      line: diag.subject.line ?? 1,
      ...(diag.subject.endLine ? { endLine: diag.subject.endLine } : {}),
    });
  }
  const ev = diag.evidence as { imports?: readonly { file?: string; line?: number }[] } | undefined;
  for (const imp of ev?.imports ?? []) {
    if (imp.file && out.length < 8) out.push({ file: imp.file, line: imp.line ?? 1 });
  }
  return out;
}

/** Every finding passes here: it is cut to what the contract holds, then the owner's decision is applied. */
function applyDecision(
  finding: Omit<ArchifyFinding, 'status' | 'ignoreReason' | 'expiresAt'>,
  decisions: ReadonlyMap<string, FindingDecisionRecord>,
  now: number,
): ArchifyFinding {
  const id = boundedId(finding.id);
  const dec = decisions.get(id);
  const ignored = dec?.status === 'ignored' && (dec.expiresAt === null || dec.expiresAt > now);
  const snippets = new Map(finding.where.map((w) => [`${w.file}:${w.line}`, w.snippet]));
  return {
    ...finding,
    id,
    title: clipText(finding.title, LIMITS.title) || finding.code,
    summary: clipText(finding.summary, LIMITS.summary),
    whyItMatters: clipText(finding.whyItMatters, LIMITS.whyItMatters) || null,
    howToFix: clipText(finding.howToFix, LIMITS.howToFix),
    verify: clipText(finding.verify, LIMITS.verify) || null,
    boxIds: cleanIds(finding.boxIds, null, LIMITS.boxes),
    edgeIds: cleanIds(finding.edgeIds, null, LIMITS.edges, ARCHIFY_LIMITS.edgeId),
    where: cleanLocations(finding.where, null, LIMITS.where).map((w) => {
      const snippet = snippets.get(`${w.file}:${w.line}`);
      return snippet ? { ...w, snippet } : w;
    }),
    status: ignored ? 'ignored' : 'open',
    ignoreReason: ignored ? dec.reason : null,
    expiresAt: ignored ? dec.expiresAt : null,
  };
}

function diagnosticInScope(
  diag: RawArchifyDiagnostic,
  where: readonly ArchifyFinding['where'][number][],
  scopeId: string,
  modulePaths: ReadonlyMap<string, string>,
): boolean {
  const modMatch = (id?: string) => {
    if (!id) return false;
    const p = modulePaths.get(id);
    return p ? pathMatches(p, scopeId) : pathMatches(id, scopeId);
  };
  if (modMatch(diag.subject?.module)) return true;
  if (diag.subject?.modules?.some(modMatch)) return true;
  if (diag.subject?.file && pathMatches(diag.subject.file, scopeId)) return true;
  if (diag.subject?.files?.some((f) => pathMatches(f, scopeId))) return true;
  return where.some((w) => pathMatches(w.file, scopeId));
}

function expandCycleEdges(
  groups: readonly ReadonlySet<string>[],
  edges: readonly AggregatedEdge[],
): Set<string> {
  const out = new Set<string>();
  for (const edge of edges) {
    if (edge.from === edge.to) continue;
    if (groups.some((g) => g.has(edge.from) && g.has(edge.to))) out.add(edge.id);
  }
  return out;
}

function toStaticFinding(
  diag: RawArchifyDiagnostic,
  category: ArchifyFindingCategory,
  boxIds: string[],
  where: ArchifyFinding['where'],
  moduleLabels: ReadonlyMap<string, string>,
  decisions: ReadonlyMap<string, FindingDecisionRecord>,
  now: number,
): ArchifyFinding {
  const severity: ArchifyFinding['severity'] = category === 'import_cycle' || category === 'boundary'
    ? 'error'
    : category === 'cycle'
      ? 'warning'
      : diag.severity === 'error'
        ? 'warning'
        : diag.severity;
  return applyDecision({
    id: diag.id,
    code: diag.code,
    category,
    severity,
    title: titleOfDiagnostic(diag, category, moduleLabels),
    summary: cleanFindingSummary(diag.message),
    whyItMatters: defaultWhyForCategory(category),
    howToFix: normalizeArchitectureText(diag.supportedFixes?.[0] ?? 'Inspect the cited files and simplify the dependency or function.', LIMITS.howToFix),
    verify: null,
    provenance: 'static',
    boxIds,
    edgeIds: [],
    where,
    proposal: null,
  }, decisions, now);
}

export function buildStaticFindings(
  scan: RawArchifyScan,
  moduleToGroup: ReadonlyMap<string, string>,
  drawn: readonly AggregatedEdge[],
  decisions: ReadonlyMap<string, FindingDecisionRecord>,
  now: number,
  scopeId: string | null,
): { readonly findings: ArchifyFinding[]; readonly cycleEdgePairs: Set<string>; readonly importCyclePairs: Set<string> } {
  const fileModules = scan.moduleGraph.fileModules ?? {};
  const moduleLabels = new Map(scan.moduleGraph.modules.map((m) => [m.id, friendlyModuleLabel(m.path, m.label || m.id)]));
  const modulePaths = new Map(scan.moduleGraph.modules.map((m) => [m.id, m.path]));
  const cycleGroups: Set<string>[] = [];
  const importCycleGroups: Set<string>[] = [];
  const findings: ArchifyFinding[] = [];
  for (const diag of scan.findings.diagnostics) {
    const category = categoryOfCode(diag.code);
    if (!category) continue;
    const where = diagnosticLocations(diag);
    if (isNoiseDiagnostic(diag, where)) continue;
    const boxIds = diagnosticBoxes(diag, moduleToGroup, fileModules);
    if (scopeId && boxIds.length === 0 && !diagnosticInScope(diag, where, scopeId, modulePaths)) continue;
    if (boxIds.length >= 2) {
      if (category === 'import_cycle') importCycleGroups.push(new Set(boxIds));
      else if (category === 'cycle') cycleGroups.push(new Set(boxIds));
    }
    findings.push(toStaticFinding(diag, category, boxIds, where, moduleLabels, decisions, now));
  }
  return {
    findings,
    cycleEdgePairs: expandCycleEdges(cycleGroups, drawn),
    importCyclePairs: expandCycleEdges(importCycleGroups, drawn),
  };
}

function ownerBoxForPath(ownerPath: string, groups: readonly ModuleGroup[]): string | null {
  const norm = normalizePath(ownerPath);
  const hit = groups.find((g) => pathMatches(norm, g.path) || pathMatches(g.path, norm));
  return hit ? hit.id : null;
}

function toBoundaryFinding(
  hit: GuardrailBoundaryHit,
  boxIds: string[],
  edgeId: string | null,
  decisions: ReadonlyMap<string, FindingDecisionRecord>,
  now: number,
): ArchifyFinding {
  const isPure = hit.kind === 'pure';
  return applyDecision({
    id: hit.id,
    code: isPure ? 'relay/pure-boundary' : 'relay/boundary-violation',
    category: 'boundary',
    severity: 'error',
    title: isPure
      ? `Forbidden call "${hit.pattern}" in pure module`
      : `Uses protected "${hit.pattern}" outside ${hit.ownerJob}`,
    summary: isPure
      ? `${hit.file}:${hit.line} uses "${hit.pattern}", which is disallowed inside pure code owned by "${hit.ownerJob}".`
      : `${hit.file}:${hit.line} uses "${hit.pattern}", which belongs exclusively to "${hit.ownerJob}" (${hit.ownerPath}).`,
    whyItMatters: defaultWhyForCategory('boundary'),
    howToFix: isPure
      ? `Move the "${hit.pattern}" call to an outer edge module and pass the data into this pure function.`
      : `Route this use through the public interface of ${hit.ownerPath} or update your Modules list.`,
    verify: null,
    provenance: 'static',
    boxIds,
    edgeIds: edgeId ? [edgeId] : [],
    where: [{ file: hit.file, line: hit.line }],
    proposal: { job: hit.ownerJob, path: hit.ownerPath },
  }, decisions, now);
}

function resolveHitBoxes(
  hit: GuardrailBoundaryHit,
  groups: readonly ModuleGroup[],
  moduleToGroup: ReadonlyMap<string, string>,
  fileModules: Readonly<Record<string, string>>,
): { readonly boxIds: string[]; readonly edgeId: string | null } {
  const modId = fileModules[hit.file];
  const fromBox = (modId ? moduleToGroup.get(modId) : null) ?? ownerBoxForPath(hit.file, groups);
  const toBox = ownerBoxForPath(hit.ownerPath, groups);
  const boxIds = [...new Set([fromBox, toBox].filter((v): v is string => Boolean(v)))];
  const edgeId = fromBox && toBox && fromBox !== toBox ? `${fromBox}->${toBox}` : null;
  return { boxIds, edgeId };
}

/** Projects canonical guardrail boundary hits (computed via `rulesFor` + `matchSource`) into findings and diagram edges. */
export function buildBoundaryFindings(
  scan: RawArchifyScan,
  groups: readonly ModuleGroup[],
  moduleToGroup: ReadonlyMap<string, string>,
  decisions: ReadonlyMap<string, FindingDecisionRecord>,
  now: number,
  scopeId: string | null,
): { readonly findings: ArchifyFinding[]; readonly violatingEdgeIds: Set<string> } {
  const findings: ArchifyFinding[] = [];
  const violatingEdgeIds = new Set<string>();
  const fileModules = scan.moduleGraph.fileModules ?? {};
  for (const hit of scan.boundaryViolations ?? []) {
    if (scopeId && !pathMatches(hit.file, scopeId) && !pathMatches(hit.ownerPath, scopeId)) continue;
    const { boxIds, edgeId } = resolveHitBoxes(hit, groups, moduleToGroup, fileModules);
    if (edgeId) violatingEdgeIds.add(edgeId);
    findings.push(toBoundaryFinding(hit, boxIds, edgeId, decisions, now));
  }
  return { findings, violatingEdgeIds };
}

export function buildDuplicateFindings(
  scan: RawArchifyScan,
  moduleToGroup: ReadonlyMap<string, string>,
  decisions: ReadonlyMap<string, FindingDecisionRecord>,
  now: number,
  scopeId: string | null,
): ArchifyFinding[] {
  const out: ArchifyFinding[] = [];
  for (const dup of scan.duplicates ?? []) {
    const boxIds = [...new Set([moduleToGroup.get(dup.left.moduleId), moduleToGroup.get(dup.right.moduleId)].filter((v): v is string => Boolean(v)))];
    if (scopeId && boxIds.length === 0 && !pathMatches(dup.left.file, scopeId) && !pathMatches(dup.right.file, scopeId)) continue;
    out.push(applyDecision({
      id: dup.id,
      code: 'redundancy/duplicate-block',
      category: 'duplicate',
      severity: 'warning',
      title: `Duplicated logic: ${shortFile(dup.left.file)} & ${shortFile(dup.right.file)}`,
      summary: `${dup.lines} matching lines are duplicated across ${dup.left.file}:${dup.left.line} and ${dup.right.file}:${dup.right.line}.`,
      whyItMatters: defaultWhyForCategory('duplicate'),
      howToFix: 'Extract the shared behavior into one canonical helper and call it from both modules.',
      verify: null,
      provenance: 'static',
      boxIds,
      edgeIds: [],
      where: [
        { file: dup.left.file, line: dup.left.line, endLine: dup.left.endLine, snippet: dup.snippet },
        { file: dup.right.file, line: dup.right.line, endLine: dup.right.endLine },
      ],
      proposal: null,
    }, decisions, now));
  }
  return out;
}

export function buildStableFindings(
  scan: RawArchifyScan,
  moduleToGroup: ReadonlyMap<string, string>,
  decisions: ReadonlyMap<string, FindingDecisionRecord>,
  now: number,
  scopeId: string | null,
): { readonly findings: ArchifyFinding[]; readonly stableEdgeIds: Set<string> } {
  const nodeMap = new Map<string, { readonly id: string; readonly label: string; readonly fanIn: number; readonly instability: number }>();
  const modPaths = new Map<string, string>();
  for (const mod of scan.moduleGraph.modules) {
    if (isNoisePath(mod.path)) continue;
    const deg = mod.fanIn + mod.fanOut;
    const instability = deg > 0 ? Math.round((mod.fanOut / deg) * 1000) / 1000 : 0.5;
    nodeMap.set(mod.id, {
      id: mod.id,
      label: friendlyModuleLabel(mod.path, mod.label || mod.id),
      fanIn: mod.fanIn,
      instability,
    });
    modPaths.set(mod.id, mod.path);
  }
  const modEdges = scan.moduleGraph.edges.map((e) => ({
    id: `${e.from}->${e.to}`,
    from: e.from,
    to: e.to,
    evidence: cleanEvidence(e.evidence),
  }));
  const violations = detectStableDependencyViolations(nodeMap, modEdges).filter((v) => {
    if (!scopeId) return true;
    const fp = modPaths.get(v.fromId) ?? v.fromId;
    const tp = modPaths.get(v.toId) ?? v.toId;
    return pathMatches(fp, scopeId) || pathMatches(tp, scopeId);
  });
  const stableEdgeIds = new Set<string>();
  const findings = violations.map((v) => {
    const fromBox = moduleToGroup.get(v.fromId);
    const toBox = moduleToGroup.get(v.toId);
    const boxIds = [...new Set([fromBox, toBox].filter((x): x is string => Boolean(x)))];
    const mappedEdge = fromBox && toBox && fromBox !== toBox ? `${fromBox}->${toBox}` : null;
    if (mappedEdge) stableEdgeIds.add(mappedEdge);
    return applyDecision({
      id: v.id,
      code: 'coupling/stable-dependency',
      category: 'stable_dependency',
      severity: 'warning',
      title: `Core module ${v.fromLabel} depends on ${v.toLabel}`,
      summary: `${v.fromLabel} is heavily used across the codebase, yet imports the faster-changing module ${v.toLabel}.`,
      whyItMatters: defaultWhyForCategory('stable_dependency'),
      howToFix: `Invert this dependency by defining a narrow interface in ${v.fromLabel} and letting ${v.toLabel} implement or inject it.`,
      verify: null,
      provenance: 'static',
      boxIds,
      edgeIds: mappedEdge ? [mappedEdge] : [],
      where: v.evidence.slice(0, 4).map((e) => ({ file: e.file, line: e.line })),
      proposal: null,
    }, decisions, now);
  });
  return { findings, stableEdgeIds };
}

export function buildUncoveredFindings(
  groups: readonly ModuleGroup[],
  ownersConfigured: boolean,
  decisions: ReadonlyMap<string, FindingDecisionRecord>,
  now: number,
): ArchifyFinding[] {
  if (!ownersConfigured) return [];
  return groups.filter((g) => !g.owner).map((g) => applyDecision({
    id: `UNCOVERED-${g.id}`,
    code: 'relay/uncovered-folder',
    category: 'uncovered',
    severity: 'info',
    title: `No module owner for ${g.label}`,
    summary: `${g.path} (${g.fileCount} files) is not covered by any entry in your Modules list.`,
    whyItMatters: defaultWhyForCategory('uncovered'),
    howToFix: `Add ${g.path} to your Modules list in Project Settings so Relay can guard its boundaries.`,
    verify: null,
    provenance: 'static',
    boxIds: [g.id],
    edgeIds: [],
    where: g.files.slice(0, 3).map((file) => ({ file, line: 1 })),
    proposal: { job: `Owns ${g.label}`, path: g.path },
  }, decisions, now));
}

function applyUpgradeToStatic(
  f: ArchifyFinding,
  up: Stage2FindingUpgrade | undefined,
  isNew: boolean | undefined,
): ArchifyFinding | null {
  if (up?.suppressedAsExpected) return null;
  const driftFlag = isNew !== undefined ? { isNew } : {};
  const fallbackWhy = f.whyItMatters ?? defaultWhyForCategory(f.category);
  if (!up) return { ...f, whyItMatters: fallbackWhy, provenance: f.provenance ?? 'static', ...driftFlag };
  return {
    ...f,
    severity: up.severity,
    title: normalizeArchitectureText(up.title, LIMITS.title) || f.title,
    summary: normalizeArchitectureText(up.summary, LIMITS.summary) || f.summary,
    whyItMatters: up.whyItMatters ? normalizeArchitectureText(up.whyItMatters, LIMITS.whyItMatters) : fallbackWhy,
    howToFix: normalizeArchitectureText(up.howToFix, LIMITS.howToFix) || f.howToFix,
    verify: up.verify ? normalizeArchitectureText(up.verify, LIMITS.verify) : null,
    provenance: 'static+ai',
    ...driftFlag,
  };
}

function upgradeInScope(up: Stage2FindingUpgrade, scopeId: string | null): boolean {
  if (!scopeId) return true;
  return up.boxIds.some((b) => pathMatches(b, scopeId)) || up.where.some((w) => pathMatches(w.file, scopeId));
}

function toSemanticFinding(
  id: string,
  up: Stage2FindingUpgrade,
  decisions: ReadonlyMap<string, FindingDecisionRecord>,
  now: number,
  isNew: boolean | undefined,
): ArchifyFinding {
  return applyDecision({
    id,
    code: `ai/${up.category}`,
    category: up.category,
    severity: up.severity,
    title: normalizeArchitectureText(up.title, LIMITS.title) || FINDING_CATEGORY_META[up.category].label,
    summary: normalizeArchitectureText(up.summary, LIMITS.summary),
    whyItMatters: up.whyItMatters ? normalizeArchitectureText(up.whyItMatters, LIMITS.whyItMatters) : defaultWhyForCategory(up.category),
    howToFix: normalizeArchitectureText(up.howToFix, LIMITS.howToFix),
    verify: up.verify ? normalizeArchitectureText(up.verify, LIMITS.verify) : null,
    provenance: 'ai',
    ...(isNew !== undefined ? { isNew } : {}),
    boxIds: [...up.boxIds],
    edgeIds: [...up.edgeIds],
    where: up.where.map((w) => ({ file: w.file, line: w.line, ...(w.endLine ? { endLine: w.endLine } : {}) })),
    proposal: null,
  }, decisions, now);
}

export function mergeStage2Findings(
  base: readonly ArchifyFinding[],
  enrichment: Stage2Enrichment | null,
  decisions: ReadonlyMap<string, FindingDecisionRecord>,
  now: number,
  scopeId: string | null,
  newFindingIds: ReadonlySet<string> | null,
): ArchifyFinding[] {
  const upgrades = enrichment?.findingUpgrades;
  const seen = new Set(base.map((f) => f.id));
  const isNewOf = (id: string) => (newFindingIds ? newFindingIds.has(id) : undefined);
  const merged = base
    .map((f) => applyUpgradeToStatic(f, upgrades?.get(f.id), isNewOf(f.id)))
    .filter((f): f is ArchifyFinding => f !== null);
  if (!upgrades) return merged;
  for (const [id, up] of upgrades.entries()) {
    if (seen.has(id) || up.suppressedAsExpected || up.provenance !== 'ai' || !upgradeInScope(up, scopeId)) continue;
    merged.push(toSemanticFinding(id, up, decisions, now, isNewOf(id)));
  }
  return merged;
}
