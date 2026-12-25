// The AI Quality Review: judges code and approaches, separately from the map pass. Nothing the model claims about a
// file is stored unless its quote is found in that file, and finding IDs are computed here, not taken from the reply.
import { createHash } from 'node:crypto';
import { basename, join } from 'node:path';
import {
  architectureKindLabel, cleanPlainText, findingAreaOf, OWNER_VOICE_RULE, type ArchitectureFindingArea,
} from '@relay-v3/contract';
import { normalizeRepoPath, PLAIN_ENGLISH_FIELDS, type RepoInventory } from './blueprint';
import type { ArchitectureCandidate } from './candidates';
import {
  extractJsonObject, normalizePatternStatus, sanitizePlainEnglish,
  type ArchitectureEvidenceSite, type ArchitecturePattern, type ArchitectureReviewData, type ArchitectureSemanticFinding,
} from './review';
import type { SuppressionEntry } from './store';
import {
  MAX_QUOTE_CHARS, MIN_QUOTE_CHARS, occurrencesOf, readQuotableLines, structureKey, trimmedLines, verifyStructureEvidence,
} from './structure-evidence';

export type Suppressions = ReadonlyMap<string, SuppressionEntry>;

/** Parts findings the owner marked "Keep as-is" from those still open to judgement. */
export function splitAccepted<F extends { readonly key: string }>(
  findings: readonly F[], suppressions: Suppressions,
): { active: F[]; accepted: F[] } {
  const isAccepted = ({ key }: F): boolean => suppressions.get(key)?.keptAsIs === true;
  return { active: findings.filter((finding) => !isAccepted(finding)), accepted: findings.filter(isAccepted) };
}

type QualityKind = 'built_twice' | 'over_complicated' | 'poor_approach' | 'competing_approaches' | 'wrong_place' | 'fragile'
  | 'mixed_responsibilities' | 'boundary_leak';

/** What each kind means to the reviewer; the words the owner sees come from the contract. */
const CATEGORIES: Readonly<Record<QualityKind, string>> = {
  built_twice: 'one job or rule has two implementations',
  over_complicated: 'layers, options or state the job does not need',
  poor_approach: 'used consistently, but a bad fit',
  competing_approaches: 'two ways of doing one job',
  wrong_place: "a part does another part's job or bypasses it",
  fragile: 'hidden failures, or timing, state or clean-up that can go wrong',
  mixed_responsibilities: 'one file holds unrelated jobs that change for different reasons',
  boundary_leak: "a part's private detail is relied on from outside it",
};
/** Kinds that only mean something with every place shown, so the older single list cannot claim them. */
const PROOF_ONLY_KINDS: ReadonlySet<QualityKind> = new Set(['mixed_responsibilities', 'boundary_leak']);
/**
 * A pattern the code does not use is never a defect in itself. The word "pattern" is required because the names are also
 * everyday words here: "lacks a repository ownership check" is a real bug.
 */
const MISSING_PATTERN = /\b(?:missing|lacks?|lacking|without|no|needs?|(?:should|could) (?:use|be|have))\s+(?:(?:an?|the)\s+)?(?:\w+\s+)?(?:factory|strategy|builder|adapter|facade|observer|decorator|registry|repository|state machine|design)\s+pattern\b/i;
/** The same said by a capitalised name alone, where it ends the phrase. Too loose for a bug, so only structure is held to it. */
const MISSING_NAMED_PATTERN = /\b(?:[Mm]issing|[Ll]acks?|[Ll]acking|[Ww]ithout|[Nn]o)\s+(?:(?:an?|the)\s+)?(?:Factory|Strategy|Builder|Adapter|Facade|Observer|Decorator|Registry|Repository|State Machine)(?=[.,;:!?]|$|\s+(?:here|for|to|and|or|so|in)\b)/;

export const MAX_FINDINGS = 8;
export const MAX_APPROACHES = 10;
/** Ceilings across all the passes of a deep audit; each pass keeps the two above. */
export const MAX_DEEP_FINDINGS = 64;
export const MAX_DEEP_APPROACHES = 32;
/** A scoped refresh asks one prompt about more than a full pass reports, but not about everything an audit can hold. */
const MAX_SCOPED_FINDINGS = 24;
const MAX_SCOPED_APPROACHES = 16;
/** What one pass may be asked about and report. A scoped refresh covers everything a cleanup touched, so none is dropped. */
export const qualityLimits = (scoped = false): { readonly findings: number; readonly approaches: number } => (scoped
  ? { findings: MAX_SCOPED_FINDINGS, approaches: MAX_SCOPED_APPROACHES } : { findings: MAX_FINDINGS, approaches: MAX_APPROACHES });
/** How one pass's finding slots are shared. Either side may use what the other leaves. */
export interface QualityBudget { readonly bug: number; readonly structure: number }
export const QUALITY_BUDGETS = {
  part: { bug: 5, structure: 3 },
  seams: { bug: 2, structure: 6 },
  structure: { bug: 0, structure: 6 },
  scoped: { bug: 15, structure: 9 },
  deep: { bug: 48, structure: 16 },
} as const satisfies Readonly<Record<string, QualityBudget>>;
/** The share of a pass that is not the Deep aggregate. */
export function passBudget(scoped: boolean, seams: boolean, mode: ReviewMode = 'default'): QualityBudget {
  if (scoped) return QUALITY_BUDGETS.scoped;
  return QUALITY_BUDGETS[mode === 'structure_only' ? 'structure' : seams ? 'seams' : 'part'];
}
const MAX_SITE_FILES = 2;
const MAX_REFACTOR_CHARS = 160;
const MAX_FOCUS_FILES = 40;
const MAX_CHANGED_PATHS = { full: 16, scoped: 60 } as const;
const MAX_APPROACH_FILES = 8;
const MAX_USED_BY = 8;
const MAX_TEXT_CHARS = 220;
/** Accepted items are only named so they are not reported again, so they sit outside a pass's finding slots. */
const MAX_ACCEPTED = 40;
const MAX_NOTE_CHARS = 300;

interface Evidence { readonly quote: string; readonly quoteLine: number }

/** A finding as the model claimed it: fields are bounded, but the quote is not yet checked against the file. */
interface ClaimedFinding extends Evidence {
  readonly kind: QualityKind;
  readonly severity: 'trouble' | 'watch';
  readonly path: string;
  readonly symbol: string;
  readonly why: string;
  readonly costToOwner: string;
  readonly simplerAlternative: string;
  readonly linkedFiles: readonly string[];
  /** Absent on a claim from the older single list. */
  readonly area?: ArchitectureFindingArea;
  /** Further places a Structure claim rests on; set together with `refactor`. */
  readonly support?: readonly ArchitectureEvidenceSite[];
  readonly refactor?: ArchitectureSemanticFinding['refactor'];
}

export interface QualityReviewReply {
  readonly findings: readonly ClaimedFinding[];
  readonly approaches: readonly ArchitecturePattern[];
  /** The dedicated Structure pass's answer, whose findings take the Deep merge's structure slots first. */
  readonly structureOnly?: boolean;
}

function changedPathsLine(paths: readonly string[], limit: number): string {
  const omitted = paths.length - limit;
  return `Changed since the last review: ${paths.slice(0, limit).join(', ')}${omitted > 0 ? ` (and ${omitted} more changed files not listed here)` : ''}`;
}

/** A scoped refresh judges only what changed, so it gets no extra reading list. */
const patternReadingLines = ({ patternFiles }: RepoInventory, scoped = false): string[] => (
  scoped || patternFiles.length === 0
    ? [] : ['', `Likely abstraction layers, listed to help you find design patterns (read the promising ones): ${patternFiles.join(', ')}`]
);

/** `structure_only` asks for design problems alone, so bugs can never take their place. */
export type ReviewMode = 'default' | 'structure_only';

/** One pass of a deep audit. */
export interface ReviewFocus {
  readonly mode?: ReviewMode;
  readonly label: string;
  /** In the order they should be read. */
  readonly files: readonly string[];
  /** Replaces the one-part reading instructions, for a pass that is not about one part. */
  readonly brief?: readonly string[];
}

function focusLines(focus: ReviewFocus | undefined): string[] {
  if (!focus) return ['Your time is limited. Read files in parallel batches, not one at a time. Focus on the 15–20 highest-signal files rather than opening every candidate. Return the JSON as soon as your findings are verified against the code.'];
  const omitted = focus.files.length - MAX_FOCUS_FILES;
  const listed = `${focus.files.slice(0, MAX_FOCUS_FILES).join(', ')}${omitted > 0 ? ` (and ${omitted} more)` : ''}`;
  if (focus.brief) {
    const lead = focus.mode === 'structure_only' ? 'Files to read first, in this order' : 'Files that touch more than one part';
    return [...focus.brief, ...(listed ? [`${lead}: ${listed}`] : [])];
  }
  return [
    `This is one pass of a deep audit, covering only this part: ${focus.label}. Judge its code; open files outside it only to confirm a problem that crosses parts.`,
    `Read files in parallel batches, not one at a time, and open 20–30 of this part's files, starting from the top of this list: ${listed}`,
  ];
}

/** Failures typical of AI-written code; each maps onto one of the categories above. */
const SYSTEMIC_CHECKLIST: readonly string[] = [
  'Much of this code may be AI-written, so also check for these silent failures. Quote the offending lines exactly, as for any finding:',
  '- fragile: errors swallowed by an empty or log-only catch, so a failure looks like success',
  '- fragile: an auth or permission check that sibling routes or handlers apply but one of them lacks',
  '- poor_approach: a database, network or file call inside a loop (N+1)',
  '- fragile: timers, listeners or child processes never cleared, and in-memory caches or queues with no bound',
  '- over_complicated: unused code, or a wrapper or abstraction layer that only passes calls through (check for dynamic loading before calling a file unused)',
];

export const STRUCTURAL_CANDIDATES: ReadonlySet<ArchitectureCandidate['kind']> = new Set(['large_mixed_file', 'repeated_decision', 'boundary_reach']);

const candidateLine = (c: ArchitectureCandidate): string =>
  `- ${c.kind} ${c.path}: ${c.detail}${c.linkedFiles.length > 0 ? ` (see also ${c.linkedFiles.join(', ')})` : ''}`;

/** Structural nominations are listed apart, so they are read with the question they raise. */
export function candidateLines(candidates: readonly ArchitectureCandidate[]): string[] {
  const structural = candidates.filter((c) => STRUCTURAL_CANDIDATES.has(c.kind));
  return [
    'Candidates below were picked by simple counting. None is a problem until you have read the code: confirm it, reject it, or replace it with something worse you found while reading.',
    ...candidates.filter((c) => !STRUCTURAL_CANDIDATES.has(c.kind)).map(candidateLine),
    ...(structural.length > 0 ? ['Possible design problems (often intentional, so check why before reporting):', ...structural.map(candidateLine)] : []),
  ];
}

/** What a structure finding has to show, in any pass. */
const STRUCTURE_RULES: readonly string[] = [
  'structure: a concrete, costly change this code forces, for example one rule that must be edited in several places, or one file doing unrelated jobs.',
  "- Show at least 2 places: the finding's own quote plus 1-2 entries in support. They must be in different files, except mixed_responsibilities, which may show two separate regions of one file.",
  '- refactor is required: preserve (what must keep working), firstStep (the smallest first move) and check (one test or behaviour that proves it).',
  '- Prefer deleting, reusing, a function or a typed table. Reject a declarative lookup table, a switch over two cases, an interface with one implementation, and any split that is intentional.',
  '- Never report a "missing Factory", "missing Strategy" or any other missing design pattern as a problem. A pattern may be named only inside simplerAlternative, when the code clearly calls for it.',
];

const STRUCTURE_EXAMPLE = '{"kind":"built_twice","path":"path","symbol":"name","quote":"exact code","quoteLine":1,"support":[{"path":"path","symbol":"name","quote":"exact code","quoteLine":1}],"refactor":{"preserve":"1 sentence","firstStep":"1 sentence","check":"1 sentence"},"why":"what changes together, 1 sentence","costToOwner":"1 sentence","simplerAlternative":"1 sentence","linkedFiles":["path"]}';

export const QUOTE_RULES: readonly string[] = [
  `quote: 1-8 whole lines, at most ${MAX_QUOTE_CHARS} characters, copied character for character from the file at "path". quoteLine: the line number where the quote starts. A finding whose quote is longer, or not in that file, is thrown away.`,
  'Each support quote follows the same rules as quote. costToOwner: what it costs the owner. simplerAlternative: a simpler way that fits this codebase. Both are required. symbol: the function or type concerned, if any.',
];

export const categoryLines = (): string[] => [
  'Look explicitly for these, and use no other kind:',
  ...Object.entries(CATEGORIES).map(([kind, meaning]) => `- ${kind}: ${meaning}`),
];

export const BUG_RULES: readonly string[] = [
  'bugs: a specific trigger, what then fails, and what the owner sees. Read the guard or caller that might disprove it.',
  ...SYSTEMIC_CHECKLIST,
];

export const SEVERITY_RULES: readonly string[] = [
  'severity: reserve "trouble" for high-impact defects: security or auth bypasses, data loss or corruption, backups or rollbacks that fail silently, broken core workflows, and severe leaks or deadlocks.',
  'Everything else is "watch", including lower-impact edge cases, problems in dev or fixture scripts, repeated work, and minor UX or heuristic drift. When unsure, use "watch".',
  'Zero "trouble" findings is a valid and ideal result on a healthy codebase.',
  'Theoretical millisecond timing races, speculative multi-tab collisions and unlikely edge cases without realistic production impact are "watch", not "trouble".',
];

export const APPROACH_RULES: readonly string[] = [
  'patternKind: the exact engineering name of the pattern; use it for category too, and never reword it into everyday language. Leave patternKind out for an approach that is not a named pattern.',
  '- good: a sound idea, used consistently',
  '- rethink: a simpler or safer approach fits better, even if it is used everywhere',
  '- mixed: a sound idea that some places do differently (list them in driftingFiles)',
  'interfaceFiles: the files that define the contract or entry point. implementations: the files that implement or plug into that contract. usedBy: up to 8 short names of the modules that rely on it. driftNote: 1 sentence on what the drifting places do instead (leave empty when good).',
];

export const BUG_EXAMPLE = '{"kind":"fragile","severity":"trouble|watch","path":"path","symbol":"name","quote":"exact code","quoteLine":1,"why":"what is wrong, 1 sentence","costToOwner":"1 sentence","simplerAlternative":"1 sentence","linkedFiles":["path"]}';
export const APPROACH_EXAMPLE = '{"id":"short-id","category":"Repository","patternKind":"Repository","title":"Short title","rule":"1 plain sentence","files":["path"],"status":"good|rethink|mixed","driftingFiles":["path"],"interfaceFiles":["path"],"implementations":["path"],"usedBy":["name"],"driftNote":"1 sentence"}';

/** What each of the two issue lists asks for. */
const bugAndStructureLines = (): string[] => [
  'Report problems in two separate lists. Either or both may be empty.',
  '',
  ...BUG_RULES,
  '',
  ...STRUCTURE_RULES,
];

/** The opening every pass shares: its role and the context it may read. */
const openingLines = ({ docs }: RepoInventory): string[] => [
  'You are reviewing the quality of this codebase for its owner. Work in strict read-only mode: NEVER edit, create, or delete files.',
  ...(docs.length > 0 ? [`Living Docs (context only, never cite them): ${docs.join(', ')}`] : []),
];

const earlierLines = (priorFindings: readonly string[], acceptedFindings: readonly string[]): string[] => [
  ...(priorFindings.length > 0 ? ['', 'Earlier findings. Check each against the current code; report it again in its list, with the same kind, path and quote (and support), only if it still holds:', ...priorFindings] : []),
  ...(acceptedFindings.length > 0 ? ['', 'Accepted by the owner (Keep as-is — do not re-report):', ...acceptedFindings] : []),
];

/** Earlier findings to judge again, and apart from them the accepted ones with the owner's notes. */
export function findingLists(
  review: ArchitectureReviewData | null | undefined, suppressions: Suppressions = new Map(), limit: number,
): { priorFindings: string[]; acceptedFindings: string[]; asked: ArchitectureSemanticFinding[] } {
  const { active, accepted } = splitAccepted(review?.semanticFindings ?? [], suppressions);
  const alsoAt = ({ support }: ArchitectureSemanticFinding): string =>
    (support ? ` also="${support.map((site) => `${site.path}:${site.quoteLine}`).join(', ')}"` : '');
  const listing = (f: ArchitectureSemanticFinding): string =>
    `- id="${f.key}" kind="${f.kind}" path="${f.path}"${f.quoteLine ? ` line=${f.quoteLine}` : ''}${alsoAt(f)}: ${f.why}`;
  const noted = (f: ArchitectureSemanticFinding): string => {
    const note = suppressions.get(f.key)?.note?.replace(/\s+/g, ' ').trim().slice(0, MAX_NOTE_CHARS);
    return `${listing(f)}${note ? ` (owner note: ${note})` : ''}`;
  };
  const asked = active.slice(0, limit);
  return { asked, priorFindings: asked.map(listing), acceptedFindings: accepted.slice(0, MAX_ACCEPTED).map(noted) };
}

interface PromptInput {
  readonly inventory: RepoInventory; readonly candidates: readonly ArchitectureCandidate[];
  /** Scanned source files only, so docs and lockfiles never crowd code out of the list. */
  readonly changedPaths: readonly string[]; readonly priorReview?: ArchitectureReviewData | null;
  /** A Fast update after an audit: only the changed code is judged, and everything else already stored is kept. */
  readonly scoped?: boolean;
  readonly focus?: ReviewFocus;
  readonly suppressions?: Suppressions;
}

/** The dedicated Structure pass: one list, no bugs and no approach catalog. */
function buildStructurePrompt(input: PromptInput): string {
  const slots = QUALITY_BUDGETS.structure.structure;
  const { priorFindings, acceptedFindings } = findingLists(input.priorReview, input.suppressions, slots);
  return [
    ...openingLines(input.inventory),
    '',
    ...candidateLines(input.candidates),
    ...patternReadingLines(input.inventory),
    '',
    ...focusLines(input.focus),
    ...(input.changedPaths.length > 0 ? ['', changedPathsLine(input.changedPaths, MAX_CHANGED_PATHS.full)] : []),
    ...earlierLines(priorFindings, acceptedFindings),
    '',
    'Look explicitly for these, and use no other kind:',
    ...Object.entries(CATEGORIES).filter(([kind]) => kind !== 'fragile').map(([kind, meaning]) => `- ${kind}: ${meaning}`),
    '',
    'Report design problems only, in one list. Do not report bugs.',
    ...STRUCTURE_RULES,
    '',
    `Report 0-${slots} findings, with no minimum: an empty list is a good answer when nothing qualifies.`,
    ...QUOTE_RULES,
    '',
    OWNER_VOICE_RULE,
    PLAIN_ENGLISH_FIELDS,
    'Return ONLY one JSON object (no prose, no Markdown):',
    `{"structure":[${STRUCTURE_EXAMPLE}]}`,
  ].join('\n');
}

export function buildQualityReviewPrompt(input: PromptInput): string {
  if (input.focus?.mode === 'structure_only') return buildStructurePrompt(input);
  const limits = qualityLimits(input.scoped);
  const { priorFindings, acceptedFindings } = findingLists(input.priorReview, input.suppressions, limits.findings);
  const budget = passBudget(input.scoped === true, input.focus?.brief !== undefined);
  const priorApproaches = (input.priorReview?.patterns ?? []).slice(0, limits.approaches)
    .map((p) => `- id="${p.id}" title="${p.title}" status="${p.status}"`);
  return [
    ...openingLines(input.inventory),
    ...(input.scoped ? ['This is an incremental review: report only problems in the changed files listed below or in the items listed here.'] : []),
    '',
    ...candidateLines(input.candidates),
    ...patternReadingLines(input.inventory, input.scoped),
    '',
    ...focusLines(input.focus),
    ...(input.changedPaths.length > 0 ? ['', changedPathsLine(input.changedPaths, MAX_CHANGED_PATHS[input.scoped ? 'scoped' : 'full'])] : []),
    ...earlierLines(priorFindings, acceptedFindings),
    ...(priorApproaches.length > 0 ? ['', 'Earlier approaches (reuse an id where the approach is unchanged):', ...priorApproaches] : []),
    '',
    ...categoryLines(),
    '',
    ...bugAndStructureLines(),
    '',
    `Report 0-${limits.findings} findings. That total covers bugs and structure together, with no minimum: an empty list is a good answer when nothing qualifies.`,
    `Aim for up to ${budget.bug} bugs and ${budget.structure} structure; either may use room the other leaves. List credible "trouble" bugs first.`,
    'A finding must name a specific bug, repeated work or blocked change, in code the owner maintains (not vendored, generated or test code).',
    ...SEVERITY_RULES,
    '"trouble" is rare: expect 0-3 in this reply. Structural and duplication problems (built_twice, over_complicated, poor_approach, competing_approaches, wrong_place, mixed_responsibilities, boundary_leak) are "watch" unless they already cause one of those high-impact defects, and then they belong in bugs.',
    ...QUOTE_RULES,
    '',
    `Also catalog 0-${limits.approaches} software design patterns the code really implements (again, no minimum), then judge whether each idea is sound before whether it is followed.`,
    'Look for concrete patterns, for example:',
    '- Creational: Factory, Builder',
    '- Structural: Adapter, Facade, Proxy, Bridge, Decorator, Composite',
    '- Behavioral: Strategy, Observer, Pub/Sub, State Machine, Command, Mediator, Multiplexer, Chain of Responsibility, Pipeline',
    '- Architectural and frontend: Repository, Supervisor, Actor, Composable, Hooks, Reactive Store, Registry, Schema-Driven Router',
    ...APPROACH_RULES,
    '',
    OWNER_VOICE_RULE,
    PLAIN_ENGLISH_FIELDS,
    'Return ONLY one JSON object (no prose, no Markdown):',
    `{"bugs":[${BUG_EXAMPLE}],"structure":[${STRUCTURE_EXAMPLE}],"approaches":[${APPROACH_EXAMPLE}]}`,
  ].join('\n');
}

const filePath = (raw: unknown, inventory: RepoInventory): string | null => {
  const path = normalizeRepoPath(raw, inventory);
  return path && inventory.files.has(path) ? path : null;
};

function filePaths(raw: unknown, inventory: RepoInventory): string[] {
  if (!Array.isArray(raw)) return [];
  const paths = raw.map((item) => filePath(item, inventory)).filter((path): path is string => path !== null);
  return [...new Set(paths)].slice(0, MAX_APPROACH_FILES);
}

const text = (raw: unknown): string => sanitizePlainEnglish(raw, MAX_TEXT_CHARS, 2);
const isKind = (raw: unknown): raw is QualityKind => typeof raw === 'string' && Object.hasOwn(CATEGORIES, raw);

const entryOf = (item: unknown): Record<string, unknown> => (item && typeof item === 'object' ? (item as Record<string, unknown>) : {});

function evidenceOf({ quote, quoteLine }: Record<string, unknown>): Evidence | null {
  if (typeof quote !== 'string' || quote.length > MAX_QUOTE_CHARS) return null;
  return typeof quoteLine === 'number' && Number.isInteger(quoteLine) && quoteLine > 0 ? { quote, quoteLine } : null;
}

/** All three sentences a finding owes the owner, or null. */
function accountOf(entry: Record<string, unknown>): Pick<ClaimedFinding, 'why' | 'costToOwner' | 'simplerAlternative'> | null {
  const account = { why: text(entry.why), costToOwner: text(entry.costToOwner), simplerAlternative: text(entry.simplerAlternative) };
  return Object.values(account).every(Boolean) ? account : null;
}

const symbolOf = (raw: unknown): string => (typeof raw === 'string' && /^[\w$.#]{1,80}$/.test(raw) ? raw : '');

function parseClaim(item: unknown, inventory: RepoInventory): ClaimedFinding | null {
  const entry = entryOf(item);
  const { kind } = entry;
  const path = filePath(entry.path, inventory);
  const evidence = evidenceOf(entry);
  const account = accountOf(entry);
  if (!isKind(kind) || !path || !evidence || !account || MISSING_PATTERN.test(account.why)) return null;
  return {
    kind, path, ...evidence, ...account,
    severity: entry.severity === 'trouble' ? 'trouble' : 'watch',
    symbol: symbolOf(entry.symbol),
    linkedFiles: filePaths(entry.linkedFiles, inventory),
  };
}

function parseSite(item: unknown, inventory: RepoInventory): ArchitectureEvidenceSite | null {
  const entry = entryOf(item);
  const path = filePath(entry.path, inventory);
  const evidence = evidenceOf(entry);
  const symbol = symbolOf(entry.symbol);
  return path && evidence ? { path, ...evidence, ...(symbol ? { symbol } : {}) } : null;
}

function refactorOf(raw: unknown): ClaimedFinding['refactor'] | null {
  const entry = entryOf(raw);
  const step = (value: unknown): string => sanitizePlainEnglish(value, MAX_REFACTOR_CHARS, 2);
  const plan = { preserve: step(entry.preserve), firstStep: step(entry.firstStep), check: step(entry.check) };
  return Object.values(plan).every(Boolean) ? plan : null;
}

/** A design issue is never "trouble": one that already causes a high-impact failure is a bug. */
function parseStructureClaim(item: unknown, inventory: RepoInventory): ClaimedFinding | null {
  const claim = parseClaim(item, inventory);
  const { support, refactor } = entryOf(item);
  if (!claim || claim.kind === 'fragile' || MISSING_NAMED_PATTERN.test(claim.why)) return null;
  if (!Array.isArray(support) || support.length < 1 || support.length > MAX_SITE_FILES) return null;
  const sites = support.map((site) => parseSite(site, inventory));
  const plan = refactorOf(refactor);
  if (!plan || !sites.every((site): site is ArchitectureEvidenceSite => site !== null)) return null;
  return { ...claim, severity: 'watch', area: 'structure', support: sites, refactor: plan };
}

/** A proof-only kind is a bug only when it already causes a high-impact failure; otherwise it must prove itself as structure. */
function parseBug(item: unknown, inventory: RepoInventory): ClaimedFinding | null {
  const claim = parseClaim(item, inventory);
  if (!claim || (PROOF_ONLY_KINDS.has(claim.kind) && claim.severity !== 'trouble')) return null;
  return { ...claim, area: 'bug' };
}

function parseListedFinding(item: unknown, inventory: RepoInventory): ClaimedFinding | null {
  const claim = parseClaim(item, inventory);
  return claim && !PROOF_ONLY_KINDS.has(claim.kind) ? claim : null;
}

type ReplyJson = Record<string, unknown>;
const hasBothLists = ({ bugs, structure }: ReplyJson): boolean => Array.isArray(bugs) && Array.isArray(structure);
const isQualityReply = (json: ReplyJson): boolean => Array.isArray(json.approaches) && (hasBothLists(json) || Array.isArray(json.findings));

/** `bugs` and `structure`, or the single `findings` list of an older reply. */
function claimsOf(json: ReplyJson, inventory: RepoInventory): ClaimedFinding[] {
  const parsed = (list: unknown, parse: typeof parseClaim): (ClaimedFinding | null)[] => (list as unknown[]).map((item) => parse(item, inventory));
  const claims = hasBothLists(json)
    ? [...parsed(json.bugs, parseBug), ...parsed(json.structure, parseStructureClaim)]
    : parsed(json.findings, parseListedFinding);
  return claims.filter((claim): claim is ClaimedFinding => claim !== null);
}

const slug = (raw: unknown): string =>
  typeof raw === 'string' ? raw.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 48) : '';

/** A code or pattern name kept exactly as written, such as `relay_engine` or C#: only Markdown around it is removed. */
const nameOf = (raw: unknown, maxChars: number): string =>
  (typeof raw === 'string' ? cleanPlainText(raw).slice(0, maxChars).trim() : '');

/** Short module names shown as chips. */
function namesOf(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const names = raw.map((item) => nameOf(item, 48));
  return [...new Set(names.filter(Boolean))].slice(0, MAX_USED_BY);
}

/** The optional developer detail of an approach; a good one has no drift to explain. */
function proofOf(entry: Record<string, unknown>, status: ArchitecturePattern['status'], inventory: RepoInventory) {
  const interfaceFiles = filePaths(entry.interfaceFiles, inventory);
  const implementations = filePaths(entry.implementations, inventory);
  const patternKind = nameOf(entry.patternKind, 32);
  const usedBy = namesOf(entry.usedBy);
  const driftNote = status === 'good' ? '' : text(entry.driftNote);
  return {
    ...(patternKind ? { patternKind } : {}), ...(interfaceFiles.length > 0 ? { interfaceFiles } : {}),
    ...(implementations.length > 0 ? { implementations } : {}), ...(usedBy.length > 0 ? { usedBy } : {}), ...(driftNote ? { driftNote } : {}),
  };
}

function parseApproach(item: unknown, inventory: RepoInventory): ArchitecturePattern | null {
  const entry = entryOf(item);
  const title = sanitizePlainEnglish(entry.title, 72, 1);
  const id = slug(entry.id) || slug(title);
  const verdict = normalizePatternStatus(entry.status);
  const files = filePaths(entry.files, inventory);
  const driftingFiles = filePaths(entry.driftingFiles, inventory);
  if (!id || !title || !verdict || (files.length === 0 && driftingFiles.length === 0)) return null;
  // Only a file that exists can show an approach is mixed: "good" is then corrected, and "mixed" without one is unproven
  // and dropped. A bad approach stays bad however widely it is followed.
  if (verdict === 'mixed' && driftingFiles.length === 0) return null;
  const status = verdict === 'good' && driftingFiles.length > 0 ? 'mixed' : verdict;
  return {
    id, title, category: nameOf(entry.category, 32) || 'Approach', rule: sanitizePlainEnglish(entry.rule, 180, 1),
    files, status, driftCount: driftingFiles.length, driftingFiles, ...proofOf(entry, status, inventory),
  };
}

const isStructureReply = (json: ReplyJson): boolean => Array.isArray(json.structure);

function parseStructureReply(raw: string, inventory: RepoInventory): QualityReviewReply | null {
  const json = extractJsonObject(raw, isStructureReply);
  if (!json || !Array.isArray(json.structure)) return null;
  const claims = json.structure.map((item) => parseStructureClaim(item, inventory));
  return { findings: claims.filter((claim): claim is ClaimedFinding => claim !== null), approaches: [], structureOnly: true };
}

/** Null unless the reply is a JSON object carrying its lists; bad entries inside them are dropped one by one. */
export function parseQualityReviewResponse(
  raw: string, inventory: RepoInventory, maxApproaches = MAX_APPROACHES, mode: ReviewMode = 'default',
): QualityReviewReply | null {
  if (mode === 'structure_only') return parseStructureReply(raw, inventory);
  const json = extractJsonObject(raw, isQualityReply);
  if (!json || !Array.isArray(json.approaches)) return null;
  const approaches = new Map<string, ArchitecturePattern>();
  for (const item of json.approaches) {
    const approach = parseApproach(item, inventory);
    if (approach && !approaches.has(approach.id)) approaches.set(approach.id, approach);
  }
  return { findings: claimsOf(json, inventory), approaches: [...approaches.values()].slice(0, maxApproaches) };
}

interface VerifiedClaim extends ClaimedFinding {
  readonly endLine: number;
  /** Which of the quote's occurrences in the file this is, from 1. */
  readonly occurrence: number;
  readonly content: readonly string[];
  /** The ID of a claim verified in every place it rests on. */
  readonly structureKey?: string;
}

type Contents = Map<string, string[] | null>;

/** Null unless every quote a claim rests on is in its file; `quoteLine` is corrected to where the quote really starts. */
async function verifyClaim(repoDir: string, claim: ClaimedFinding, contents: Contents): Promise<VerifiedClaim | null> {
  let found = claim;
  let provenKey: string | undefined;
  if (claim.support) {
    const files = new Set([claim.path, ...claim.support.map((site) => site.path)]);
    const proof = await verifyStructureEvidence(repoDir, { ...claim, support: claim.support }, { files });
    if (!proof) return null;
    provenKey = proof.key;
    found = { ...claim, quote: proof.quote, quoteLine: proof.quoteLine, support: proof.support };
  }
  const quote = trimmedLines(found.quote.trim());
  if (quote.join('').length < MIN_QUOTE_CHARS) return null;
  if (!contents.has(found.path)) contents.set(found.path, await readQuotableLines(join(repoDir, found.path)));
  const content = contents.get(found.path);
  const starts = content ? occurrencesOf(content, quote) : [];
  if (!content || starts.length === 0) return null;
  const start = starts.reduce((best, at) => (Math.abs(at - found.quoteLine) < Math.abs(best - found.quoteLine) ? at : best));
  return {
    ...found, content, quote: found.quote.replace(/^\s*\n|\s+$/g, ''), ...(provenKey ? { structureKey: provenKey } : {}),
    quoteLine: start, endLine: start + quote.length - 1, occurrence: starts.indexOf(start) + 1,
  };
}

type ClaimPlace = Pick<VerifiedClaim, 'kind' | 'path' | 'quoteLine' | 'endLine' | 'structureKey'>;

/** One problem claimed twice: resting on the same places, or one kind about overlapping lines of a file. */
export const sameProblem = (a: ClaimPlace, b: ClaimPlace): boolean => (b.structureKey !== undefined && a.structureKey === b.structureKey)
  || (a.kind === b.kind && a.path === b.path && a.quoteLine <= b.endLine && b.quoteLine <= a.endLine);

/** Keeps the most severe of any claims of one problem. */
function mergeOverlaps(claims: readonly VerifiedClaim[]): VerifiedClaim[] {
  const kept: VerifiedClaim[] = [];
  for (const claim of [...claims].sort((a, b) => Number(b.severity === 'trouble') - Number(a.severity === 'trouble'))) {
    if (!kept.some((k) => sameProblem(k, claim))) kept.push(claim);
  }
  return kept;
}

export const areaOf = (claim: QualityReviewReply['findings'][number]): ArchitectureFindingArea => claim.area ?? findingAreaOf(claim) ?? 'bug';

/** Fills the slots: every "trouble" bug, other "trouble", then each area's share, then whatever is left. */
function selectWithin<C extends ClaimedFinding>(claims: readonly C[], budget: QualityBudget): C[] {
  const slots = budget.bug + budget.structure;
  const picked = new Set<C>();
  const take = (from: readonly C[], limit = slots): void => {
    let used = from.filter((claim) => picked.has(claim)).length;
    for (const claim of from) {
      if (used >= limit || picked.size >= slots) return;
      if (!picked.has(claim)) { picked.add(claim); used += 1; }
    }
  };
  const trouble = claims.filter((claim) => claim.severity === 'trouble');
  take(trouble.filter((claim) => areaOf(claim) === 'bug'));
  take(trouble);
  for (const area of ['bug', 'structure'] as const) take(claims.filter((claim) => areaOf(claim) === area), budget[area]);
  take(claims);
  return claims.filter((claim) => picked.has(claim));
}

/** Verifies first and shares out the slots second, so a claim that fails its check never takes one. */
async function verifiedWithin(repoDir: string, claims: readonly ClaimedFinding[], budget: QualityBudget): Promise<VerifiedClaim[]> {
  const contents: Contents = new Map();
  const verified: VerifiedClaim[] = [];
  for (const claim of claims) {
    const checked = await verifyClaim(repoDir, claim, contents);
    if (checked) verified.push(checked);
  }
  return selectWithin(mergeOverlaps(verified), budget);
}

/** One pass's reply cut to its own share, ahead of being summarised or merged with other passes. */
export async function trimToVerified(repoDir: string, reply: QualityReviewReply, budget: QualityBudget): Promise<QualityReviewReply> {
  return { ...reply, findings: await verifiedWithin(repoDir, reply.findings, budget) };
}

const flatten = (code: string): string => trimmedLines(code).join('\n').trim();

/** The quote hash keeps a later, different problem in the same function from inheriting "Keep as-is"; the occurrence
 *  tells apart two problems quoting identical lines. */
function findingKey(claim: VerifiedClaim, taken: ReadonlySet<string>): string {
  const hash = createHash('sha256').update(flatten(claim.quote)).digest('hex').slice(0, 12);
  const base = ['quality', claim.kind, claim.path, ...(claim.symbol ? [claim.symbol] : []), hash].join(':');
  let occurrence = claim.occurrence;
  const key = (): string => (occurrence === 1 ? base : `${base}:${occurrence}`);
  while (taken.has(key())) occurrence += 1;
  return key();
}

/** Whether both quotes are the same code: one holds the other, and the shared text occurs only once in the file, so a
 *  common line elsewhere never matches. Without a symbol to confirm the place, the quotes must be identical. */
function quotesSameCode(claim: VerifiedClaim, earlierQuote: string): boolean {
  const quote = flatten(claim.quote);
  const earlier = flatten(earlierQuote);
  const [shorter, longer] = quote.length <= earlier.length ? [quote, earlier] : [earlier, quote];
  if (claim.symbol ? !longer.includes(shorter) : longer !== shorter) return false;
  return occurrencesOf(claim.content, shorter.split('\n')).length === 1;
}

/**
 * An earlier finding about the same code keeps its ID, even when this review quoted more or less of it. A claim proven
 * in every place has an ID of its own, so it takes an earlier one only where the owner's "Keep as-is" hangs on it. An
 * earlier finding stored with all its places is matched by those alone: sharing one place does not make two the same.
 */
function priorKey(
  claim: VerifiedClaim, prior: readonly ArchitectureSemanticFinding[], taken: ReadonlySet<string>, suppressions: Suppressions,
): string | null {
  const eligible = claim.structureKey === undefined ? prior : splitAccepted(prior, suppressions).accepted;
  const isSame = (p: ArchitectureSemanticFinding): boolean => (p.support
    ? structureKey(p.kind, [p, ...p.support]) === claim.structureKey
    : p.kind === claim.kind && p.path === claim.path && (p.symbol ?? '') === claim.symbol && p.quote !== undefined && quotesSameCode(claim, p.quote));
  const match = eligible.find((p) => !taken.has(p.key) && isSame(p));
  return match?.key ?? null;
}

/** Verifies, merges and identifies the claimed findings, most severe first. */
export async function finishQualityReview(
  repoDir: string, reply: QualityReviewReply, priorFindings: readonly ArchitectureSemanticFinding[] = [],
  budget: QualityBudget = QUALITY_BUDGETS.part, suppressions: Suppressions = new Map(),
): Promise<{ semanticFindings: ArchitectureSemanticFinding[]; patterns: readonly ArchitecturePattern[] }> {
  const taken = new Set<string>();
  const semanticFindings = (await verifiedWithin(repoDir, reply.findings, budget)).map((claim) => {
    const key = priorKey(claim, priorFindings, taken, suppressions) ?? claim.structureKey ?? findingKey(claim, taken);
    taken.add(key);
    const { kind, severity, path, symbol, quote, quoteLine, why, costToOwner, simplerAlternative, linkedFiles, area, support, refactor } = claim;
    return {
      key, kind, severity, path, symbol, quote, quoteLine, why, costToOwner, simplerAlternative, linkedFiles,
      ...(area ? { area } : {}), ...(support ? { support } : {}), ...(refactor ? { refactor } : {}),
      label: architectureKindLabel(kind), subject: symbol || basename(path), status: 'open' as const,
    };
  });
  return { semanticFindings, patterns: reply.approaches };
}
