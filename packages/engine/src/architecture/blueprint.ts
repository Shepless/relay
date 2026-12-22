// Code-reading AI Architect blueprint engine: deterministic fallback tiers/roles/flows from static parts+links,
// grounded read-only ACP prompt construction, strict JSON parsing with jargon stripping and repo-path verification,
// atomic full-replacement blueprint merges with flow verification against scanned links, and finding fusion.
import type { RpcOutput } from '@relay-v3/contract';
import { existsSync, readdirSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import {
  buildPartFlowSteps, extractJsonObject, parseReviewResponse, sanitizePlainEnglish,
  type ArchitectureFlow, type ArchitecturePartReview, type ArchitecturePattern,
  type ArchitectureReviewData, type ArchitectureRole, type ArchitectureSemanticFinding,
  type ArchitectureTier, type StoredBlueprintRole,
} from './review';
import { groupTone, type ArchitectureScanSnapshot } from './scanner';

type PartInput = ArchitectureScanSnapshot['parts'][number];
type FileInput = ArchitectureScanSnapshot['files'][number];
type LinkInput = ArchitectureScanSnapshot['links'][number];
type StaticFinding = ArchitectureScanSnapshot['findings'][number];
type ViewFinding = RpcOutput<'architecture.get'>['findings'][number];
type PatternSummary = NonNullable<RpcOutput<'architecture.get'>['patternSummary']>;
type CheckingStep = NonNullable<RpcOutput<'architecture.get'>['checking']['steps']>[number];

const BLUEPRINT_VERSION = 4;
const SMALL_REPO_FILE_THRESHOLD = 25;
const MAX_TIERS = 4;
const MAX_ROLES = 12;
const MAX_FLOWS = 20;
const MAX_PATTERNS = 12;
const MAX_BOUNDS = 6;
const MAX_ROLE_STEPS = 6;
const MAX_SEMANTIC_FINDINGS = 20;
const MAX_LIST_PATHS = 8;
const SEMANTIC_KINDS = new Set<ArchitectureSemanticFinding['kind']>(['pattern_drift', 'duplicated_logic', 'boundary_leak', 'mixed_responsibilities']);
const SEVERITIES = new Set<ArchitectureSemanticFinding['severity']>(['trouble', 'watch', 'info']);
const ROLE_KINDS = new Set<ArchitectureRole['kind']>(['internal', 'external', 'shared']);
const SEVERITY_RANK: Readonly<Record<ViewFinding['severity'], number>> = { trouble: 2, watch: 1, info: 0 };
const SEMANTIC_LABELS: Readonly<Record<ArchitectureSemanticFinding['kind'], string>> = {
  pattern_drift: 'Pattern drift', duplicated_logic: 'Duplicated logic',
  boundary_leak: 'Boundary leak', mixed_responsibilities: 'Mixed responsibilities',
};
const MANIFEST_NAMES = new Set([
  'package.json', 'pnpm-workspace.yaml', 'tsconfig.json', 'cargo.toml', 'go.mod',
  'pyproject.toml', 'requirements.txt', 'docker-compose.yml', 'compose.yaml', 'dockerfile',
]);
const ENTRYPOINT_RE = /(?:^|\/)(?:main|index|app|server|cli|router|hub)\.(?:ts|tsx|js|jsx|mjs|py|go|rs)$/i;
const LEADING_VERB_RE = /^(?:read(?:ing)?|open(?:ing)?|inspect(?:ing)?|view(?:ing)?|search(?:ing)?|list(?:ing)?|cat)\s+/i;

const TIER_DEFS: readonly (ArchitectureTier & { readonly test: RegExp })[] = [
  { id: 'client', order: 1, label: 'Client', subtitle: 'Browser, app & screens', test: /(?:^|[\s\-_/])(web|ui|frontend|client|app|mobile|desktop)(?:$|[\s\-_/])/i },
  { id: 'service', order: 2, label: 'Control & services', subtitle: 'APIs, host & external tools', test: /(?:^|[\s\-_/])(server|api|host|gateway|backend|service|proxy|auth|cli)(?:$|[\s\-_/])/i },
  { id: 'core', order: 3, label: 'Core execution', subtitle: 'Main logic & workflows', test: /(?:^|[\s\-_/])(engine|core|worker|runtime|pipeline|domain|jobs)(?:$|[\s\-_/])/i },
  { id: 'foundation', order: 4, label: 'Storage & shared types', subtitle: 'On disk · used by all', test: /(?:^|[\s\-_/])(storage|db|database|data|sql|schema|contract|shared|common|types|lib|utils|root)(?:$|[\s\-_/])/i },
];

export interface RepoInventory {
  readonly files: ReadonlySet<string>; readonly dirs: ReadonlySet<string>;
  readonly manifests: readonly string[]; readonly entrypoints: readonly string[]; readonly docs: readonly string[];
}
export interface ParsedBlueprintResponse {
  readonly systemSummary: string; readonly parts: Record<string, ArchitecturePartReview>;
  readonly findings: Record<string, string>; readonly hasBlueprint: boolean;
  readonly tiers: ArchitectureTier[]; readonly roles: StoredBlueprintRole[];
  readonly flows: ArchitectureFlow[]; readonly patterns: ArchitecturePattern[];
  readonly semanticFindings: ArchitectureSemanticFinding[];
}

const toPosix = (p: string): string => p.replaceAll('\\', '/').trim();
const slugifyId = (raw: unknown): string =>
  typeof raw === 'string' ? raw.toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 48) : '';
const safeReaddir = (dir: string): string[] => { try { return readdirSync(dir); } catch { return []; } };
const addParentDirs = (filePath: string, dirs: Set<string>): void => {
  const segs = filePath.split('/');
  for (let i = 1; i < segs.length; i += 1) dirs.add(segs.slice(0, i).join('/'));
};

function collectPartManifests(repoDir: string, parts: readonly PartInput[], fileSet: Set<string>, dirs: Set<string>, manifests: string[]): void {
  for (const part of parts) {
    const clean = toPosix(part.path).replace(/\/+$/, '');
    if (clean) { dirs.add(clean); addParentDirs(clean, dirs); }
    const pkgPath = clean === '.' ? 'package.json' : `${clean}/package.json`;
    if (existsSync(join(repoDir, pkgPath))) { fileSet.add(pkgPath); if (!manifests.includes(pkgPath)) manifests.push(pkgPath); }
  }
}

/** Builds a normalized inventory of real repository files, folders, manifests, entrypoints, and Living Docs. */
export function buildRepoInventory(repoDir: string, files: readonly FileInput[], parts: readonly PartInput[], recordsDir?: string): RepoInventory {
  const fileSet = new Set<string>();
  const dirs = new Set<string>(['.']);
  const manifests = safeReaddir(repoDir).filter((name) => MANIFEST_NAMES.has(name.toLowerCase()));
  for (const name of manifests) fileSet.add(name);
  collectPartManifests(repoDir, parts, fileSet, dirs, manifests);
  const entrypoints: string[] = [];
  for (const file of files) {
    const rel = toPosix(file.path);
    fileSet.add(rel);
    addParentDirs(rel, dirs);
    if (ENTRYPOINT_RE.test(rel) && entrypoints.length < 16) entrypoints.push(rel);
  }
  const docsDir = recordsDir && resolve(recordsDir, 'docs');
  const docs = docsDir ? safeReaddir(docsDir).filter((f) => f.endsWith('.md')).sort().slice(0, 12).map((f) => join(docsDir, f)) : [];
  return { files: fileSet, dirs, manifests: manifests.sort().slice(0, 12), entrypoints: entrypoints.sort(), docs };
}

/** Normalizes and validates a cited repo path against the real inventory; returns null for nonexistent or escaping paths. */
export function normalizeRepoPath(raw: unknown, inventory: Pick<RepoInventory, 'files' | 'dirs'>): string | null {
  if (typeof raw !== 'string') return null;
  const cleaned = toPosix(raw).replace(/^\.\//, '').replace(/\/+$/, '');
  if (!cleaned || cleaned.startsWith('/') || /^[a-z]:/i.test(cleaned) || cleaned.split('/').some((seg) => seg === '..')) return null;
  if (inventory.files.has(cleaned) || inventory.dirs.has(cleaned)) return cleaned;
  const suffix = `/${cleaned}`;
  const matches = [...inventory.files].filter((f) => f.endsWith(suffix));
  return matches.length === 1 ? (matches[0] ?? null) : null;
}

function uniqueValidPaths(raw: unknown, inventory: Pick<RepoInventory, 'files' | 'dirs'>, limit = MAX_LIST_PATHS): string[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  for (const item of raw) {
    const normalized = normalizeRepoPath(item, inventory);
    if (normalized && !seen.has(normalized)) { seen.add(normalized); if (seen.size >= limit) break; }
  }
  return [...seen];
}

const classifyTier = (part: PartInput): ArchitectureTier => {
  const matched = TIER_DEFS.find((def) => def.test.test(`${part.id} ${part.path} ${part.name}`)) ?? TIER_DEFS[2]!;
  return { id: matched.id, order: matched.order, label: matched.label, subtitle: matched.subtitle };
};
const isSharedPart = (part: PartInput): boolean =>
  /(?:^|[\s\-_/])(contract|shared|common|types)(?:$|[\s\-_/])/i.test(`${part.id} ${part.path}`);
const statusLabelFor = (trouble: number, watch: number, optional: boolean, kind: ArchitectureRole['kind']): string =>
  trouble > 0 ? `${trouble} ${trouble === 1 ? 'trouble spot' : 'trouble spots'}`
    : watch > 0 ? `${watch} worth a look`
      : kind === 'external' ? 'External tools' : optional ? 'Optional' : 'Clean';

/** Synthesizes deterministic fallback tiers, roles, and labeled boundary flows directly from discovered parts and links. */
export function buildFallbackBlueprint(
  parts: readonly PartInput[], links: readonly LinkInput[], files: readonly FileInput[],
  partReviews: Readonly<Record<string, ArchitecturePartReview>> = {},
): { tiers: ArchitectureTier[]; roles: StoredBlueprintRole[]; flows: ArchitectureFlow[] } {
  const tierMap = new Map<string, ArchitectureTier>();
  const roles: StoredBlueprintRole[] = parts.map((part) => {
    const tier = classifyTier(part);
    tierMap.set(tier.id, tier);
    const ai = partReviews[part.id];
    const flowSteps = buildPartFlowSteps(part, files, ai?.flowSteps).slice(0, MAX_ROLE_STEPS).map((step) => ({
      order: step.order, title: step.name, summary: step.summary, file: step.topFile, tone: step.tone,
    }));
    const owns = flowSteps.slice(0, 4).map((step) => ({ label: step.title, detail: step.file ? basename(step.file) : null }));
    return {
      id: part.id, tierId: tier.id, kind: isSharedPart(part) ? 'shared' : 'internal', optional: false,
      name: part.name, summary: ai?.summary || part.summary, ...(ai?.overview ? { overview: ai.overview } : {}),
      paths: [part.path], owns: owns.length > 0 ? owns : [{ label: ai?.summary || part.summary }],
      staysOutOf: [], flowSteps, patternIds: [], partId: part.id,
    };
  });
  const roleById = new Map(roles.map((r) => [r.id, r]));
  const flows: ArchitectureFlow[] = links.filter((l) => roleById.has(l.from) && roleById.has(l.to)).slice(0, MAX_FLOWS).map((l) => {
    const target = roleById.get(l.to)!;
    return {
      id: `${l.from}->${l.to}`, fromRoleId: l.from, toRoleId: l.to,
      label: target.kind === 'shared' ? `Shared types (${l.count})` : `${l.count} ${l.count === 1 ? 'link' : 'links'}`,
      busy: l.busy, dashed: target.kind === 'shared', count: l.count, verified: true,
    };
  });
  return { tiers: [...tierMap.values()].sort((a, b) => a.order - b.order), roles, flows };
}

function priorBlueprintLines(prior: ArchitectureReviewData | null | undefined): string[] {
  if (!prior) return [];
  const all = [
    ...(prior.roles ?? []).slice(0, MAX_ROLES).map((r) => `- role id="${r.id}" name="${r.name}" tier="${r.tierId}" partId="${r.partId ?? 'none'}"`),
    ...(prior.patterns ?? []).slice(0, MAX_PATTERNS).map((p) => `- pattern id="${p.id}" title="${p.title}" status="${p.status}"`),
    ...(prior.semanticFindings ?? []).slice(0, 12).map((f) => `- finding key="${f.key}" path="${f.path}" severity="${f.severity}"`),
  ];
  return all.length > 0 ? ['', 'Current blueprint (keep stable IDs for unchanged items; omit removed ones):', ...all] : [];
}

/** Builds a domain-neutral prompt instructing the read-only Architect ACP session to inspect real code before emitting JSON. */
export function buildBlueprintPrompt(input: {
  readonly inventory: RepoInventory; readonly repoParts: readonly PartInput[];
  readonly targetParts: readonly PartInput[]; readonly targetFiles: readonly FileInput[];
  readonly targetFindings: readonly StaticFinding[]; readonly links: readonly LinkInput[];
  readonly changedPaths: readonly string[]; readonly isIncremental: boolean;
  readonly priorReview?: ArchitectureReviewData | null;
}): string {
  const fileCount = input.repoParts.reduce((sum, p) => sum + p.fileCount, 0) || input.targetFiles.length;
  const patternTarget = fileCount < SMALL_REPO_FILE_THRESHOLD ? '0-3 discovered conventions (0 is fine for small repos)' : '3-8 discovered patterns & conventions';
  const hotspots = [...input.targetFiles]
    .sort((a, b) => b.failedBuilds - a.failedBuilds || b.importedByCount - a.importedByCount || b.complexity - a.complexity || b.lines - a.lines)
    .slice(0, 10);
  const lines: string[] = [
    'You are the AI Architect for this codebase. Work in strict read-only mode: NEVER edit, create, or delete files.',
    'Step 1 — Inspect the actual code before writing JSON:',
    ...(input.inventory.manifests.length > 0 ? [`- Manifests: ${input.inventory.manifests.join(', ')}`] : []),
    ...(input.inventory.entrypoints.length > 0 ? [`- Entrypoints: ${input.inventory.entrypoints.slice(0, 10).join(', ')}`] : []),
    ...(input.inventory.docs.length > 0 ? [`- Living Docs (read for context only, exclude from repository citations): ${input.inventory.docs.join(', ')}`] : []),
    ...(hotspots.length > 0 ? [`- Key/complex modules: ${hotspots.map((f) => `${f.path} (${f.lines}L, ${f.importedByCount} callers, ${f.failedBuilds} failed)`).join(', ')}`] : []),
    ...(input.changedPaths.length > 0 ? [`- Changed files since last blueprint: ${input.changedPaths.slice(0, 16).join(', ')}`] : []),
    '',
    'Step 2 — Return ONLY one valid JSON object (no prose outside JSON, no Markdown formatting, no CS jargon like AST, cyclomatic, SCC, Tarjan, coupling, cohesion, fan-in, fan-out, monolithic, or heuristic).',
    '- Cite ONLY real repository paths that you inspected or that appear below.',
    '- Keep every summary and rule in crisp plain English for a product owner.',
    `- Return a non-empty systemSummary and at least 1 valid role. Return the COMPLETE current set of tiers, roles, flows, patterns (${patternTarget}), and semanticFindings — your reply atomically replaces prior lists so renamed or obsolete items are removed.`,
    ...(input.isIncremental ? ['- Reuse existing role/pattern IDs from "Current blueprint" where the concept is unchanged.'] : []),
    ...priorBlueprintLines(input.priorReview),
    '',
    'Discovered parts:',
    ...input.repoParts.map((p) => `- ${p.id}: ${p.name} at ${p.path} (${p.fileCount} files, ${p.troubleCount} trouble, ${p.watchCount} watch)`),
    ...(input.links.length > 0 ? ['', 'Static links:', ...input.links.slice(0, 12).map((l) => `- ${l.from} -> ${l.to} (${l.count}${l.busy ? ', busy' : ''})`)] : []),
    ...(input.targetParts.length > 0 ? ['', 'Parts to describe:', ...input.targetParts.map((p) => `- id="${p.id}" path="${p.path}" top=[${p.topFiles.slice(0, 4).map((f) => f.path).join(', ')}]`)] : []),
    ...(input.targetFindings.length > 0 ? ['', 'Findings to explain (1 sentence each):', ...input.targetFindings.slice(0, 16).map((f) => `- key="${f.key}" path="${f.path}" label="${f.label}" stats="${f.stats}"`)] : []),
    '',
    'JSON shape (example names only; every partId and "parts" key must be an id from "Discovered parts"): {"systemSummary":"<=2 plain sentences","tiers":[{"id":"ui","order":1,"label":"Interface","subtitle":"What people use"}],"roles":[{"id":"storefront","tierId":"ui","kind":"internal|external|shared","optional":false,"name":"Storefront","summary":"1 short phrase","overview":"1-2 sentences","paths":["apps/storefront"],"owns":[{"label":"Checkout pages","detail":"optional note"}],"staysOutOf":[{"label":"Payment rules","detail":"Billing module"}],"flowSteps":[{"order":1,"title":"Step","summary":"1 short phrase","file":"path"}],"patternIds":["one-client"],"partId":"apps/storefront"}],"flows":[{"id":"storefront->billing","fromRoleId":"storefront","toRoleId":"billing","label":"Submits orders","busy":false,"dashed":false}],"patterns":[{"id":"one-client","category":"Data access","title":"Short title","rule":"1 plain sentence","files":["path"],"status":"consistent|drifting","driftingFiles":["path"]}],"semanticFindings":[{"key":"unique-key","kind":"pattern_drift|duplicated_logic|boundary_leak|mixed_responsibilities","label":"Short label","severity":"trouble|watch|info","subject":"file","path":"path","why":"1 plain sentence","linkedFiles":["path"]}],"parts":{"apps/storefront":{"summary":"","overview":"","flowSteps":[{"folder":"dir/","name":"","summary":""}]}},"findings":{"findingKey":"1 plain sentence"}}',
  ];
  return lines.join('\n');
}

function parseBounds(raw: unknown): ArchitectureRole['owns'] {
  if (!Array.isArray(raw)) return [];
  const out: { label: string; detail?: string | null }[] = [];
  for (const item of raw.slice(0, MAX_BOUNDS)) {
    if (typeof item === 'string') { const label = sanitizePlainEnglish(item, 80, 1); if (label) out.push({ label }); }
    else if (item && typeof item === 'object') {
      const entry = item as Record<string, unknown>;
      const label = sanitizePlainEnglish(entry.label, 80, 1);
      const detail = sanitizePlainEnglish(entry.detail, 40, 1);
      if (label) out.push(detail ? { label, detail } : { label });
    }
  }
  return out;
}

function parseRoleFlowSteps(raw: unknown, inventory: RepoInventory): ArchitectureRole['flowSteps'] {
  if (!Array.isArray(raw)) return [];
  const out: ArchitectureRole['flowSteps'][number][] = [];
  for (const item of raw.slice(0, MAX_ROLE_STEPS)) {
    if (!item || typeof item !== 'object') continue;
    const entry = item as Record<string, unknown>;
    const title = sanitizePlainEnglish(entry.title, 48, 1);
    if (title) out.push({ order: out.length + 1, title, summary: sanitizePlainEnglish(entry.summary, 110, 1), file: normalizeRepoPath(entry.file, inventory) });
  }
  return out;
}

function parseTiers(raw: unknown): ArchitectureTier[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: ArchitectureTier[] = [];
  for (const item of raw.slice(0, MAX_TIERS)) {
    if (!item || typeof item !== 'object') continue;
    const entry = item as Record<string, unknown>;
    const id = slugifyId(entry.id);
    const label = sanitizePlainEnglish(entry.label, 48, 1);
    if (!id || !label || seen.has(id)) continue;
    seen.add(id);
    const order = typeof entry.order === 'number' && Number.isInteger(entry.order) && entry.order >= 0 ? entry.order : out.length + 1;
    out.push({ id, order, label, subtitle: sanitizePlainEnglish(entry.subtitle, 64, 1) });
  }
  return out.sort((a, b) => a.order - b.order);
}

const resolvePartId = (raw: unknown, roleId: string, validPartIds: ReadonlySet<string>): string | null =>
  typeof raw === 'string' && validPartIds.has(raw) ? raw : validPartIds.has(roleId) ? roleId : null;

function parseRoleEntry(item: unknown, inventory: RepoInventory, validPartIds: ReadonlySet<string>): StoredBlueprintRole | null {
  if (!item || typeof item !== 'object') return null;
  const entry = item as Record<string, unknown>;
  const id = slugifyId(entry.id);
  const name = sanitizePlainEnglish(entry.name, 56, 1);
  if (!id || !name) return null;
  const kind = typeof entry.kind === 'string' && ROLE_KINDS.has(entry.kind as ArchitectureRole['kind']) ? (entry.kind as ArchitectureRole['kind']) : 'internal';
  const overview = sanitizePlainEnglish(entry.overview, 320, 2);
  const patternIds = Array.isArray(entry.patternIds) ? [...new Set(entry.patternIds.map(slugifyId).filter(Boolean))].slice(0, MAX_PATTERNS) : [];
  return {
    id, tierId: slugifyId(entry.tierId) || 'core', kind, optional: entry.optional === true, name,
    summary: sanitizePlainEnglish(entry.summary, 140, 1), ...(overview ? { overview } : {}),
    paths: uniqueValidPaths(entry.paths, inventory, 6), owns: parseBounds(entry.owns), staysOutOf: parseBounds(entry.staysOutOf),
    flowSteps: parseRoleFlowSteps(entry.flowSteps, inventory), patternIds, partId: resolvePartId(entry.partId, id, validPartIds),
  };
}

function parseRoles(raw: unknown, inventory: RepoInventory, validPartIds: ReadonlySet<string>): StoredBlueprintRole[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: StoredBlueprintRole[] = [];
  for (const item of raw.slice(0, MAX_ROLES)) {
    const role = parseRoleEntry(item, inventory, validPartIds);
    if (role && !seen.has(role.id)) { seen.add(role.id); out.push(role); }
  }
  return out;
}

function parseFlows(raw: unknown): ArchitectureFlow[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: ArchitectureFlow[] = [];
  for (const item of raw.slice(0, MAX_FLOWS)) {
    if (!item || typeof item !== 'object') continue;
    const entry = item as Record<string, unknown>;
    const fromRoleId = slugifyId(entry.fromRoleId);
    const toRoleId = slugifyId(entry.toRoleId);
    const label = sanitizePlainEnglish(entry.label, 56, 1);
    const id = slugifyId(entry.id) || `${fromRoleId}->${toRoleId}`;
    if (!fromRoleId || !toRoleId || !label || seen.has(id)) continue;
    seen.add(id);
    out.push({ id, fromRoleId, toRoleId, label, busy: entry.busy === true, dashed: entry.dashed === true });
  }
  return out;
}

function patternDriftOf(entry: Record<string, unknown>, inventory: RepoInventory, files: readonly string[]) {
  const raw = Array.isArray(entry.driftingFiles) ? entry.driftingFiles : [];
  const driftingFiles = uniqueValidPaths(raw, inventory, MAX_LIST_PATHS);
  const unresolved = raw.length > 0 && driftingFiles.length < raw.length;
  if (files.length === 0 && driftingFiles.length === 0 && unresolved) return null;
  const isDrifting = driftingFiles.length > 0 || entry.status === 'drifting' || unresolved;
  return { status: (isDrifting ? 'drifting' : 'consistent') as ArchitecturePattern['status'], driftCount: driftingFiles.length, driftingFiles };
}
function parsePatternEntry(item: unknown, inventory: RepoInventory): ArchitecturePattern | null {
  if (!item || typeof item !== 'object') return null;
  const entry = item as Record<string, unknown>;
  const title = sanitizePlainEnglish(entry.title, 72, 1);
  const id = slugifyId(entry.id) || slugifyId(title);
  if (!id || !title) return null;
  const files = uniqueValidPaths(entry.files, inventory, 6);
  const drift = patternDriftOf(entry, inventory, files);
  if (!drift) return null;
  return { id, category: sanitizePlainEnglish(entry.category, 32, 1) || 'Convention', title, rule: sanitizePlainEnglish(entry.rule, 180, 1), files, ...drift };
}
function parsePatterns(raw: unknown, inventory: RepoInventory): ArchitecturePattern[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: ArchitecturePattern[] = [];
  for (const item of raw.slice(0, MAX_PATTERNS)) {
    const pattern = parsePatternEntry(item, inventory);
    if (pattern && !seen.has(pattern.id)) { seen.add(pattern.id); out.push(pattern); }
  }
  return out;
}

function semanticKey(raw: unknown, kind: string, path: string): string {
  const key = typeof raw === 'string' ? raw.trim().replace(/^architect:/, '').slice(0, 120) : '';
  return `architect:${slugifyId(key) ? key : `${kind}:${path}`}`;
}

function parseSemanticEntry(item: unknown, inventory: RepoInventory): ArchitectureSemanticFinding | null {
  if (!item || typeof item !== 'object') return null;
  const entry = item as Record<string, unknown>;
  const path = normalizeRepoPath(entry.path, inventory);
  const why = sanitizePlainEnglish(entry.why, 220, 1);
  if (!path || !why) return null;
  const kind = typeof entry.kind === 'string' && SEMANTIC_KINDS.has(entry.kind as ArchitectureSemanticFinding['kind']) ? (entry.kind as ArchitectureSemanticFinding['kind']) : 'pattern_drift';
  const severity = typeof entry.severity === 'string' && SEVERITIES.has(entry.severity as ArchitectureSemanticFinding['severity']) ? (entry.severity as ArchitectureSemanticFinding['severity']) : 'watch';
  return {
    key: semanticKey(entry.key, kind, path), kind, label: sanitizePlainEnglish(entry.label, 40, 1) || SEMANTIC_LABELS[kind],
    severity, subject: sanitizePlainEnglish(entry.subject, 80, 1) || basename(path), path, why,
    linkedFiles: uniqueValidPaths(entry.linkedFiles, inventory, 6),
  };
}

function sortAndCapSemantic(items: readonly ArchitectureSemanticFinding[]): ArchitectureSemanticFinding[] {
  return [...items]
    .sort((a, b) => SEVERITY_RANK[b.severity] - SEVERITY_RANK[a.severity] || a.key.localeCompare(b.key))
    .slice(0, MAX_SEMANTIC_FINDINGS);
}

function parseSemanticFindings(raw: unknown, inventory: RepoInventory): ArchitectureSemanticFinding[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: ArchitectureSemanticFinding[] = [];
  for (const item of raw) {
    const finding = parseSemanticEntry(item, inventory);
    if (finding && !seen.has(finding.key)) { seen.add(finding.key); out.push(finding); }
  }
  return sortAndCapSemantic(out);
}

/** Parses and sanitizes the Architect JSON response, dropping any cited paths absent from the real repo inventory. */
export function parseBlueprintResponse(raw: string, validPartIds: ReadonlySet<string>, validFindingKeys: ReadonlySet<string>, inventory: RepoInventory): ParsedBlueprintResponse | null {
  const json = extractJsonObject(raw);
  if (!json) return null;
  const legacy = parseReviewResponse(raw, validPartIds, validFindingKeys) ?? { systemSummary: '', parts: {}, findings: {} };
  const tiers = parseTiers(json.tiers);
  const roles = parseRoles(json.roles, inventory, validPartIds);
  const flows = parseFlows(json.flows);
  const patterns = parsePatterns(json.patterns, inventory);
  const semanticFindings = parseSemanticFindings(json.semanticFindings, inventory);
  return { ...legacy, hasBlueprint: tiers.length > 0 || roles.length > 0 || patterns.length > 0 || semanticFindings.length > 0, tiers, roles, flows, patterns, semanticFindings };
}

function mergeRecord<T>(prior: Readonly<Record<string, T>> | undefined, next: Readonly<Record<string, T>>, validKeys: ReadonlySet<string>): Record<string, T> {
  const merged: Record<string, T> = {};
  for (const [key, value] of Object.entries(prior ?? {})) if (validKeys.has(key)) merged[key] = value;
  return { ...merged, ...next };
}
function verifyFlows(flows: readonly ArchitectureFlow[], roles: readonly StoredBlueprintRole[], links: readonly LinkInput[]): ArchitectureFlow[] {
  const roleById = new Map(roles.map((r) => [r.id, r]));
  const linkCounts = new Map(links.map((l) => [`${l.from}\0${l.to}`, l.count]));
  return flows.flatMap((flow) => {
    const fromRole = roleById.get(flow.fromRoleId);
    const toRole = roleById.get(flow.toRoleId);
    if (!fromRole || !toRole) return [];
    const linkCount = fromRole.partId && toRole.partId ? linkCounts.get(`${fromRole.partId}\0${toRole.partId}`) : undefined;
    return [{ ...flow, verified: linkCount !== undefined, ...(linkCount !== undefined ? { count: linkCount } : {}) }];
  });
}
function priorBlueprintFields(prior: ArchitectureReviewData | null, links: readonly LinkInput[]): Partial<ArchitectureReviewData> {
  if (!prior || (!prior.blueprintVersion && !prior.roles?.length)) return {};
  return {
    ...(prior.blueprintVersion ? { blueprintVersion: prior.blueprintVersion } : {}),
    ...(prior.tiers ? { tiers: prior.tiers } : {}), ...(prior.roles ? { roles: prior.roles } : {}),
    ...(prior.flows ? { flows: verifyFlows(prior.flows, prior.roles ?? [], links) } : {}),
    ...(prior.patterns ? { patterns: prior.patterns } : {}), ...(prior.semanticFindings ? { semanticFindings: prior.semanticFindings } : {}),
  };
}
function blueprintFields(prior: ArchitectureReviewData | null, parsed: ParsedBlueprintResponse, links: readonly LinkInput[]): Partial<ArchitectureReviewData> {
  if (!parsed.hasBlueprint) return priorBlueprintFields(prior, links);
  return { blueprintVersion: BLUEPRINT_VERSION, tiers: parsed.tiers, roles: parsed.roles, flows: verifyFlows(parsed.flows, parsed.roles, links), patterns: parsed.patterns, semanticFindings: sortAndCapSemantic(parsed.semanticFindings) };
}

const keep = <T>(next: T | null | undefined, prior: T | null | undefined, fallback: T): T => next || prior || fallback;

/** Atomically replaces blueprint arrays (tiers, roles, flows, patterns, semanticFindings) while preserving untouched part/finding notes. */
export function mergeBlueprintData(params: {
  readonly prior: ArchitectureReviewData | null; readonly parsed: ParsedBlueprintResponse;
  readonly nextCommitSha: string | null; readonly reviewedAt: number; readonly model: string | null;
  readonly unchangedPartIds: ReadonlySet<string>; readonly unchangedFindingKeys: ReadonlySet<string>;
  readonly links?: readonly LinkInput[];
}): ArchitectureReviewData {
  const { prior, parsed } = params;
  return {
    reviewCommitId: keep(params.nextCommitSha, prior?.reviewCommitId, null), reviewedAt: params.reviewedAt,
    model: keep(params.model, prior?.model, null), systemSummary: keep(parsed.systemSummary, prior?.systemSummary, ''),
    parts: mergeRecord(prior?.parts, parsed.parts, params.unchangedPartIds),
    findings: mergeRecord(prior?.findings, parsed.findings, params.unchangedFindingKeys),
    ...blueprintFields(prior, parsed, params.links ?? []),
  };
}

export function computePatternSummary(patterns: readonly ArchitecturePattern[]): PatternSummary {
  const driftingCount = patterns.filter((p) => p.status === 'drifting').length;
  return { consistentCount: patterns.length - driftingCount, totalCount: patterns.length, driftingCount };
}

type SuppressionMap = ReadonlyMap<string, { readonly keptAsIs: boolean; readonly note: string | null }>;

const maxSeverity = (a: ViewFinding['severity'], b: ViewFinding['severity']): ViewFinding['severity'] =>
  SEVERITY_RANK[a] >= SEVERITY_RANK[b] ? a : b;
const supFlags = (sup: { readonly keptAsIs: boolean; readonly note: string | null } | undefined) =>
  ({ keptAsIs: sup?.keptAsIs ?? false, note: sup?.note ?? null });

function fuseOneStatic(
  finding: StaticFinding, semanticByPath: ReadonlyMap<string, ArchitectureSemanticFinding>,
  suppressions: SuppressionMap, aiFindingReasons: Readonly<Record<string, string>>, matchedPaths: Set<string>,
): ViewFinding {
  const flags = supFlags(suppressions.get(finding.key));
  const eligible = finding.kind !== 'outdated_doc' && finding.kind !== 'circular_imports';
  const semantic = eligible ? semanticByPath.get(finding.path) : undefined;
  if (!semantic) return { ...finding, why: aiFindingReasons[finding.key] || finding.why, ...flags, source: 'static' };
  matchedPaths.add(finding.path);
  const linkedFiles = finding.linkedFiles.length > 0 ? finding.linkedFiles : [...semantic.linkedFiles];
  return { ...finding, kind: semantic.kind, label: semantic.label, severity: maxSeverity(finding.severity, semantic.severity), why: semantic.why, linkedFiles, ...flags, source: 'architect' };
}

const semanticToView = (s: ArchitectureSemanticFinding, file: FileInput | undefined, suppressions: SuppressionMap): ViewFinding => ({
  key: s.key, kind: s.kind, label: s.label, severity: s.severity, subject: s.subject, path: s.path,
  partId: file?.partId ?? null, why: s.why, stats: file?.subtitle || 'Architect finding',
  linkedFiles: [...s.linkedFiles], actionLabel: 'Fix with Lead', ...supFlags(suppressions.get(s.key)), source: 'architect',
});

/** Deduplicates semantic Architect findings with static vital signs, preserving real file stats and severity floors. */
export function fuseFindings(
  staticFindings: readonly StaticFinding[], semanticFindings: readonly ArchitectureSemanticFinding[],
  files: readonly FileInput[], suppressions: SuppressionMap, aiFindingReasons: Readonly<Record<string, string>>,
): ViewFinding[] {
  const fileMap = new Map(files.map((f) => [f.path, f]));
  const semanticByPath = new Map<string, ArchitectureSemanticFinding>();
  for (const s of semanticFindings) {
    const prev = semanticByPath.get(s.path);
    if (!prev || SEVERITY_RANK[s.severity] > SEVERITY_RANK[prev.severity]) semanticByPath.set(s.path, s);
  }
  const matchedPaths = new Set<string>();
  const merged = staticFindings.map((finding) => fuseOneStatic(finding, semanticByPath, suppressions, aiFindingReasons, matchedPaths));
  for (const s of semanticFindings) if (!matchedPaths.has(s.path)) merged.push(semanticToView(s, fileMap.get(s.path), suppressions));
  return merged.sort((a, b) => SEVERITY_RANK[b.severity] - SEVERITY_RANK[a.severity] || a.key.localeCompare(b.key));
}

function roleHealth(role: StoredBlueprintRole, partById: ReadonlyMap<string, PartInput>, findings: readonly ViewFinding[]) {
  const part = role.partId ? partById.get(role.partId) : undefined;
  const matching = findings.filter((f) => !f.keptAsIs && f.severity !== 'info' && (
    (role.partId && f.partId === role.partId) || role.paths.some((p) => f.path === p || f.path.startsWith(`${p}/`))
  ));
  const troubleCount = part ? part.troubleCount : matching.filter((f) => f.severity === 'trouble').length;
  const watchCount = part ? part.watchCount : matching.filter((f) => f.severity === 'watch').length;
  return { troubleCount, watchCount, tone: part ? part.tone : groupTone(Math.max(1, matching.length), troubleCount, watchCount), statusLabel: statusLabelFor(troubleCount, watchCount, role.optional, role.kind) };
}

const blueprintSource = (stored: Pick<ArchitectureScanSnapshot, 'parts' | 'links' | 'files'>, review: ArchitectureReviewData | null) => {
  if (!review?.roles?.length) return buildFallbackBlueprint(stored.parts, stored.links, stored.files, review?.parts ?? {});
  return { tiers: review.tiers ?? [], roles: review.roles, flows: review.flows ?? [] };
};

/** Resolves the unified v3 blueprint view (falling back deterministically to discovered parts+links when no AI blueprint exists). */
export function resolveBlueprintView(
  stored: Pick<ArchitectureScanSnapshot, 'parts' | 'links' | 'files'>,
  review: ArchitectureReviewData | null, findings: readonly ViewFinding[],
): { tiers: ArchitectureTier[]; roles: ArchitectureRole[]; flows: ArchitectureFlow[]; patterns: ArchitecturePattern[]; patternSummary: PatternSummary } {
  const base = blueprintSource(stored, review);
  const partById = new Map(stored.parts.map((p) => [p.id, p]));
  const patterns = [...(review?.patterns ?? [])];
  const tiers = [...base.tiers];
  const tierIds = new Set(tiers.map((t) => t.id));
  const roles = base.roles.map((role) => {
    if (!tierIds.has(role.tierId)) { tiers.push({ id: role.tierId, order: tiers.length + 1, label: role.tierId, subtitle: '' }); tierIds.add(role.tierId); }
    return { ...role, ...roleHealth(role, partById, findings) };
  });
  const flows = verifyFlows(base.flows, base.roles, stored.links);
  return { tiers: tiers.sort((a, b) => a.order - b.order), roles, flows, patterns, patternSummary: computePatternSummary(patterns) };
}

const PCT_FOR_STAGE = { done: 100, writing: 88 } as const;
const READ_STEP_STATUS = { reading: 'running', failed: 'failed', writing: 'done', done: 'done' } as const;
const WRITE_STEP_STATUS = { done: 'done', writing: 'running', failed: 'failed', reading: 'pending' } as const;

/** Builds the multi-stage progress checklist displayed while mapping or updating the blueprint. */
export function buildCheckingSteps(params: {
  readonly fileCount: number; readonly windowDays: number; readonly readingLabel?: string;
  readonly readingPct?: number; readonly stage: 'reading' | 'writing' | 'done' | 'failed';
}): { steps: CheckingStep[]; progressPct: number } {
  const { fileCount, windowDays, readingLabel = 'Reading codebase…', readingPct = 50, stage } = params;
  const pct = stage === 'reading' ? Math.max(15, Math.min(82, readingPct)) : stage === 'failed' ? readingPct : PCT_FOR_STAGE[stage];
  const steps: CheckingStep[] = [
    { id: 'count', label: `Counted ${fileCount} ${fileCount === 1 ? 'file' : 'files'}`, status: 'done', detail: 'vital signs' },
    { id: 'history', label: `Read ${windowDays} days of git history`, status: 'done', detail: null },
    { id: 'read', label: readingLabel, status: READ_STEP_STATUS[stage], detail: stage === 'reading' ? `${pct}%` : null },
    { id: 'write', label: 'Write blueprint & patterns', status: WRITE_STEP_STATUS[stage], detail: null },
  ];
  return { steps, progressPct: pct };
}

/** Turns an ACP `tool_call` update payload into a concise human-readable reading label for live progress. */
export function extractToolCallLabel(payload: unknown, repoDir: string): string | null {
  const title = payload && typeof payload === 'object' ? (payload as { title?: unknown }).title : null;
  if (typeof title !== 'string' || !title.trim()) return null;
  const clean = title.replace(LEADING_VERB_RE, '').replace(repoDir, '').replace(/^[/\\]+/, '').trim();
  if (!clean) return null;
  return `Reading ${clean.length > 42 ? `…${clean.slice(-41)}` : clean}…`;
}
