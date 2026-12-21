// Pure helpers for incremental plain-English architecture review: prompt building, strict JSON parsing,
// jargon/markdown sanitization, deterministic sub-folder flow steps, and bounded prompt excerpts for AI builders.
import type { RpcOutput } from '@relay-v3/contract';
import { groupTone, type ArchitectureScanSnapshot } from './scanner';

type ArchitectureTone = 'calm' | 'watch' | 'trouble';
type PartInput = ArchitectureScanSnapshot['parts'][number];
type FileInput = ArchitectureScanSnapshot['files'][number];
type FindingInput = ArchitectureScanSnapshot['findings'][number];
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

interface ReviewPromptInput {
  readonly repoParts: readonly PartInput[];
  readonly targetParts: readonly PartInput[];
  readonly targetFiles: readonly FileInput[];
  readonly targetFindings: readonly FindingInput[];
  readonly links: ArchitectureScanSnapshot['links'];
  readonly needSystemSummary: boolean;
}

export const ARCH_PROMPT_MAX_CHARS = 1_600;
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

const KNOWN_FOLDER_NAMES: Readonly<Record<string, string>> = {
  views: 'Live Screens',
  pipeline: 'Slice Pipeline',
  acp: 'AI Sessions',
  tools: 'Relay Tools',
  git: 'Git & Worktrees',
  files: 'Files & Docs',
  routing: 'Model Routing',
  release: 'Releases',
  efficiency: 'Efficiency',
  architecture: 'Architecture',
  auth: 'Sign-In',
  cli: 'Command Line',
  migrations: 'Database Steps',
  screens: 'Screens',
  components: 'UI Parts',
  layouts: 'Page Layouts',
  transport: 'Live Connection',
  rpc: 'API Contracts',
};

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
  const known = KNOWN_FOLDER_NAMES[leaf.toLowerCase()];
  if (known) return known;
  return leaf.split(/[-_]+/).filter(Boolean).map((w) => (w[0] ? w[0].toUpperCase() + w.slice(1) : w)).join(' ') || 'Core';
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

function summarizeFolderList(part: PartInput, files: readonly FileInput[]): string {
  const counts = new Map<string, number>();
  for (const file of files) {
    if (file.partId !== part.id) continue;
    const key = folderLabel(file.folder);
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return [...counts.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, MAX_FLOW_STEPS)
    .map(([folder, n]) => `${folder} (${n})`)
    .join(', ');
}

/** Builds a compact, strictly grounded prompt asking for plain-English JSON descriptions only for changed parts/findings. */
export function buildReviewPrompt(input: ReviewPromptInput): string {
  const lines: string[] = [
    'Describe this codebase in simple, plain English for a non-specialist product owner.',
    'Rules:',
    '- Return ONLY a valid JSON object (no prose outside JSON).',
    '- No Markdown formatting (no **, backticks, headings).',
    '- No jargon (never say AST, cyclomatic, SCC, Tarjan, coupling, cohesion, fan-in, fan-out, heuristic, monolithic, or refactor).',
    '- systemSummary: at most 2 short sentences explaining what the app does and how its main parts connect.',
    '- parts[id]: { "summary": 1 short phrase (max 8 words), "overview": 1-2 short sentences, "flowSteps": [{ "folder": "views/", "name": "Short Title", "summary": "1 short phrase" }] }.',
    '- findings[key]: 1 short plain-English sentence explaining why this file or group slows builds or is risky.',
    '',
    'All parts:',
    ...input.repoParts.map((p) => `- ${p.id}: ${p.name} (${p.fileCount} files, ${p.troubleCount} trouble, ${p.watchCount} watch)`),
    ...(input.links.length > 0 ? ['', 'Links:', ...input.links.slice(0, 12).map((l) => `- ${l.from} -> ${l.to} (${l.count})`)] : []),
  ];

  if (input.targetParts.length > 0) {
    lines.push('', 'Parts to describe:');
    for (const part of input.targetParts) {
      const folders = summarizeFolderList(part, input.targetFiles);
      const top = part.topFiles.slice(0, 4).map((f) => `${f.name} (${f.lines}L)`).join(', ');
      lines.push(`- id="${part.id}" name="${part.name}" folders=[${folders}] top=[${top}]`);
    }
  }
  if (input.targetFindings.length > 0) {
    lines.push('', 'Findings to explain (1 sentence each):');
    for (const f of input.targetFindings.slice(0, 20)) {
      lines.push(`- key="${f.key}" subject="${f.subject}" label="${f.label}" stats="${f.stats}"`);
    }
  }
  lines.push(
    '',
    `JSON shape: { ${input.needSystemSummary ? '"systemSummary": string, ' : ''}"parts": { [id]: { "summary": string, "overview": string, "flowSteps": [{ "folder": string, "name": string, "summary": string }] } }, "findings": { [key]: string } }`,
  );
  return lines.join('\n');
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

const plural = (n: number, one: string, many: string): string => `${n} ${n === 1 ? one : many}`;

function formatRoleExcerptLine(role: Pick<StoredBlueprintRole, 'name' | 'paths' | 'summary' | 'owns' | 'staysOutOf'>): string {
  const pathTag = role.paths[0] ? ` (${role.paths[0]})` : '';
  const owns = role.owns.slice(0, 2).map((b) => sanitizePlainEnglish(b.label, 42, 1)).filter(Boolean);
  const avoids = role.staysOutOf.slice(0, 1).map((b) => sanitizePlainEnglish(b.label, 36, 1)).filter(Boolean);
  const detail = owns.length > 0
    ? `owns ${owns.join(', ')}${avoids.length > 0 ? `; not ${avoids[0]}` : ''}`
    : sanitizePlainEnglish(role.summary, MAX_PART_SUMMARY_CHARS, 1);
  return `- ${sanitizePlainEnglish(role.name, 40, 1)}${pathTag}: ${detail}`;
}

function formatPatternExcerptLine(pattern: ArchitecturePattern): string {
  const tag = pattern.status === 'drifting' && pattern.driftingFiles.length > 0
    ? `drifting: ${pattern.driftingFiles.slice(0, 2).join(', ')}`
    : pattern.status;
  return `- [${tag}] ${sanitizePlainEnglish(pattern.title, 48, 1)}: ${sanitizePlainEnglish(pattern.rule, 96, 1)}`;
}

function buildExcerptSections(
  snapshot: Pick<ArchitectureScanSnapshot, 'healthPct' | 'troubleCount' | 'cycleCount' | 'outdatedDocCount' | 'parts' | 'findings'>,
  systemSummary: string | null,
  suppressedKeys: ReadonlySet<string>,
  partSummaries: Readonly<Record<string, string>>,
  findingReasons: Readonly<Record<string, string>>,
  roles: readonly Pick<StoredBlueprintRole, 'name' | 'paths' | 'summary' | 'owns' | 'staysOutOf'>[],
  patterns: readonly ArchitecturePattern[],
): string[] {
  const health = `Health: ${snapshot.healthPct}% clean · ${plural(snapshot.troubleCount, 'trouble spot', 'trouble spots')} · ${plural(snapshot.cycleCount, 'circular import', 'circular imports')} · ${plural(snapshot.outdatedDocCount, 'outdated doc', 'outdated docs')}`;
  const partLines = roles.length > 0
    ? roles.slice(0, 6).map(formatRoleExcerptLine)
    : snapshot.parts.slice(0, 8).map((part) => `- ${part.name} (${part.id}): ${sanitizePlainEnglish(partSummaries[part.id] || part.summary, MAX_PART_SUMMARY_CHARS, 1)} — ${part.statusLabel}`);
  const patternLines = patterns.slice(0, 6).map(formatPatternExcerptLine);
  const findingLines = snapshot.findings
    .filter((f) => !suppressedKeys.has(f.key) && f.severity !== 'info')
    .slice(0, 5)
    .map((f) => `- ${f.path}: ${sanitizePlainEnglish(findingReasons[f.key] || f.why, MAX_FINDING_WHY_CHARS, 1)}`);
  return [
    health,
    ...(systemSummary ? [sanitizePlainEnglish(systemSummary, MAX_SYSTEM_SUMMARY_CHARS, 2)] : []),
    ...(partLines.length > 0 ? [roles.length > 0 ? 'Roles & boundaries:' : 'Parts:', ...partLines] : []),
    ...(patternLines.length > 0 ? ['Patterns:', ...patternLines] : []),
    ...(findingLines.length > 0 ? ['Active trouble spots:', ...findingLines] : []),
  ];
}

/** Builds a compact, deterministic, cache-stable Markdown excerpt of the latest snapshot for worker and Lead prompts. */
export function formatArchitecturePromptExcerpt(
  snapshot: Pick<ArchitectureScanSnapshot, 'healthPct' | 'troubleCount' | 'cycleCount' | 'outdatedDocCount' | 'parts' | 'findings'>,
  systemSummary: string | null,
  suppressedKeys: ReadonlySet<string>,
  partSummaries: Readonly<Record<string, string>>,
  findingReasons: Readonly<Record<string, string>>,
  maxChars = ARCH_PROMPT_MAX_CHARS,
  blueprint?: {
    readonly roles?: readonly Pick<StoredBlueprintRole, 'name' | 'paths' | 'summary' | 'owns' | 'staysOutOf'>[];
    readonly patterns?: readonly ArchitecturePattern[];
  },
): string {
  const roles = blueprint?.roles ?? [];
  const patterns = blueprint?.patterns ?? [];
  if (snapshot.parts.length === 0 && roles.length === 0 && patterns.length === 0 && !systemSummary) return '';
  const text = buildExcerptSections(snapshot, systemSummary, suppressedKeys, partSummaries, findingReasons, roles, patterns).join('\n');
  return text.length <= maxChars ? text : `${text.slice(0, maxChars - 1).replace(/\n[^\n]*$/, '').trim()}…`;
}
