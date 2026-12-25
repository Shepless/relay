// Pure helpers for incremental plain-English architecture review: JSON parsing, jargon/markdown sanitization,
// and the byte-bounded view projection.
import { cleanPlainText, type RpcOutput } from '@relay-v3/contract';
import type { ArchitectureFolderCount, ArchitectureScanSnapshot } from './scanner';

type ArchitectureTone = 'calm' | 'watch' | 'trouble';
type PartInput = ArchitectureScanSnapshot['parts'][number];
type FileInput = ArchitectureScanSnapshot['files'][number];
export type ArchitectureTier = NonNullable<RpcOutput<'architecture.get'>['tiers']>[number];
export type ArchitectureRole = NonNullable<RpcOutput<'architecture.get'>['roles']>[number];
export type ArchitectureFlow = NonNullable<RpcOutput<'architecture.get'>['flows']>[number];
export type ArchitecturePattern = NonNullable<RpcOutput<'architecture.get'>['patterns']>[number];

type ViewFinding = RpcOutput<'architecture.get'>['findings'][number];

/** One place in the code a finding rests on. */
export interface ArchitectureEvidenceSite {
  readonly path: string;
  readonly quote: string;
  readonly quoteLine: number;
  readonly symbol?: string;
}

export interface ArchitectureSemanticFinding {
  readonly key: string;
  readonly kind: ViewFinding['kind'];
  readonly label: string;
  readonly severity: ViewFinding['severity'];
  readonly subject: string;
  readonly path: string;
  readonly why: string;
  readonly linkedFiles: readonly string[];
  /** Evidence is absent only on findings stored before quotes were verified. */
  readonly symbol?: string;
  readonly quote?: string;
  readonly quoteLine?: number;
  readonly costToOwner?: string;
  readonly simplerAlternative?: string;
  readonly status?: ViewFinding['status'];
  readonly area?: 'bug' | 'structure';
  /** Further locations, each as necessary as the primary one. */
  readonly support?: readonly ArchitectureEvidenceSite[];
  readonly refactor?: { readonly preserve: string; readonly firstStep: string; readonly check: string };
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
  readonly subModules?: ArchitectureRole['subModules'];
}

export interface ArchitecturePartReview {
  readonly summary: string;
  readonly overview: string;
}

export type ReviewDepth = 'fast' | 'deep';

export interface ArchitectureReviewData {
  readonly reviewCommitId: string | null;
  readonly reviewedAt: number;
  readonly model: string | null;
  readonly systemSummary: string;
  readonly parts: Readonly<Record<string, ArchitecturePartReview>>;
  readonly findings: Readonly<Record<string, string>>;
  readonly blueprintVersion?: number;
  /** The commit the map was drawn at, which a quality-only review leaves behind; absent on older reviews, where the two match. */
  readonly mapCommitId?: string | null;
  /** The parts and links the map was drawn from. */
  readonly mapSignature?: string;
  /** Set on a map saved ahead of its quality review, so the review stays due until one finishes. */
  readonly qualityPending?: boolean;
  /** The Deep audit passes already answered for a commit, so a retry of a partly failed audit runs only the others.
   *  Files read since `startedAt` were read by this audit; absent on older reviews. */
  readonly completedPasses?: {
    readonly commitSha: string; readonly labels: readonly string[]; readonly startedAt?: number;
    /** Keys of the findings carried over without a verdict, which are not the answered passes' own results. */
    readonly owed?: readonly string[];
    /** The blob holding the answered passes' saved replies; absent on older checkpoints. */
    readonly replyHash?: string;
  } | undefined;
  /** How the quality review ran, and how many scanned files the AI opened; absent on older reviews. */
  readonly depth?: ReviewDepth;
  readonly filesRead?: number;
  /** When an AI review last opened each scanned file, so audits reach unread code first; absent on older reviews. */
  readonly auditedFiles?: Readonly<Record<string, number>>;
  /** Whether the stored results still hold a Deep audit's, which outlives the Fast updates added on top of it. */
  readonly includesAudit?: boolean;
  readonly tiers?: readonly ArchitectureTier[];
  readonly roles?: readonly StoredBlueprintRole[];
  readonly flows?: readonly ArchitectureFlow[];
  readonly journeys?: RpcOutput<'architecture.get'>['journeys'];
  readonly patterns?: readonly ArchitecturePattern[];
  readonly semanticFindings?: readonly ArchitectureSemanticFinding[];
}

const MAX_SYSTEM_SUMMARY_CHARS = 320;
const MAX_PART_SUMMARY_CHARS = 120;
const MAX_PART_OVERVIEW_CHARS = 360;
const MAX_FINDING_WHY_CHARS = 220;

/** A jargon word standing alone in prose: never part of a path, file name, identifier or call. */
const jargon = (words: string, flags = 'gi'): RegExp => new RegExp(`(?<![\\w$#./\\\\-])(?:${words})(?![\\w$#/\\\\(-]|\\.\\w)`, flags);

const JARGON_REPLACEMENTS: readonly (readonly [RegExp, string])[] = [
  [jargon('cyclomatic complexity'), 'branching logic'],
  [jargon('strongly connected components?'), 'import loops'],
  [jargon('SCC|Tarjan', 'g'), 'import loop'],
  [jargon('AST', 'g'), 'code structure'],
  [jargon('high coupling'), 'tight links'],
  [jargon('tightly coupled'), 'closely linked'],
  [jargon('low cohesion'), 'mixed jobs'],
  [jargon('coupling'), 'links'],
  [jargon('cohesion'), 'focus'],
  [jargon('monolithic'), 'oversized'],
  [jargon('fan-in'), 'callers'],
  [jargon('fan-out'), 'dependencies'],
  [jargon('heuristics?'), 'checks'],
];

const toneRank = (tone: ArchitectureTone): number => (tone === 'trouble' ? 2 : tone === 'watch' ? 1 : 0);

/** Plain text with architecture jargon reworded and length capped; code, quotes, paths and identifiers stay as written. */
export function sanitizePlainEnglish(raw: unknown, maxChars: number, maxSentences?: number): string {
  if (typeof raw !== 'string') return '';
  const text = cleanPlainText(raw, (prose) => {
    const reworded = JARGON_REPLACEMENTS.reduce((out, [pattern, replacement]) => out.replace(pattern, replacement), prose);
    return maxSentences !== undefined && maxSentences > 0 ? capSentences(reworded, maxSentences) : reworded;
  });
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

/** The commit to compare against when choosing which map notes to rewrite. */
export const mapBaseline = (review: ArchitectureReviewData | null): string | null =>
  (review?.mapCommitId === undefined ? review?.reviewCommitId : review.mapCommitId) ?? null;

/** Reads a verdict as written now or as stored before verdicts (`consistent`/`drifting`); null when it is neither. */
export function normalizePatternStatus(raw: unknown): ArchitecturePattern['status'] | null {
  if (raw === 'good' || raw === 'consistent') return 'good';
  if (raw === 'mixed' || raw === 'drifting') return 'mixed';
  return raw === 'rethink' ? raw : null;
}

type JsonObject = Record<string, unknown>;
type Accepts = (json: JsonObject) => boolean;

/** Characters all the balanced scans of one reply may read, so a reply full of stray braces cannot stall the engine. */
const MAX_SCAN_CHARS = 4_000_000;

const isJsonObject = (value: unknown): value is JsonObject => value !== null && typeof value === 'object' && !Array.isArray(value);

function parseAccepted(text: string, accepts: Accepts): JsonObject | null {
  try {
    const parsed: unknown = JSON.parse(text);
    return isJsonObject(parsed) && accepts(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

/** Where the string opening at `open` closes; -1 when it never does or holds a raw control character, which JSON forbids. */
function stringEnd(text: string, open: number): number {
  for (let at = open + 1; at < text.length; at += 1) {
    const char = text[at]!;
    if (char === '"') return at;
    if (char === '\\') at += 1;
    else if (char < ' ') return -1;
  }
  return -1;
}

/** Where the object opening at `start` closes, skipping braces inside strings; `end` is -1 when it does not. */
function balancedEnd(text: string, start: number): { readonly end: number; readonly read: number } {
  const closers: string[] = [];
  let at = start;
  for (; at < text.length; at += 1) {
    const char = text[at];
    if (char === '"') {
      const close = stringEnd(text, at);
      if (close === -1) break;
      at = close;
    } else if (char === '{' || char === '[') {
      closers.push(char === '{' ? '}' : ']');
    } else if (char === '}' || char === ']') {
      if (closers.pop() !== char) break;
      if (closers.length === 0) return { end: at, read: at - start + 1 };
    }
  }
  return { end: -1, read: at - start + 1 };
}

/** The longest accepted object anywhere in the text. Every `{` is tried afresh, so a reply restarted mid-stream is found
 *  even though the cut-off attempt before it left a string open. */
function scanForObject(text: string, accepts: Accepts): JsonObject | null {
  let best: JsonObject | null = null;
  let bestLength = 0;
  let budget = MAX_SCAN_CHARS;
  for (let start = text.indexOf('{'); start !== -1 && budget > 0;) {
    const { end, read } = balancedEnd(text, start);
    budget -= read;
    const found = end === -1 ? null : parseAccepted(text.slice(start, end + 1), accepts);
    if (found && end - start >= bestLength) {
      best = found;
      bestLength = end - start;
    }
    // What a parsed object holds is part of it, so the search goes on after it.
    const whole = found !== null || (end !== -1 && parseAccepted(text.slice(start, end + 1), () => true) !== null);
    start = text.indexOf('{', whole ? end + 1 : start + 1);
  }
  return best;
}

/** Extracts the JSON object `accepts` recognises from model output: the whole reply, else its last fenced block that
 *  holds one, else the longest one found anywhere in the text. */
export function extractJsonObject(raw: string, accepts: Accepts = () => true): JsonObject | null {
  const direct = parseAccepted(raw.trim(), accepts);
  if (direct) return direct;
  const blocks = [...raw.matchAll(/```[\w-]*([\s\S]*?)```/g)].map((match) => match[1]!);
  for (const block of blocks.reverse()) {
    const found = scanForObject(block, accepts);
    if (found) return found;
  }
  return scanForObject(raw, accepts);
}

/** Whether an object is a map-note reply. An empty one never is: `{}` turns up in any quoted code. */
const isReviewReply: Accepts = (json) =>
  typeof json.systemSummary === 'string' || isJsonObject(json.parts) || isJsonObject(json.findings);

function parsePartReviews(raw: unknown, validPartIds: ReadonlySet<string>): Record<string, ArchitecturePartReview> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const result: Record<string, ArchitecturePartReview> = {};
  for (const [id, value] of Object.entries(raw as Record<string, unknown>)) {
    if (!validPartIds.has(id) || !value || typeof value !== 'object') continue;
    const entry = value as Record<string, unknown>;
    const summary = sanitizePlainEnglish(entry.summary, MAX_PART_SUMMARY_CHARS, 1);
    const overview = sanitizePlainEnglish(entry.overview, MAX_PART_OVERVIEW_CHARS, 2);
    if (summary || overview) result[id] = { summary, overview };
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

/** Parses and sanitizes the AI review JSON output; returns null when no map-note reply is present. */
export function parseReviewResponse(
  raw: string,
  validPartIds: ReadonlySet<string>,
  validFindingKeys: ReadonlySet<string>,
): { systemSummary: string; parts: Record<string, ArchitecturePartReview>; findings: Record<string, string> } | null {
  const json = extractJsonObject(raw, isReviewReply);
  if (!json) return null;
  return {
    systemSummary: sanitizePlainEnglish(json.systemSummary, MAX_SYSTEM_SUMMARY_CHARS, 2),
    parts: parsePartReviews(json.parts, validPartIds),
    findings: parseFindingReasons(json.findings, validFindingKeys),
  };
}

type ArchView = RpcOutput<'architecture.get'>;
type FolderSummary = NonNullable<ArchView['parts'][number]['folderSummaries']>[number];

const MAX_VIEW_BYTES = 192_000;
const slimFile = (file: FileInput): FileInput => ({ ...file, imports: [] });
const byRisk = (a: FileInput, b: FileInput): number =>
  toneRank(b.tone) - toneRank(a.tone) || b.failedBuilds - a.failedBuilds || b.lines - a.lines || a.path.localeCompare(b.path);

/** A part's scanned file counts by folder name; `src/test` and `test` share a name, so their counts add up. */
function folderCountsOf(partId: string, folders: readonly ArchitectureFolderCount[]): Map<string, number> {
  const counts = new Map<string, number>();
  for (const f of folders) if (f.partId === partId) counts.set(f.name, (counts.get(f.name) ?? 0) + f.fileCount);
  return counts;
}

function folderSummariesFor(
  files: readonly FileInput[], exact: ReadonlyMap<string, number>, limit: number, filesPerFolder: number,
): FolderSummary[] {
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
      // The scan's own counts include files past the deep-parse cap.
      const fileCount = [...new Set(items.map((f) => f.folder))].reduce((sum, name) => sum + (exact.get(name) ?? 0), 0) || items.length;
      return { folder, label: humanizeFolder(folder), fileCount, troubleCount, watchCount, tone, topFiles: items.slice(0, filesPerFolder).map(slimFile) };
    })
    .sort((a, b) => toneRank(b.tone) - toneRank(a.tone) || b.fileCount - a.fileCount || a.folder.localeCompare(b.folder))
    .slice(0, limit);
}

/** Projects stored parts + files into compact per-part RPC entries (`topFiles`, `keyFiles`, `folderSummaries`, stripped `imports`). */
export function compactPartsView(
  parts: readonly PartInput[],
  files: readonly FileInput[],
  review: ArchitectureReviewData | null,
  folders: readonly ArchitectureFolderCount[] = [],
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
      topFiles: owned.slice(0, maxTop).map(slimFile),
      keyFiles: owned.slice(0, maxKey).map(slimFile),
      folderSummaries: folderSummariesFor(owned, folderCountsOf(part.id, folders), maxFolders, perFolder),
    };
  });
}

const byPartPriority = (a: { readonly troubleCount: number; readonly watchCount: number }, b: { readonly troubleCount: number; readonly watchCount: number }): number =>
  b.troubleCount - a.troubleCount || b.watchCount - a.watchCount;

const fitsView = (view: ArchView): boolean => Buffer.byteLength(JSON.stringify(view)) <= MAX_VIEW_BYTES;

function sampleParts(parts: ArchView['parts'], limit: number): ArchView['parts'] {
  return parts.map((part) => ({
    ...part, topFiles: [], keyFiles: (part.keyFiles ?? part.topFiles).slice(0, limit),
    folderSummaries: (part.folderSummaries ?? []).map((folder) => ({ ...folder, topFiles: [] })),
  }));
}

function trimPartSecondary(parts: ArchView['parts'], keyLimit: number): ArchView['parts'] {
  return sampleParts(parts, keyLimit).map((part) => ({
    ...part, folderSummaries: (part.folderSummaries ?? []).slice(0, 1),
  }));
}

function trimRoleDetails(roles: readonly ArchitectureRole[], boundsLimit: number, stepLimit: number): ArchitectureRole[] {
  return roles.map((role) => ({
    ...role,
    owns: role.owns.slice(0, boundsLimit),
    staysOutOf: role.staysOutOf.slice(0, boundsLimit),
    flowSteps: role.flowSteps.slice(0, stepLimit),
    ...(role.subModules ? { subModules: role.subModules.slice(0, boundsLimit) } : {}),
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

/** Every file a finding or a pattern rests on. */
export const findingFiles = (
  finding: Pick<ViewFinding, 'path' | 'linkedFiles'> & Pick<ArchitectureSemanticFinding, 'support'>,
): string[] => [...new Set([finding.path, ...(finding.support ?? []).map((site) => site.path), ...finding.linkedFiles])];
export const patternFiles = (pattern: ArchitecturePattern): string[] => (
  [...pattern.files, ...pattern.driftingFiles, ...(pattern.interfaceFiles ?? []), ...(pattern.implementations ?? [])]
);

/** Keeps every changed path a shown finding or pattern rests on, since the page marks those stale by it; the limit only
 *  cuts the others. */
function boundChangedPaths(changed: readonly string[], shown: Pick<ArchView, 'findings' | 'patterns'>, limit: number): string[] {
  const cited = new Set([...shown.findings.flatMap(findingFiles), ...(shown.patterns ?? []).flatMap(patternFiles)]);
  const flagged = changed.filter((path) => cited.has(path));
  const others = changed.filter((path) => !cited.has(path));
  return [...flagged, ...others.slice(0, Math.max(0, limit - flagged.length))];
}

/** The first linked files, changed ones ahead, so a cut never hides that a finding was touched. */
function boundLinkedFiles(linkedFiles: readonly string[], changed: ReadonlySet<string>): string[] {
  return [...linkedFiles].sort((a, b) => Number(changed.has(b)) - Number(changed.has(a))).slice(0, 10);
}

/** Journeys whose every step still has its roles and flow; a broken one is dropped whole, never spliced. */
function intactJourneys(
  journeys: NonNullable<ArchView['journeys']>, roleIds: ReadonlySet<string>, flows: readonly ArchitectureFlow[],
): NonNullable<ArchView['journeys']> {
  const flowIds = new Set(flows.map((flow) => flow.id));
  return journeys.filter((journey) => journey.steps.every((step) => roleIds.has(step.roleId)
    && (step.toRoleId === undefined || roleIds.has(step.toRoleId))
    && (step.flowId === undefined || flowIds.has(step.flowId))));
}

function reduceView(view: ArchView, limit: number): ArchView {
  const parts = view.parts.slice(0, limit);
  const roles = (view.roles ?? []).slice(0, limit);
  const partIds = new Set(parts.map((part) => part.id));
  const roleIds = new Set(roles.map((role) => role.id));
  const patterns = (view.patterns ?? []).slice(0, limit);
  const findings = view.findings.slice(0, limit);
  const flows = (view.flows ?? []).filter((flow) => roleIds.has(flow.fromRoleId) && roleIds.has(flow.toRoleId)).slice(0, limit);
  return {
    ...view, truncated: true, parts, roles, flows,
    ...(view.journeys ? { journeys: intactJourneys(view.journeys, roleIds, flows) } : {}),
    links: view.links.filter((link) => partIds.has(link.from) && partIds.has(link.to)).slice(0, limit),
    patterns, findings,
    cycles: view.cycles.slice(0, limit), coChangeGroups: view.coChangeGroups.slice(0, limit),
    outdatedDocs: view.outdatedDocs.slice(0, limit), changedPathsSinceReview: boundChangedPaths(view.changedPathsSinceReview, { findings, patterns }, limit),
    history: view.history.slice(Math.max(0, view.history.length - limit)),
    checking: { ...view.checking, files: view.checking.files.slice(0, limit) },
  };
}

/** Bound UTF-8 bytes while preserving the risk-ranked samples used by the map and drill-down. */
export function boundViewSize(view: ArchView): ArchView {
  if (fitsView(view)) return view;
  const changed = new Set(view.changedPathsSinceReview);
  const sampled: ArchView = {
    ...view,
    checking: { ...view.checking, error: view.checking.error?.slice(0, 512) ?? null },
    cycles: view.cycles.slice(0, 10).map((cycle) => cycle.slice(0, 10)),
    coChangeGroups: view.coChangeGroups.slice(0, 10).map((group) => ({ ...group, files: group.files.slice(0, 10) })),
    outdatedDocs: view.outdatedDocs.slice(0, 10),
    findings: view.findings.map((finding) => ({ ...finding, linkedFiles: boundLinkedFiles(finding.linkedFiles, changed) })),
    changedPathsSinceReview: boundChangedPaths(view.changedPathsSinceReview, view, 20),
  };
  const partsOnly = trimPartsToFit(sampled);
  if (partsOnly) return partsOnly;
  // Both limits take a prefix. Put open fixes first, otherwise in the ranked order they arrive in (Architect findings
  // ahead of static ones), and never shorten a key used by Keep as-is.
  const findings = sampled.findings
    .filter((finding) => Buffer.byteLength(finding.key) < MAX_VIEW_BYTES)
    .sort((a, b) => Number(a.keptAsIs) - Number(b.keptAsIs));
  const ranked = { ...sampled, findings, truncated: sampled.truncated || findings.length < sampled.findings.length };
  const trimmed = trimFindingsAndRolesToFit(ranked);
  if (trimmed) return trimmed;
  const compact: ArchView = {
    ...ranked,
    parts: trimPartSecondary([...view.parts].sort(byPartPriority).slice(0, 40), 1),
    roles: [...(view.roles ?? [])].sort(byPartPriority).slice(0, 40)
      .map((role) => ({ ...role, owns: [], staysOutOf: [], flowSteps: [], patternIds: [], subModules: [] })),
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
