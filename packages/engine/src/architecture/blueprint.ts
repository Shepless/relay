// Code-reading AI Architect blueprint engine: deterministic fallback tiers/roles/flows from static parts+links,
// grounded read-only ACP prompt construction, strict JSON parsing with jargon stripping and repo-path verification,
// atomic full-replacement blueprint merges with flow verification against scanned links, and finding ranking.
// This pass only draws the map; code quality and approaches are judged by `quality-review.ts`.
import { ARCHITECTURE_SEVERITY_LABELS, findingAreaOf, OWNER_VOICE_RULE, type RpcOutput } from '@relay-v3/contract';
import { existsSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import {
  extractJsonObject, mapBaseline, normalizePatternStatus, parseReviewResponse, sanitizePlainEnglish,
  type ArchitectureFlow, type ArchitecturePartReview, type ArchitecturePattern,
  type ArchitectureReviewData, type ArchitectureRole, type ArchitectureSemanticFinding,
  type ArchitectureTier, type StoredBlueprintRole,
} from './review';
import type { ArchitectureFolderCount, ArchitectureScanSnapshot } from './scanner';

type PartInput = ArchitectureScanSnapshot['parts'][number];
type FileInput = ArchitectureScanSnapshot['files'][number];
type LinkInput = ArchitectureScanSnapshot['links'][number];
type StaticFinding = ArchitectureScanSnapshot['findings'][number];
type ViewFinding = RpcOutput<'architecture.get'>['findings'][number];
type PatternSummary = NonNullable<RpcOutput<'architecture.get'>['patternSummary']>;
type CheckingStep = NonNullable<RpcOutput<'architecture.get'>['checking']['steps']>[number];
type Journey = NonNullable<RpcOutput<'architecture.get'>['journeys']>[number];
type JourneyStep = Journey['steps'][number];

export const BLUEPRINT_VERSION = 7;
const MAX_TIERS = 4;
const MAX_ROLES = 12;
const MAX_FLOWS = 20;
const MAX_BOUNDS = 6;
const MAX_ROLE_STEPS = 6;
const MAX_LIST_PATHS = 8;
const MAX_SUB_MODULES = 8;
const MAX_JOURNEYS = 4;
const MIN_JOURNEY_STEPS = 2;
const MAX_JOURNEY_STEPS = 6;
const MAX_JOURNEY_TITLE_CHARS = 48;
const MAX_JOURNEY_STEP_CHARS = 120;
const MAX_SLUG_CHARS = 48;
/** Two role IDs joined by `->`. */
const MAX_FLOW_REF_CHARS = 98;
const MAX_JOURNEYS_BYTES = 4096;
const ROLE_KINDS = new Set<ArchitectureRole['kind']>(['internal', 'external', 'shared']);
const SEVERITY_RANK: Readonly<Record<ViewFinding['severity'], number>> = { trouble: 2, watch: 1, info: 0 };
const MANIFEST_NAMES = new Set([
  'package.json', 'pnpm-workspace.yaml', 'tsconfig.json', 'cargo.toml', 'go.mod',
  'pyproject.toml', 'requirements.txt', 'docker-compose.yml', 'compose.yaml', 'dockerfile',
]);
const ENTRYPOINT_RE = /(?:^|\/)(?:main|index|app|server|cli|router|hub)\.(?:ts|tsx|js|jsx|mjs|py|go|rs)$/i;
const MAX_PATTERN_FILES = 20;
const PATTERN_WORDS = new Set([
  'adapter', 'factory', 'provider', 'registry', 'store', 'hook', 'composable', 'coordinator', 'supervisor', 'multiplexer',
  'hub', 'bus', 'router', 'strategy', 'strategies', 'repository', 'repositories', 'statemachine', 'pipeline', 'interface', 'type',
  'facade', 'proxy', 'proxies', 'bridge', 'builder', 'decorator', 'command', 'mediator', 'observer', 'middleware',
  'composite', 'actor', 'pubsub',
]);
const PATTERN_FOLDER_RE = /(?:^|\/)(?:adapters|factories|providers|registries|stores|hooks|composables|strategies|repositories|interfaces)\//i;
const NON_SOURCE_RE = /(?:^|\/)(?:tests?|__tests__|fixtures|__mocks__)\/|[._](?:test|spec)\.|(?:^|\/)test_/i;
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
  /** Files whose names suggest an abstraction layer, for the quality review to find design patterns in. */
  readonly patternFiles: readonly string[];
}
export interface ParsedBlueprintResponse {
  readonly systemSummary: string; readonly parts: Record<string, ArchitecturePartReview>;
  readonly findings: Record<string, string>;
  readonly tiers: ArchitectureTier[]; readonly roles: StoredBlueprintRole[];
  readonly flows: ArchitectureFlow[];
  /** As the reply told them; only those the finished map and the scan support are stored. */
  readonly journeys: Journey[];
}

const toPosix = (p: string): string => p.replaceAll('\\', '/').trim();
const slugifyId = (raw: unknown): string =>
  typeof raw === 'string' ? raw.toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, MAX_SLUG_CHARS) : '';
/** A flow's ID wherever a reply gives one: `a->b` keeps its arrow between two slugged role IDs, any other name is slugged whole. */
const flowIdOf = (raw: unknown): string => {
  const ends = typeof raw === 'string' ? raw.split('->').map(slugifyId) : [];
  return ends.length === 2 && ends.every(Boolean) ? ends.join('->') : slugifyId(raw);
};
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

/** Whether a file's name (or plural folder) reads as an abstraction layer; whole words only, so `github` is no hub. */
function isPatternSignal(path: string): boolean {
  if (NON_SOURCE_RE.test(path)) return false;
  if (PATTERN_FOLDER_RE.test(path)) return true;
  const name = path.slice(path.lastIndexOf('/') + 1).replace(/\.[^.]+$/, '');
  const words = name.replace(/([a-z0-9])([A-Z])/g, '$1 $2').toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
  if (words.length > 1 && words[0] === 'use') return true;
  const joined = words.map((word, i) => (word.startsWith('state') && words[i + 1]?.startsWith('machine') ? 'statemachine' : word));
  return joined.some((word) => PATTERN_WORDS.has(word) || PATTERN_WORDS.has(word.replace(/s$/, '')));
}

/** The most-imported signal files; bare type files rank last so they never crowd out behaviour. */
function pickPatternFiles(files: readonly FileInput[]): string[] {
  const typesOnly = (path: string): number => Number(/(?:^|\/)types?\.[^./]+$/i.test(path));
  return files
    .map((file) => ({ path: toPosix(file.path), importers: file.importedByCount ?? 0 }))
    .filter((file) => isPatternSignal(file.path))
    .sort((a, b) => typesOnly(a.path) - typesOnly(b.path) || b.importers - a.importers || a.path.localeCompare(b.path))
    .slice(0, MAX_PATTERN_FILES)
    .map((file) => file.path);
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
  return { files: fileSet, dirs, manifests: manifests.sort().slice(0, 12), entrypoints: entrypoints.sort(), docs, patternFiles: pickPatternFiles(files) };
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
  trouble > 0 ? `${ARCHITECTURE_SEVERITY_LABELS.trouble}: ${trouble}`
    : watch > 0 ? `${ARCHITECTURE_SEVERITY_LABELS.watch}: ${watch}`
      : kind === 'external' ? 'External tools' : optional ? 'Optional' : 'Clean';

type SubModule = NonNullable<ArchitectureRole['subModules']>[number];

const isWithin = (path: string, scope: string): boolean =>
  scope === '.' ? !path.includes('/') : path === scope || path.startsWith(`${scope}/`);

/** The scanned folders a role covers, biggest first. */
function folderModules(
  role: Pick<StoredBlueprintRole, 'partId' | 'paths'>, part: PartInput | undefined, folders: readonly ArchitectureFolderCount[],
): SubModule[] {
  const covers = (path: string): boolean => role.paths.length === 0 || role.paths.some((p) => p === part?.path || isWithin(path, p));
  return folders
    .filter((f) => f.partId === role.partId && f.name !== '.' && covers(f.path))
    .sort((a, b) => b.fileCount - a.fileCount || a.path.localeCompare(b.path))
    .slice(0, MAX_SUB_MODULES)
    .map((f) => ({ name: f.name, path: f.path, fileCount: f.fileCount }));
}

/** Synthesizes deterministic fallback tiers, roles, and labeled boundary flows directly from discovered parts and links.
 *  Ownership and process steps stay empty: only the AI Architect, having read the code, may claim them. */
export function buildFallbackBlueprint(
  parts: readonly PartInput[], links: readonly LinkInput[],
  partReviews: Readonly<Record<string, ArchitecturePartReview>> = {},
  folders: readonly ArchitectureFolderCount[] = [],
): { tiers: ArchitectureTier[]; roles: StoredBlueprintRole[]; flows: ArchitectureFlow[] } {
  const tierMap = new Map<string, ArchitectureTier>();
  const roles: StoredBlueprintRole[] = parts.map((part) => {
    const tier = classifyTier(part);
    tierMap.set(tier.id, tier);
    const ai = partReviews[part.id];
    return {
      id: part.id, tierId: tier.id, kind: isSharedPart(part) ? 'shared' : 'internal', optional: false,
      name: part.name, summary: ai?.summary || part.summary, ...(ai?.overview ? { overview: ai.overview } : {}),
      paths: [part.path], owns: [], staysOutOf: [], flowSteps: [], patternIds: [], partId: part.id,
      subModules: folderModules({ partId: part.id, paths: [part.path] }, part, folders),
    };
  });
  const roleById = new Map(roles.map((r) => [r.id, r]));
  const flows: ArchitectureFlow[] = links.filter((l) => roleById.has(l.from) && roleById.has(l.to)).slice(0, MAX_FLOWS).map((l) => {
    const target = roleById.get(l.to)!;
    return {
      id: `${l.from}->${l.to}`, fromRoleId: l.from, toRoleId: l.to,
      label: target.kind === 'shared' ? `Shared types (${l.count})` : `${l.count} ${l.count === 1 ? 'link' : 'links'}`,
      busy: l.busy, dashed: target.kind === 'shared', count: l.count, verified: true, kind: 'import',
    };
  });
  return { tiers: [...tierMap.values()].sort((a, b) => a.order - b.order), roles, flows };
}

function priorBlueprintLines(prior: ArchitectureReviewData | null | undefined): string[] {
  if (!prior) return [];
  const all = [
    ...(prior.roles ?? []).slice(0, MAX_ROLES).map((r) => `- role id="${r.id}" name="${r.name}" tier="${r.tierId}" partId="${r.partId ?? 'none'}"`),
  ];
  return all.length > 0 ? ['', 'Current blueprint (keep stable IDs for unchanged items; omit removed ones):', ...all] : [];
}

/** Where the voice rule applies in an Architecture reply, shared by the map and quality prompts. */
export const PLAIN_ENGLISH_FIELDS = 'In every headline, summary, title, rule, reason, cost and suggested fix, lead with what goes wrong for the person using the product and how to fix it, '
  + 'in everyday words with no raw variable names or file paths. Keep quotes, paths, symbols and engineering pattern names exact, in their own fields.';

/** Builds a domain-neutral prompt instructing the read-only Architect ACP session to inspect real code before emitting JSON. */
export function buildBlueprintPrompt(input: {
  readonly inventory: RepoInventory; readonly repoParts: readonly PartInput[];
  readonly targetParts: readonly PartInput[]; readonly targetFiles: readonly FileInput[];
  readonly targetFindings: readonly StaticFinding[]; readonly links: readonly LinkInput[];
  readonly changedPaths: readonly string[]; readonly isIncremental: boolean;
  readonly priorReview?: ArchitectureReviewData | null;
}): string {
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
    OWNER_VOICE_RULE,
    PLAIN_ENGLISH_FIELDS,
    '- Tiers are the layers of the product: a short everyday label (at most 48 characters) and a one-line purpose as subtitle (at most 64), like "Screens" and "Where you start work".',
    '- Each role summary is its card: one line of at most 80 characters that starts with a verb, like "Shows what needs your approval".',
    `- journeys: 2 to ${MAX_JOURNEYS} end-to-end "How it works" walkthroughs of different things a person does, ${MIN_JOURNEY_STEPS} to ${MAX_JOURNEY_STEPS} steps each, in order. Title at most ${MAX_JOURNEY_TITLE_CHARS} characters, each step summary at most ${MAX_JOURNEY_STEP_CHARS}; all journeys together under ${MAX_JOURNEYS_BYTES / 1024} KB.`,
    '- A journey step happens inside its roleId. To hand over to another role, also give toRoleId and the flowId of one of your flows from roleId to it, and only where the code of roleId imports code of toRoleId; the next step then starts at toRoleId. Without a handover, the next step stays in the same role. The last step has no handover and says what the person ends up with. A journey that breaks these rules is thrown away; leave journeys out rather than guess.',
    `- subModules: up to ${MAX_SUB_MODULES} real folders or files inside the role, each with a short name and what it does.`,
    '- Flow kind: "import" when one side imports the other\'s code; "runtime" for HTTP, sockets, processes, queues, files, databases or outside services.',
    `- Return a non-empty systemSummary and at least 1 valid role. Return the COMPLETE current set of tiers, roles, flows, and journeys — your reply atomically replaces prior lists so renamed or obsolete items are removed.`,
    ...(input.isIncremental ? ['- Reuse existing role IDs from "Current blueprint" where the concept is unchanged.'] : []),
    ...priorBlueprintLines(input.priorReview),
    '',
    'Discovered parts:',
    ...input.repoParts.map((p) => `- ${p.id}: ${p.name} at ${p.path} (${p.fileCount} files, ${p.troubleCount} trouble, ${p.watchCount} watch)`),
    ...(input.links.length > 0 ? ['', 'Static links:', ...input.links.slice(0, 12).map((l) => `- ${l.from} -> ${l.to} (${l.count}${l.busy ? ', busy' : ''})`)] : []),
    ...(input.targetParts.length > 0 ? ['', 'Parts to describe:', ...input.targetParts.map((p) => `- id="${p.id}" path="${p.path}" top=[${p.topFiles.slice(0, 4).map((f) => f.path).join(', ')}]`)] : []),
    ...(input.targetFindings.length > 0 ? ['', 'Findings to explain (1 sentence each):', ...input.targetFindings.slice(0, 16).map((f) => `- key="${f.key}" path="${f.path}" label="${f.label}" stats="${f.stats}"`)] : []),
    '',
    'JSON shape (example names only; every partId and "parts" key must be an id from "Discovered parts"): {"systemSummary":"<=2 plain sentences","tiers":[{"id":"ui","order":1,"label":"Screens","subtitle":"Where you start work"}],"roles":[{"id":"storefront","tierId":"ui","kind":"internal|external|shared","optional":false,"name":"Storefront","summary":"1 short phrase","overview":"1-2 sentences","paths":["apps/storefront"],"owns":[{"label":"Checkout pages","detail":"optional note"}],"staysOutOf":[{"label":"Payment rules","detail":"Billing module"}],"flowSteps":[{"order":1,"title":"Step","summary":"1 short phrase","file":"path"}],"partId":"apps/storefront","subModules":[{"name":"Cart","path":"apps/storefront/cart","summary":"1 short phrase"}]}],"flows":[{"id":"storefront->billing","fromRoleId":"storefront","toRoleId":"billing","label":"Submits orders","kind":"import|runtime","busy":false,"dashed":false}],"journeys":[{"id":"place-order","title":"Place an order","steps":[{"roleId":"storefront","toRoleId":"billing","flowId":"storefront->billing","summary":"You check out and the order goes to payment"},{"roleId":"billing","summary":"You get a receipt"}]}],"parts":{"apps/storefront":{"summary":"","overview":""}},"findings":{"findingKey":"1 plain sentence"}}',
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

/** Keeps only sub-modules that hold real files; their counts are counted here, never taken from the reply. */
function parseSubModules(raw: unknown, inventory: RepoInventory): SubModule[] {
  if (!Array.isArray(raw)) return [];
  const out = new Map<string, SubModule>();
  for (const item of raw) {
    if (out.size >= MAX_SUB_MODULES || !item || typeof item !== 'object') continue;
    const entry = item as Record<string, unknown>;
    const name = sanitizePlainEnglish(entry.name, 48, 1);
    const path = normalizeRepoPath(entry.path, inventory);
    if (!name || !path || out.has(path)) continue;
    const fileCount = [...inventory.files].filter((f) => isWithin(f, path) && !MANIFEST_NAMES.has(f.slice(f.lastIndexOf('/') + 1).toLowerCase())).length;
    const summary = sanitizePlainEnglish(entry.summary, 110, 1);
    if (fileCount > 0) out.set(path, { name, path, fileCount, ...(summary ? { summary } : {}) });
  }
  return [...out.values()];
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
  const subModules = parseSubModules(entry.subModules, inventory);
  return {
    id, tierId: slugifyId(entry.tierId) || 'core', kind, optional: entry.optional === true, name,
    summary: sanitizePlainEnglish(entry.summary, 140, 1), ...(overview ? { overview } : {}),
    paths: uniqueValidPaths(entry.paths, inventory, 6), owns: parseBounds(entry.owns), staysOutOf: parseBounds(entry.staysOutOf),
    flowSteps: parseRoleFlowSteps(entry.flowSteps, inventory), patternIds: [], partId: resolvePartId(entry.partId, id, validPartIds),
    ...(subModules.length > 0 ? { subModules } : {}),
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

const flowKindOf = (raw: unknown): Pick<ArchitectureFlow, 'kind'> => (raw === 'import' || raw === 'runtime' ? { kind: raw } : {});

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
    const id = flowIdOf(entry.id) || `${fromRoleId}->${toRoleId}`;
    if (!fromRoleId || !toRoleId || !label || seen.has(id)) continue;
    seen.add(id);
    out.push({ id, fromRoleId, toRoleId, label, busy: entry.busy === true, dashed: entry.dashed === true, ...flowKindOf(entry.kind) });
  }
  return out;
}

/** Plain journey text, or null when it is empty or too long: a walkthrough is never shown cut off. */
function journeyText(raw: unknown, maxChars: number): string | null {
  if (typeof raw !== 'string' || raw.length > maxChars * 4) return null;
  const text = sanitizePlainEnglish(raw, Number.MAX_SAFE_INTEGER);
  return text && text.length <= maxChars ? text : null;
}

/** A role or journey reference slugged as their IDs are; null when too long to match without cutting it. */
const slugRef = (raw: unknown): string | null =>
  (typeof raw === 'string' && raw.length <= MAX_SLUG_CHARS ? slugifyId(raw) || null : null);

/** A flow reference read as flow IDs are; null when too long to match without cutting it. */
const flowRef = (raw: unknown): string | null =>
  (typeof raw === 'string' && raw.length <= (raw.includes('->') ? MAX_FLOW_REF_CHARS : MAX_SLUG_CHARS) ? flowIdOf(raw) || null : null);

function parseJourneyStep(item: unknown): JourneyStep | null {
  if (!item || typeof item !== 'object') return null;
  const entry = item as Record<string, unknown>;
  const roleId = slugRef(entry.roleId);
  const summary = journeyText(entry.summary, MAX_JOURNEY_STEP_CHARS);
  const toRoleId = entry.toRoleId == null ? undefined : slugRef(entry.toRoleId);
  const flowId = entry.flowId == null ? undefined : flowRef(entry.flowId);
  if (!roleId || !summary || toRoleId === null || flowId === null) return null;
  return { roleId, summary, ...(toRoleId ? { toRoleId } : {}), ...(flowId ? { flowId } : {}) };
}

function parseJourney(item: unknown): Journey | null {
  if (!item || typeof item !== 'object') return null;
  const entry = item as Record<string, unknown>;
  const title = journeyText(entry.title, MAX_JOURNEY_TITLE_CHARS);
  const id = slugRef(entry.id ?? title);
  const raw = entry.steps;
  if (!title || !id || !Array.isArray(raw) || raw.length < MIN_JOURNEY_STEPS || raw.length > MAX_JOURNEY_STEPS) return null;
  const steps = raw.map(parseJourneyStep);
  return steps.every((step) => step !== null) ? { id, title, steps } : null;
}

/** Each well-formed journey on its own; journeys sharing an ID cannot be told apart, so none of them is kept. */
function parseJourneys(raw: unknown): Journey[] {
  if (!Array.isArray(raw)) return [];
  const parsed = raw.slice(0, MAX_JOURNEYS).flatMap((item) => parseJourney(item) ?? []);
  return parsed.filter((journey) => parsed.every((other) => other === journey || other.id !== journey.id));
}

/** Parses and sanitizes the Architect JSON response, dropping any cited paths absent from the real repo inventory. */
export function parseBlueprintResponse(raw: string, validPartIds: ReadonlySet<string>, validFindingKeys: ReadonlySet<string>, inventory: RepoInventory): ParsedBlueprintResponse | null {
  // Only a reply that is nothing but `{}` reads as an incomplete blueprint; one beside other text is not the reply.
  const json = raw.trim() === '{}' ? {}
    : extractJsonObject(raw, (reply) => Array.isArray(reply.roles) || typeof reply.systemSummary === 'string');
  if (!json) return null;
  // Read the notes from the object chosen here, never from another one in the reply.
  const legacy = parseReviewResponse(JSON.stringify(json), validPartIds, validFindingKeys) ?? { systemSummary: '', parts: {}, findings: {} };
  const tiers = parseTiers(json.tiers);
  const roles = parseRoles(json.roles, inventory, validPartIds);
  const flows = parseFlows(json.flows);
  return { ...legacy, tiers, roles, flows, journeys: parseJourneys(json.journeys) };
}

function mergeRecord<T>(prior: Readonly<Record<string, T>> | undefined, next: Readonly<Record<string, T>>, validKeys: ReadonlySet<string>): Record<string, T> {
  const merged: Record<string, T> = {};
  for (const [key, value] of Object.entries(prior ?? {})) if (validKeys.has(key)) merged[key] = value;
  return { ...merged, ...next };
}

const isOutsideRepo = (role: StoredBlueprintRole): boolean => role.kind === 'external' || !role.partId;

/** A scanned link proves an import. Without one, a flow is a runtime boundary, which imports cannot show, and so is any
 *  flow to something outside the repo. Links are only scanned between parts, so a missing one says nothing about two
 *  roles in the same part; only an import claimed between two different parts stays unproven. */
function verifyFlow(flow: ArchitectureFlow, from: StoredBlueprintRole, to: StoredBlueprintRole, linkCount: number | undefined): ArchitectureFlow {
  if (linkCount !== undefined) return { ...flow, kind: flow.kind ?? 'import', verified: true, count: linkCount };
  const kind = isOutsideRepo(from) || isOutsideRepo(to) ? 'runtime' : flow.kind ?? 'runtime';
  // A stored flow still carries the count of a link that has since gone.
  const { id, fromRoleId, toRoleId, label, busy, dashed } = flow;
  return { id, fromRoleId, toRoleId, label, busy, ...(dashed === undefined ? {} : { dashed }), kind, verified: kind === 'runtime' || from.partId === to.partId };
}

function verifyFlows(flows: readonly ArchitectureFlow[], roles: readonly StoredBlueprintRole[], links: readonly LinkInput[]): ArchitectureFlow[] {
  const roleById = new Map(roles.map((r) => [r.id, r]));
  const linkCounts = new Map(links.map((l) => [`${l.from}\0${l.to}`, l.count]));
  return flows.flatMap((flow) => {
    const fromRole = roleById.get(flow.fromRoleId);
    const toRole = roleById.get(flow.toRoleId);
    if (!fromRole || !toRole) return [];
    const linkCount = fromRole.partId && toRole.partId ? linkCounts.get(`${fromRole.partId}\0${toRole.partId}`) : undefined;
    return [verifyFlow(flow, fromRole, toRole, linkCount)];
  });
}

const keep = <T>(next: T | null | undefined, prior: T | null | undefined, fallback: T): T => next || prior || fallback;

/** What the map is drawn from: which parts exist and which depend on which, not how many files or links they hold. */
export function mapSignature(parts: readonly PartInput[], links: readonly LinkInput[]): string {
  const pathById = new Map(parts.map((part) => [part.id, part.path]));
  return JSON.stringify([
    parts.map((part) => part.path).sort(),
    links.map((link) => `${pathById.get(link.from)}>${pathById.get(link.to)}`).sort(),
  ]);
}

/** Folds one review into the stored payload. The quality lists are always replaced whole; the map lists only when it
 *  was redrawn (`map`), in which case notes on untouched parts and findings are preserved. */
export function mergeBlueprintData(params: {
  readonly prior: ArchitectureReviewData | null; readonly map: ParsedBlueprintResponse | null;
  readonly quality: { readonly patterns: readonly ArchitecturePattern[]; readonly semanticFindings: readonly ArchitectureSemanticFinding[] };
  readonly nextCommitSha: string | null; readonly reviewedAt: number; readonly model: string | null;
  readonly unchangedPartIds: ReadonlySet<string>; readonly unchangedFindingKeys: ReadonlySet<string>;
  readonly parts: readonly PartInput[]; readonly links: readonly LinkInput[]; readonly files: readonly FileInput[];
}): ArchitectureReviewData {
  const { prior, map, quality } = params;
  const flows = map ? verifyFlows(map.flows, map.roles, params.links) : [];
  const drawn = map ? {
    systemSummary: map.systemSummary,
    parts: mergeRecord(prior?.parts, map.parts, params.unchangedPartIds),
    findings: mergeRecord(prior?.findings, map.findings, params.unchangedFindingKeys),
    tiers: map.tiers, roles: map.roles, flows,
    journeys: verifyJourneys(map.journeys, map.roles, flows, params.parts, params.files),
    mapSignature: mapSignature(params.parts, params.links), mapCommitId: keep(params.nextCommitSha, mapBaseline(prior), null),
  } : { systemSummary: '', parts: {}, findings: {}, ...prior, mapCommitId: mapBaseline(prior) };
  return {
    ...drawn, qualityPending: false, reviewCommitId: keep(params.nextCommitSha, prior?.reviewCommitId, null), reviewedAt: params.reviewedAt,
    model: keep(params.model, prior?.model, null), blueprintVersion: BLUEPRINT_VERSION,
    patterns: quality.patterns, semanticFindings: quality.semanticFindings,
  };
}

export function computePatternSummary(patterns: readonly ArchitecturePattern[]): PatternSummary {
  const countOf = (status: ArchitecturePattern['status']): number => patterns.filter((p) => p.status === status).length;
  return { goodCount: countOf('good'), rethinkCount: countOf('rethink'), mixedCount: countOf('mixed'), totalCount: patterns.length };
}

type SuppressionMap = ReadonlyMap<string, { readonly keptAsIs: boolean; readonly note: string | null }>;

const supFlags = (sup: { readonly keptAsIs: boolean; readonly note: string | null } | undefined) =>
  ({ keptAsIs: sup?.keptAsIs ?? false, note: sup?.note ?? null });

const bySeverity = (a: { readonly severity: ViewFinding['severity'] }, b: { readonly severity: ViewFinding['severity'] }): number =>
  SEVERITY_RANK[b.severity] - SEVERITY_RANK[a.severity];

/** Which issue group a finding was judged as, and what a design one rests on and proposes. */
const designOf = ({ area, support, refactor }: ArchitectureSemanticFinding): Pick<ViewFinding, 'area' | 'support' | 'refactor'> => ({
  ...(area === undefined ? {} : { area }), ...(refactor === undefined ? {} : { refactor }),
  ...(support === undefined ? {} : { support: support.map(({ path, quote, quoteLine }) => ({ path, quote, quoteLine })) }),
});

const semanticToView = (s: ArchitectureSemanticFinding, file: FileInput | undefined, suppressions: SuppressionMap): ViewFinding => ({
  key: s.key, kind: s.kind, label: s.label, severity: s.severity, subject: s.subject, path: s.path,
  partId: file?.partId ?? null, why: s.why, stats: file?.subtitle || 'Architect finding',
  linkedFiles: [...s.linkedFiles], actionLabel: 'Fix with Lead', ...supFlags(suppressions.get(s.key)), source: 'architect',
  ...(s.quote === undefined ? {} : { quote: s.quote }), ...(s.quoteLine === undefined ? {} : { quoteLine: s.quoteLine }),
  ...(s.costToOwner === undefined ? {} : { costToOwner: s.costToOwner }),
  ...(s.simplerAlternative === undefined ? {} : { simplerAlternative: s.simplerAlternative }),
  ...(s.status === undefined ? {} : { status: s.status }),
  ...designOf(s),
});

/** Lists every Architect finding ahead of every static one, each under its own key, so neither hides or re-grades the other. */
export function fuseFindings(
  staticFindings: readonly StaticFinding[], semanticFindings: readonly ArchitectureSemanticFinding[],
  files: readonly FileInput[], suppressions: SuppressionMap, aiFindingReasons: Readonly<Record<string, string>>,
): ViewFinding[] {
  const fileMap = new Map(files.map((f) => [f.path, f]));
  const reviewed = semanticFindings.map((s) => semanticToView(s, fileMap.get(s.path), suppressions));
  const scanned = staticFindings.map((finding): ViewFinding => (
    { ...finding, why: aiFindingReasons[finding.key] || finding.why, ...supFlags(suppressions.get(finding.key)), source: 'static' }
  ));
  // Stable sorts keep the review's and the scan's own order within each severity.
  return [...reviewed.sort(bySeverity), ...scanned.sort(bySeverity)];
}

/** Whether a file belongs to a role. A role covering its whole part leaves out files of other parts nested inside it. */
function roleCovers(role: StoredBlueprintRole, part: PartInput | undefined, parts: readonly PartInput[]): (file: string) => boolean {
  const scopes = role.paths.length > 0 ? role.paths : part ? [part.path] : [];
  const nested = part ? parts.filter((p) => p.path.startsWith(`${part.path}/`)) : [];
  return (file) => scopes.some((scope) => (
    isWithin(file, scope) && !(scope === part?.path && nested.some((p) => isWithin(file, p.path)))
  ));
}

/** `from\0to` for every pair of roles where a scanned file of one imports a file of the other. A file two roles cover
 *  is evidence for neither. */
function importedPairs(
  roles: readonly StoredBlueprintRole[], parts: readonly PartInput[], files: readonly FileInput[],
): ReadonlySet<string> {
  const partById = new Map(parts.map((p) => [p.id, p]));
  const scopes = roles.map((role) => ({ id: role.id, covers: roleCovers(role, role.partId ? partById.get(role.partId) : undefined, parts) }));
  const owners = new Map<string, string>();
  for (const { path } of files) {
    const [owner, second] = scopes.filter((scope) => scope.covers(path));
    if (owner && !second) owners.set(path, owner.id);
  }
  return new Set(files.flatMap((file) => {
    const from = owners.get(file.path);
    return from ? file.imports.flatMap((target) => (owners.has(target) ? `${from}\0${owners.get(target)!}` : [])) : [];
  }));
}

/** The journey with each handover naming both its role and flow, or null when any step does not hold. */
function resolveJourney(journey: Journey, roleIds: ReadonlySet<string>, hops: readonly ArchitectureFlow[]): Journey | null {
  const steps: JourneyStep[] = [];
  let at: string | undefined;
  for (const step of journey.steps) {
    if (!roleIds.has(step.roleId) || (at !== undefined && step.roleId !== at)) return null;
    if (step.toRoleId === undefined && step.flowId === undefined) {
      steps.push(step);
      at = step.roleId;
      continue;
    }
    const [hop, second] = hops.filter((flow) => flow.fromRoleId === step.roleId
      && (step.toRoleId === undefined || flow.toRoleId === step.toRoleId)
      && (step.flowId === undefined || flow.id === step.flowId));
    if (!hop || second) return null;
    steps.push({ ...step, toRoleId: hop.toRoleId, flowId: hop.id });
    at = hop.toRoleId;
  }
  // It ends on an outcome, not on a handover nobody picks up.
  return steps.at(-1)?.toRoleId === undefined ? { ...journey, steps } : null;
}

/** The journeys whose every step the map and the current scan support. A broken one is dropped whole, never spliced,
 *  and trailing ones go when together they are too long. */
function verifyJourneys(
  journeys: readonly Journey[], roles: readonly StoredBlueprintRole[], flows: readonly ArchitectureFlow[],
  parts: readonly PartInput[], files: readonly FileInput[],
): Journey[] {
  if (journeys.length === 0) return [];
  const roleIds = new Set(roles.map((r) => r.id));
  const imported = importedPairs(roles, parts, files);
  const hops = flows.filter((f) => f.verified === true && f.fromRoleId !== f.toRoleId && imported.has(`${f.fromRoleId}\0${f.toRoleId}`));
  const kept = journeys.flatMap((journey) => resolveJourney(journey, roleIds, hops) ?? []);
  while (Buffer.byteLength(JSON.stringify(kept)) > MAX_JOURNEYS_BYTES) kept.pop();
  return kept;
}

const isOpen = (f: ViewFinding): boolean => !f.keptAsIs && f.status !== 'may_be_fixed';

/** A finding that still counts against health: open, more than a note, and not a design issue, which never lowers it. */
const countsAgainstHealth = (f: ViewFinding): boolean => isOpen(f) && f.severity !== 'info' && findingAreaOf(f) !== 'structure';

/** How many findings of each area are open. */
export function countOpenAreas(findings: readonly ViewFinding[]): { bugCount: number; structureCount: number } {
  const areas = findings.filter(isOpen).map(findingAreaOf);
  return { bugCount: areas.filter((a) => a === 'bug').length, structureCount: areas.filter((a) => a === 'structure').length };
}

type HealthTotals = Pick<ArchitectureScanSnapshot, 'troubleCount' | 'watchCount' | 'healthPct' | 'watchPct' | 'troublePct'>;

/** Rounded share of the files, never 0 while something is affected. */
const sharePct = (affected: number, total: number): number =>
  affected === 0 ? 0 : Math.min(100, Math.max(1, Math.round((affected / Math.max(1, total)) * 100)));

/** Adds the open AI findings to the scan's counts, for the whole repo and each part; scan facts are already counted by the scan. */
export function foldAiFindings(
  stored: HealthTotals & Pick<ArchitectureScanSnapshot, 'files'>, parts: RpcOutput<'architecture.get'>['parts'], findings: readonly ViewFinding[],
): HealthTotals & { parts: RpcOutput<'architecture.get'>['parts'] } {
  const open = findings.filter((f) => f.source === 'architect' && countsAgainstHealth(f));
  const { troubleCount, watchCount, healthPct, watchPct, troublePct } = stored;
  if (open.length === 0) return { parts, troubleCount, watchCount, healthPct, watchPct, troublePct };
  const count = (list: readonly ViewFinding[], severity: ViewFinding['severity']) => list.filter((f) => f.severity === severity).length;
  const troubled = new Set(open.filter((f) => f.severity === 'trouble').map((f) => f.path));
  // A file is counted once, under its worst signal.
  const watched = new Set([
    ...stored.files.filter((f) => f.tone === 'watch').map((f) => f.path),
    ...open.filter((f) => f.severity === 'watch').map((f) => f.path),
  ].filter((path) => !troubled.has(path)));
  const troubleShare = sharePct(troubled.size, stored.files.length);
  const watchShare = Math.min(100 - troubleShare, sharePct(watched.size, stored.files.length));
  return {
    troubleCount: troubleCount + count(open, 'trouble'), watchCount: watchCount + count(open, 'watch'),
    troublePct: troubleShare, watchPct: watchShare, healthPct: 100 - troubleShare - watchShare,
    parts: parts.map((part) => {
      const own = open.filter((f) => f.partId === part.id);
      if (own.length === 0) return part;
      const trouble = part.troubleCount + count(own, 'trouble');
      const watch = part.watchCount + count(own, 'watch');
      return {
        ...part, troubleCount: trouble, watchCount: watch,
        tone: trouble > 0 ? 'trouble' as const : 'watch' as const, statusLabel: statusLabelFor(trouble, watch, false, 'internal'),
      };
    }),
  };
}

function roleHealth(role: StoredBlueprintRole, part: PartInput | undefined, covers: (file: string) => boolean, findings: readonly ViewFinding[]) {
  const wholePart = part && (role.paths.length === 0 || role.paths.includes(part.path)) ? part : undefined;
  const matching = findings.filter((f) => countsAgainstHealth(f) && ((wholePart && f.partId === wholePart.id) || covers(f.path)));
  const troubleCount = matching.filter((f) => f.severity === 'trouble').length;
  const watchCount = matching.filter((f) => f.severity === 'watch').length;
  const tone: ArchitectureRole['tone'] = troubleCount > 0 ? 'trouble' : watchCount > 0 ? 'watch' : 'calm';
  return { troubleCount, watchCount, tone, statusLabel: statusLabelFor(troubleCount, watchCount, role.optional, role.kind) };
}

type MapSource = Pick<ArchitectureScanSnapshot, 'parts' | 'links' | 'folders' | 'files'>;

const blueprintSource = (stored: MapSource, review: ArchitectureReviewData | null) => {
  if (!review?.roles?.length) return { ...buildFallbackBlueprint(stored.parts, stored.links, review?.parts ?? {}, stored.folders), journeys: [] };
  return { tiers: review.tiers ?? [], roles: review.roles, flows: review.flows ?? [], journeys: review.journeys ?? [] };
};

/** The Architect's labels with this scan's counts, or the scanned folders when it named none. */
function roleModules(role: StoredBlueprintRole, part: PartInput | undefined, folders: readonly ArchitectureFolderCount[]): SubModule[] {
  if (!role.subModules?.length) return folderModules(role, part, folders);
  const counts = new Map(folders.filter((f) => f.name !== '.').map((f) => [f.path, f.fileCount]));
  return role.subModules.map((m) => ({ ...m, fileCount: (m.path === undefined ? undefined : counts.get(m.path)) ?? m.fileCount }));
}

const rolePatternIds = (covers: (file: string) => boolean, patterns: readonly ArchitecturePattern[]): string[] =>
  patterns.filter((p) => [...p.files, ...p.driftingFiles, ...(p.interfaceFiles ?? []), ...(p.implementations ?? [])].some(covers)).map((p) => p.id);

/** Resolves the unified v3 blueprint view (falling back deterministically to discovered parts+links when no AI blueprint exists). */
export function resolveBlueprintView(
  stored: MapSource, review: ArchitectureReviewData | null, findings: readonly ViewFinding[],
): {
  tiers: ArchitectureTier[]; roles: ArchitectureRole[]; flows: ArchitectureFlow[]; journeys: Journey[];
  patterns: ArchitecturePattern[]; patternSummary: PatternSummary;
} {
  const base = blueprintSource(stored, review);
  const partById = new Map(stored.parts.map((p) => [p.id, p]));
  const patterns = (review?.patterns ?? []).map((p) => ({ ...p, status: normalizePatternStatus(p.status) ?? 'mixed' }));
  const tiers = [...base.tiers];
  const tierIds = new Set(tiers.map((t) => t.id));
  const roles = base.roles.map((role) => {
    if (!tierIds.has(role.tierId)) { tiers.push({ id: role.tierId, order: tiers.length + 1, label: role.tierId, subtitle: '' }); tierIds.add(role.tierId); }
    const part = role.partId ? partById.get(role.partId) : undefined;
    const covers = roleCovers(role, part, stored.parts);
    return {
      ...role, ...roleHealth(role, part, covers, findings),
      subModules: roleModules(role, part, stored.folders ?? []), patternIds: rolePatternIds(covers, patterns),
    };
  });
  const flows = verifyFlows(base.flows, base.roles, stored.links);
  const journeys = verifyJourneys(base.journeys, base.roles, flows, stored.parts, stored.files);
  return { tiers: tiers.sort((a, b) => a.order - b.order), roles, flows, journeys, patterns, patternSummary: computePatternSummary(patterns) };
}

const PCT_FOR_STAGE = { done: 100, writing: 96 } as const;
const READ_STEP_STATUS = { reading: 'running', failed: 'failed', writing: 'done', done: 'done' } as const;
const WRITE_STEP_STATUS = { done: 'done', writing: 'running', failed: 'failed', reading: 'pending' } as const;

/** Builds the multi-stage progress checklist displayed while mapping or updating the blueprint. */
export function buildCheckingSteps(params: {
  readonly fileCount: number; readonly windowDays: number; readonly readingLabel?: string;
  readonly readingPct?: number; readonly stage: 'reading' | 'writing' | 'done' | 'failed';
}): { steps: CheckingStep[]; progressPct: number } {
  const { fileCount, windowDays, readingLabel = 'Reading codebase…', readingPct = 50, stage } = params;
  const pct = stage === 'reading' ? Math.max(5, Math.min(95, readingPct)) : stage === 'failed' ? readingPct : PCT_FOR_STAGE[stage];
  const steps: CheckingStep[] = [
    { id: 'count', label: `Counted ${fileCount} ${fileCount === 1 ? 'file' : 'files'}`, status: 'done', detail: 'vital signs' },
    { id: 'history', label: `Read ${windowDays} days of git history`, status: 'done', detail: null },
    { id: 'read', label: readingLabel, status: READ_STEP_STATUS[stage], detail: stage === 'reading' ? `${pct}%` : null },
    { id: 'write', label: 'Write blueprint & patterns', status: WRITE_STEP_STATUS[stage], detail: null },
  ];
  return { steps, progressPct: pct };
}

/** The file an ACP `tool_call` update payload names, shortened for the live progress label. */
export function extractToolCallTarget(payload: unknown, repoDir: string): string | null {
  const title = payload && typeof payload === 'object' ? (payload as { title?: unknown }).title : null;
  if (typeof title !== 'string' || !title.trim()) return null;
  const clean = title.replace(LEADING_VERB_RE, '').replace(repoDir, '').replace(/^[/\\]+/, '').trim();
  if (!clean) return null;
  return clean.length > 42 ? `…${clean.slice(-41)}` : clean;
}
