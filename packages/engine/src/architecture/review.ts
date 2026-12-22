// Pure helpers for incremental plain-English architecture review: JSON parsing, jargon/markdown sanitization,
// and deterministic sub-folder flow steps.
import type { RpcOutput } from '@relay-v3/contract';
import { groupTone, type ArchitectureScanSnapshot } from './scanner';

type ArchitectureTone = 'calm' | 'watch' | 'trouble';
type PartInput = ArchitectureScanSnapshot['parts'][number];
type FileInput = ArchitectureScanSnapshot['files'][number];
type FlowStepOutput = NonNullable<RpcOutput<'architecture.get'>['parts'][number]['flowSteps']>[number];
export type ArchitectureTier = NonNullable<RpcOutput<'architecture.get'>['tiers']>[number];
export type ArchitectureRole = NonNullable<RpcOutput<'architecture.get'>['roles']>[number];
export type ArchitectureFlow = NonNullable<RpcOutput<'architecture.get'>['flows']>[number];
export type ArchitecturePattern = NonNullable<RpcOutput<'architecture.get'>['patterns']>[number];

export interface ArchitectureSemanticFinding {
  readonly key: string;
  readonly kind: 'pattern_drift' | 'duplicated_logic' | 'boundary_leak' | 'mixed_responsibilities';
  readonly label: string;
  readonly severity: 'trouble' | 'watch' | 'info';
  readonly subject: string;
  readonly path: string;
  readonly why: string;
  readonly linkedFiles: readonly string[];
}

export interface StoredBlueprintRole {
  readonly id: string;
  readonly tierId: string;
  readonly kind: ArchitectureRole['kind'];
  readonly optional: boolean;
  readonly name: string;
  readonly summary: string;
  readonly overview?: string;
  readonly paths: readonly string[];
  readonly owns: ArchitectureRole['owns'];
  readonly staysOutOf: ArchitectureRole['staysOutOf'];
  readonly flowSteps: ArchitectureRole['flowSteps'];
  readonly patternIds: readonly string[];
  readonly partId?: string | null;
}

interface ArchitectureFlowStepReview {
  readonly order: number;
  readonly folder: string;
  readonly name: string;
  readonly summary: string;
}

export interface ArchitecturePartReview {
  readonly summary: string;
  readonly overview: string;
  readonly flowSteps: readonly ArchitectureFlowStepReview[];
}

export interface ArchitectureReviewData {
  readonly reviewCommitId: string | null;
  readonly reviewedAt: number;
  readonly model: string | null;
  readonly systemSummary: string;
  readonly parts: Readonly<Record<string, ArchitecturePartReview>>;
  readonly findings: Readonly<Record<string, string>>;
  readonly blueprintVersion?: number;
  readonly tiers?: readonly ArchitectureTier[];
  readonly roles?: readonly StoredBlueprintRole[];
  readonly flows?: readonly ArchitectureFlow[];
  readonly patterns?: readonly ArchitecturePattern[];
  readonly semanticFindings?: readonly ArchitectureSemanticFinding[];
}

const MAX_FLOW_STEPS = 6;
const MAX_SYSTEM_SUMMARY_CHARS = 320;
const MAX_PART_SUMMARY_CHARS = 120;
const MAX_PART_OVERVIEW_CHARS = 360;
const MAX_FINDING_WHY_CHARS = 220;

const JARGON_REPLACEMENTS: readonly (readonly [RegExp, string])[] = [
  [/\bcyclomatic complexity\b/gi, 'branching logic'],
  [/\bstrongly connected components?\b/gi, 'import loops'],
  [/\b(?:SCC|Tarjan)\b/g, 'import loop'],
  [/\bAST\b/g, 'code structure'],
  [/\bhigh coupling\b/gi, 'tight links'],
  [/\btightly coupled\b/gi, 'closely linked'],
  [/\blow cohesion\b/gi, 'mixed jobs'],
  [/\bcoupling\b/gi, 'links'],
  [/\bcohesion\b/gi, 'focus'],
  [/\bmonolithic\b/gi, 'oversized'],
  [/\bfan-in\b/gi, 'callers'],
  [/\bfan-out\b/gi, 'dependencies'],
  [/\bheuristics?\b/gi, 'checks'],
];

const toneRank = (tone: ArchitectureTone): number => (tone === 'trouble' ? 2 : tone === 'watch' ? 1 : 0);

/** Strips Markdown syntax, replaces architecture jargon with plain English, collapses whitespace, and caps length. */
export function sanitizePlainEnglish(raw: unknown, maxChars: number, maxSentences?: number): string {
  if (typeof raw !== 'string') return '';
  let text = raw
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/[*_`#]+/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  for (const [pattern, replacement] of JARGON_REPLACEMENTS) text = text.replace(pattern, replacement);
  text = text.replace(/\s+/g, ' ').trim();
  if (maxSentences !== undefined && maxSentences > 0) text = capSentences(text, maxSentences);
  if (text.length <= maxChars) return text;
  const sliced = text.slice(0, maxChars - 1).replace(/\s+\S*$/, '').trim();
  return `${sliced || text.slice(0, maxChars - 1)}…`;
}

function capSentences(text: string, maxSentences: number): string {
  const parts = text.split(/(?<=[.!?])\s+/).filter(Boolean);
  return parts.length <= maxSentences ? text : parts.slice(0, maxSentences).join(' ');
}

function humanizeFolder(folder: string): string {
  const leaf = folder.replace(/\/+$/, '').split('/').at(-1) ?? folder;
  return leaf.split(/[-_]+/).filter(Boolean).map((w) => (w[0] ? w[0].toUpperCase() + w.slice(1) : w)).join(' ') || 'Root';
}

function folderLabel(folder: string): string {
  return !folder || folder === '.' ? 'root' : folder.endsWith('/') ? folder : `${folder}/`;
}

/** Deterministic sub-folder flow steps for a part's drill-down, enriched by AI text when available. */
export function buildPartFlowSteps(
  part: PartInput,
  allFiles: readonly FileInput[],
  aiSteps?: readonly ArchitectureFlowStepReview[],
): FlowStepOutput[] {
  const owned = allFiles.filter((file) => file.partId === part.id);
  const byFolder = new Map<string, FileInput[]>();
  for (const file of owned) {
    const key = folderLabel(file.folder);
    const list = byFolder.get(key) ?? [];
    list.push(file);
    byFolder.set(key, list);
  }
  const aiByFolder = new Map((aiSteps ?? []).map((step) => [folderLabel(step.folder), step]));
  const sorted = [...byFolder.entries()]
    .filter(([key]) => key !== 'root' || byFolder.size === 1)
    .sort((a, b) => b[1].length - a[1].length || a[0].localeCompare(b[0]))
    .slice(0, MAX_FLOW_STEPS);

  return sorted.map(([folder, files], index) => {
    const ai = aiByFolder.get(folder);
    const troubleCount = files.filter((file) => file.tone === 'trouble').length;
    const watchCount = files.filter((file) => file.tone === 'watch').length;
    const tone = groupTone(files.length, troubleCount, watchCount);
    const top = [...files].sort((a, b) => toneRank(b.tone) - toneRank(a.tone) || b.lines - a.lines)[0] ?? null;
    const statusLabel = tone === 'calm' ? 'Clean' : top ? top.name : `${files.length} files`;
    const fallbackSummary = `${files.length} ${files.length === 1 ? 'file' : 'files'} inside ${folder}`;
    return {
      order: index + 1,
      folder,
      name: ai?.name || humanizeFolder(folder),
      summary: ai?.summary || fallbackSummary,
      tone,
      statusLabel,
      topFile: top?.path ?? null,
    };
  });
}

/** Extracts the first JSON object from raw or fenced model output. */
export function extractJsonObject(raw: string): Record<string, unknown> | null {
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(raw);
  const candidate = (fenced?.[1] ?? raw).trim();
  const start = candidate.indexOf('{');
  const end = candidate.lastIndexOf('}');
  if (start === -1 || end <= start) return null;
  try {
    const parsed: unknown = JSON.parse(candidate.slice(start, end + 1));
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

function parseFlowSteps(raw: unknown): ArchitectureFlowStepReview[] {
  if (!Array.isArray(raw)) return [];
  const out: ArchitectureFlowStepReview[] = [];
  for (const item of raw.slice(0, MAX_FLOW_STEPS)) {
    if (!item || typeof item !== 'object') continue;
    const entry = item as Record<string, unknown>;
    const folder = typeof entry.folder === 'string' && entry.folder.trim() ? folderLabel(entry.folder.trim()) : '';
    const name = sanitizePlainEnglish(entry.name, 48, 1);
    const summary = sanitizePlainEnglish(entry.summary, MAX_PART_SUMMARY_CHARS, 1);
    if (!folder || !name) continue;
    out.push({ order: out.length + 1, folder, name, summary });
  }
  return out;
}

function parsePartReviews(raw: unknown, validPartIds: ReadonlySet<string>): Record<string, ArchitecturePartReview> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const result: Record<string, ArchitecturePartReview> = {};
  for (const [id, value] of Object.entries(raw as Record<string, unknown>)) {
    if (!validPartIds.has(id) || !value || typeof value !== 'object') continue;
    const entry = value as Record<string, unknown>;
    const summary = sanitizePlainEnglish(entry.summary, MAX_PART_SUMMARY_CHARS, 1);
    const overview = sanitizePlainEnglish(entry.overview, MAX_PART_OVERVIEW_CHARS, 2);
    const flowSteps = parseFlowSteps(entry.flowSteps);
    if (summary || overview || flowSteps.length > 0) result[id] = { summary, overview, flowSteps };
  }
  return result;
}

function parseFindingReasons(raw: unknown, validFindingKeys: ReadonlySet<string>): Record<string, string> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const result: Record<string, string> = {};
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (!validFindingKeys.has(key)) continue;
    const why = sanitizePlainEnglish(value, MAX_FINDING_WHY_CHARS, 1);
    if (why) result[key] = why;
  }
  return result;
}

/** Parses and sanitizes the AI review JSON output; returns null only when no valid JSON object is present. */
export function parseReviewResponse(
  raw: string,
  validPartIds: ReadonlySet<string>,
  validFindingKeys: ReadonlySet<string>,
): { systemSummary: string; parts: Record<string, ArchitecturePartReview>; findings: Record<string, string> } | null {
  const json = extractJsonObject(raw);
  if (!json) return null;
  return {
    systemSummary: sanitizePlainEnglish(json.systemSummary, MAX_SYSTEM_SUMMARY_CHARS, 2),
    parts: parsePartReviews(json.parts, validPartIds),
    findings: parseFindingReasons(json.findings, validFindingKeys),
  };
}

type ArchView = RpcOutput<'architecture.get'>;
type FolderSummary = NonNullable<ArchView['parts'][number]['folderSummaries']>[number];

const MAX_VIEW_BYTES = 38_000;
const slimFile = (file: FileInput): FileInput => ({ ...file, imports: [] });
const byRisk = (a: FileInput, b: FileInput): number =>
  toneRank(b.tone) - toneRank(a.tone) || b.failedBuilds - a.failedBuilds || b.lines - a.lines || a.path.localeCompare(b.path);

function folderSummariesFor(files: readonly FileInput[], limit: number, filesPerFolder: number): FolderSummary[] {
  if (limit <= 0) return [];
  const grouped = new Map<string, FileInput[]>();
  for (const file of files) {
    const folder = file.folder && file.folder !== '.' ? folderLabel(file.folder) : 'src/';
    const list = grouped.get(folder) ?? [];
    list.push(file);
    grouped.set(folder, list);
  }
  return [...grouped.entries()]
    .map(([folder, items]) => {
      const troubleCount = items.filter((f) => f.tone === 'trouble').length;
      const watchCount = items.filter((f) => f.tone === 'watch').length;
      const tone: FolderSummary['tone'] = troubleCount > 0 ? 'trouble' : watchCount > 0 ? 'watch' : 'calm';
      return { folder, label: humanizeFolder(folder), fileCount: items.length, troubleCount, watchCount, tone, topFiles: items.slice(0, filesPerFolder).map(slimFile) };
    })
    .sort((a, b) => toneRank(b.tone) - toneRank(a.tone) || b.fileCount - a.fileCount || a.folder.localeCompare(b.folder))
    .slice(0, limit);
}

/** Projects stored parts + files into compact per-part RPC entries (`topFiles`, `keyFiles`, `folderSummaries`, stripped `imports`). */
export function compactPartsView(
  parts: readonly PartInput[],
  files: readonly FileInput[],
  review: ArchitectureReviewData | null,
): ArchView['parts'] {
  const count = parts.length;
  const { maxTop, maxKey, maxFolders, perFolder } = count > 20
    ? { maxTop: 0, maxKey: 1, maxFolders: 1, perFolder: 0 }
    : count > 12
      ? { maxTop: 3, maxKey: 6, maxFolders: 2, perFolder: 2 }
      : { maxTop: 6, maxKey: 12, maxFolders: 4, perFolder: 3 };
  const byPart = new Map<string, FileInput[]>();
  for (const file of files) {
    const list = byPart.get(file.partId) ?? [];
    list.push(file);
    byPart.set(file.partId, list);
  }
  return parts.map((part) => {
    const ai = review?.parts[part.id];
    const owned = [...(byPart.get(part.id) ?? [])].sort(byRisk);
    return {
      ...part, summary: ai?.summary || part.summary, ...(ai?.overview ? { overview: ai.overview } : {}),
      flowSteps: count > 20 ? [] : buildPartFlowSteps(part, owned, ai?.flowSteps),
      topFiles: owned.slice(0, maxTop).map(slimFile),
      keyFiles: owned.slice(0, maxKey).map(slimFile),
      folderSummaries: folderSummariesFor(owned, maxFolders, perFolder),
    };
  });
}

const byPartPriority = (a: { readonly troubleCount: number; readonly watchCount: number }, b: { readonly troubleCount: number; readonly watchCount: number }): number =>
  b.troubleCount - a.troubleCount || b.watchCount - a.watchCount;

const severityRank = (severity: ArchView['findings'][number]['severity']): number =>
  severity === 'trouble' ? 2 : severity === 'watch' ? 1 : 0;

const fitsView = (view: ArchView): boolean => Buffer.byteLength(JSON.stringify(view)) <= MAX_VIEW_BYTES;

function sampleParts(parts: ArchView['parts'], limit: number): ArchView['parts'] {
  return parts.map((part) => ({
    ...part, topFiles: [], keyFiles: (part.keyFiles ?? part.topFiles).slice(0, limit),
    folderSummaries: (part.folderSummaries ?? []).map((folder) => ({ ...folder, topFiles: [] })),
  }));
}

function trimPartSecondary(parts: ArchView['parts'], keyLimit: number): ArchView['parts'] {
  return sampleParts(parts, keyLimit).map((part) => ({
    ...part, flowSteps: [], folderSummaries: (part.folderSummaries ?? []).slice(0, 1),
  }));
}

function trimRoleDetails(roles: readonly ArchitectureRole[], boundsLimit: number, stepLimit: number): ArchitectureRole[] {
  return roles.map((role) => ({
    ...role,
    owns: role.owns.slice(0, boundsLimit),
    staysOutOf: role.staysOutOf.slice(0, boundsLimit),
    flowSteps: role.flowSteps.slice(0, stepLimit),
  }));
}

function trimPartsToFit(sampled: ArchView): ArchView | null {
  if (sampled.parts.length <= 20) {
    for (const limit of [12, 6, 3, 1]) {
      const candidate = { ...sampled, parts: sampleParts(sampled.parts, limit) };
      if (fitsView(candidate)) return candidate;
    }
  }
  const keyLimits = sampled.parts.length <= 20 ? [3, 1] : [1];
  for (const keyLimit of keyLimits) {
    const candidate = { ...sampled, parts: trimPartSecondary(sampled.parts, keyLimit) };
    if (fitsView(candidate)) return candidate;
  }
  return null;
}

function trimFindingsAndRolesToFit(sampled: ArchView): ArchView | null {
  const base: ArchView = { ...sampled, parts: trimPartSecondary(sampled.parts, 1) };
  for (const limit of [30, 20, 10]) {
    const findings = base.findings.slice(0, limit);
    const candidate: ArchView = { ...base, findings, truncated: base.truncated || findings.length < base.findings.length };
    if (fitsView(candidate)) return candidate;
  }
  const capped: ArchView = { ...base, findings: base.findings.slice(0, 10), truncated: true };
  if (capped.roles && capped.roles.length > 0) {
    for (const [boundsLimit, stepLimit] of [[3, 2], [2, 0], [1, 0]] as const) {
      const candidate: ArchView = { ...capped, roles: trimRoleDetails(capped.roles, boundsLimit, stepLimit) };
      if (fitsView(candidate)) return candidate;
    }
  }
  return null;
}

function reduceView(view: ArchView, limit: number): ArchView {
  const parts = view.parts.slice(0, limit);
  const roles = (view.roles ?? []).slice(0, limit);
  const partIds = new Set(parts.map((part) => part.id));
  const roleIds = new Set(roles.map((role) => role.id));
  return {
    ...view, truncated: true, parts, roles,
    links: view.links.filter((link) => partIds.has(link.from) && partIds.has(link.to)).slice(0, limit),
    flows: (view.flows ?? []).filter((flow) => roleIds.has(flow.fromRoleId) && roleIds.has(flow.toRoleId)).slice(0, limit),
    patterns: (view.patterns ?? []).slice(0, limit), findings: view.findings.slice(0, limit),
    cycles: view.cycles.slice(0, limit), coChangeGroups: view.coChangeGroups.slice(0, limit),
    outdatedDocs: view.outdatedDocs.slice(0, limit), changedPathsSinceReview: view.changedPathsSinceReview.slice(0, limit),
    history: view.history.slice(Math.max(0, view.history.length - limit)),
    checking: { ...view.checking, files: view.checking.files.slice(0, limit) },
  };
}

/** Bound UTF-8 bytes while preserving the risk-ranked samples used by the map and drill-down. */
export function boundViewSize(view: ArchView): ArchView {
  if (fitsView(view)) return view;
  const sampled: ArchView = {
    ...view,
    checking: { ...view.checking, error: view.checking.error?.slice(0, 512) ?? null },
    cycles: view.cycles.slice(0, 10).map((cycle) => cycle.slice(0, 10)),
    coChangeGroups: view.coChangeGroups.slice(0, 10).map((group) => ({ ...group, files: group.files.slice(0, 10) })),
    outdatedDocs: view.outdatedDocs.slice(0, 10),
    findings: view.findings.map((finding) => ({ ...finding, linkedFiles: finding.linkedFiles.slice(0, 10) })),
    changedPathsSinceReview: view.changedPathsSinceReview.slice(0, 20),
  };
  const partsOnly = trimPartsToFit(sampled);
  if (partsOnly) return partsOnly;
  // Both limits take a prefix. Keep open fixes first and never shorten a key used by Keep as-is.
  const findings = sampled.findings
    .filter((finding) => Buffer.byteLength(finding.key) < MAX_VIEW_BYTES)
    .sort((a, b) => Number(a.keptAsIs) - Number(b.keptAsIs) || severityRank(b.severity) - severityRank(a.severity));
  const ranked = { ...sampled, findings, truncated: sampled.truncated || findings.length < sampled.findings.length };
  const trimmed = trimFindingsAndRolesToFit(ranked);
  if (trimmed) return trimmed;
  const compact: ArchView = {
    ...ranked,
    parts: trimPartSecondary([...view.parts].sort(byPartPriority).slice(0, 40), 1),
    roles: [...(view.roles ?? [])].sort(byPartPriority).slice(0, 40)
      .map((role) => ({ ...role, owns: [], staysOutOf: [], flowSteps: [], patternIds: [] })),
  };
  for (const limit of [40, 20, 10, 5, 1]) {
    const candidate = reduceView(compact, limit);
    if (fitsView(candidate)) return candidate;
  }
  // Even one opaque finding key, path or provider error can exceed the entire budget.
  return {
    ...reduceView(compact, 0), commitSha: null, reviewCommitId: null, review: null, systemSummary: null,
    tiers: [], checking: { ...sampled.checking, files: [], steps: [] },
  };
}
