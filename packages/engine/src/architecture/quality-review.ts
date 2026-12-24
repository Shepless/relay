// The AI Quality Review: judges code and approaches, separately from the map pass. Nothing the model claims about a
// file is stored unless its quote is found in that file, and finding IDs are computed here, not taken from the reply.
import { createHash } from 'node:crypto';
import { readFile, stat } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { normalizeRepoPath, type RepoInventory } from './blueprint';
import type { ArchitectureCandidate } from './candidates';
import {
  extractJsonObject, normalizePatternStatus, sanitizePlainEnglish,
  type ArchitecturePattern, type ArchitectureReviewData, type ArchitectureSemanticFinding,
} from './review';
import type { SuppressionEntry } from './store';

export type Suppressions = ReadonlyMap<string, SuppressionEntry>;

/** Parts findings the owner marked "Keep as-is" from those still open to judgement. */
export function splitAccepted<F extends { readonly key: string }>(
  findings: readonly F[], suppressions: Suppressions,
): { active: F[]; accepted: F[] } {
  const isAccepted = ({ key }: F): boolean => suppressions.get(key)?.keptAsIs === true;
  return { active: findings.filter((finding) => !isAccepted(finding)), accepted: findings.filter(isAccepted) };
}

type QualityKind = 'built_twice' | 'over_complicated' | 'poor_approach' | 'competing_approaches' | 'wrong_place' | 'fragile';

const CATEGORIES: Readonly<Record<QualityKind, { readonly label: string; readonly meaning: string }>> = {
  built_twice: { label: 'Built twice', meaning: 'one job or rule has two implementations' },
  over_complicated: { label: 'More complicated than needed', meaning: 'layers, options or state the job does not need' },
  poor_approach: { label: 'Poor approach', meaning: 'used consistently, but a bad fit' },
  competing_approaches: { label: 'Competing approaches', meaning: 'two ways of doing one job' },
  wrong_place: { label: 'In the wrong place', meaning: "a part does another part's job or bypasses it" },
  fragile: { label: 'Fragile', meaning: 'hidden failures, or timing, state or clean-up that can go wrong' },
};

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
const MAX_FOCUS_FILES = 40;
const MAX_CHANGED_PATHS = { full: 16, scoped: 60 } as const;
const MAX_APPROACH_FILES = 8;
const MAX_USED_BY = 8;
/** Shorter quotes (a brace, a lone keyword) appear everywhere and prove nothing. */
const MIN_QUOTE_CHARS = 12;
/** Room for the longest quote the prompt allows, at 150 characters a line. */
const MAX_QUOTE_CHARS = 1_200;
const MAX_FILE_BYTES = 512 * 1024;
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
}

export interface QualityReviewReply {
  readonly findings: readonly ClaimedFinding[];
  readonly approaches: readonly ArchitecturePattern[];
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

/** One part's own pass in a deep audit. */
export interface ReviewFocus {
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
  if (focus.brief) return [...focus.brief, ...(listed ? [`Files that touch more than one part: ${listed}`] : [])];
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

/** Earlier findings to judge again, and apart from them the accepted ones with the owner's notes. */
function findingLists(
  review: ArchitectureReviewData | null | undefined, suppressions: Suppressions = new Map(), limit: number,
): { priorFindings: string[]; acceptedFindings: string[] } {
  const { active, accepted } = splitAccepted(review?.semanticFindings ?? [], suppressions);
  const listing = (f: ArchitectureSemanticFinding): string =>
    `- id="${f.key}" kind="${f.kind}" path="${f.path}"${f.quoteLine ? ` line=${f.quoteLine}` : ''}: ${f.why}`;
  const noted = (f: ArchitectureSemanticFinding): string => {
    const note = suppressions.get(f.key)?.note?.replace(/\s+/g, ' ').trim().slice(0, MAX_NOTE_CHARS);
    return `${listing(f)}${note ? ` (owner note: ${note})` : ''}`;
  };
  return { priorFindings: active.slice(0, limit).map(listing), acceptedFindings: accepted.slice(0, MAX_ACCEPTED).map(noted) };
}

export function buildQualityReviewPrompt(input: {
  readonly inventory: RepoInventory; readonly candidates: readonly ArchitectureCandidate[];
  /** Scanned source files only, so docs and lockfiles never crowd code out of the list. */
  readonly changedPaths: readonly string[]; readonly priorReview?: ArchitectureReviewData | null;
  /** A Fast update after an audit: only the changed code is judged, and everything else already stored is kept. */
  readonly scoped?: boolean;
  readonly focus?: ReviewFocus;
  readonly suppressions?: Suppressions;
}): string {
  const limits = qualityLimits(input.scoped);
  const { priorFindings, acceptedFindings } = findingLists(input.priorReview, input.suppressions, limits.findings);
  const priorApproaches = (input.priorReview?.patterns ?? []).slice(0, limits.approaches)
    .map((p) => `- id="${p.id}" title="${p.title}" status="${p.status}"`);
  return [
    'You are reviewing the quality of this codebase for its owner. Work in strict read-only mode: NEVER edit, create, or delete files.',
    ...(input.inventory.docs.length > 0 ? [`Living Docs (context only, never cite them): ${input.inventory.docs.join(', ')}`] : []),
    ...(input.scoped ? ['This is an incremental review: report only problems in the changed files listed below or in the items listed here.'] : []),
    '',
    'Candidates below were picked by simple counting. None is a problem until you have read the code: confirm it, reject it, or replace it with something worse you found while reading.',
    ...input.candidates.map((c) => `- ${c.kind} ${c.path}: ${c.detail}${c.linkedFiles.length > 0 ? ` (see also ${c.linkedFiles.join(', ')})` : ''}`),
    ...patternReadingLines(input.inventory, input.scoped),
    '',
    ...focusLines(input.focus),
    ...(input.changedPaths.length > 0 ? ['', changedPathsLine(input.changedPaths, MAX_CHANGED_PATHS[input.scoped ? 'scoped' : 'full'])] : []),
    ...(priorFindings.length > 0 ? ['', 'Earlier findings. Check each against the current code; report it again with the same kind, path and quote only if it still holds:', ...priorFindings] : []),
    ...(acceptedFindings.length > 0 ? ['', 'Accepted by the owner (Keep as-is — do not re-report):', ...acceptedFindings] : []),
    ...(priorApproaches.length > 0 ? ['', 'Earlier approaches (reuse an id where the approach is unchanged):', ...priorApproaches] : []),
    '',
    'Look explicitly for these, and use no other kind:',
    ...Object.entries(CATEGORIES).map(([kind, c]) => `- ${kind}: ${c.meaning}`),
    '',
    ...SYSTEMIC_CHECKLIST,
    '',
    `Report 0-${limits.findings} findings. There is no minimum: an empty list is a good answer when nothing qualifies.`,
    'A finding must name a specific bug, repeated work or blocked change, in code the owner maintains (not vendored, generated or test code).',
    'severity: reserve "trouble" for high-impact defects: security or auth bypasses, data loss or corruption, backups or rollbacks that fail silently, broken core workflows, and severe leaks or deadlocks.',
    'Everything else is "watch", including lower-impact edge cases, problems in dev or fixture scripts, repeated work, and minor UX or heuristic drift. When unsure, use "watch".',
    '"trouble" is rare: expect 0-3 in this reply. Structural and duplication problems (built_twice, over_complicated, poor_approach, competing_approaches, wrong_place) are "watch" unless they already cause one of those high-impact defects.',
    `quote: 1-8 whole lines, at most ${MAX_QUOTE_CHARS} characters, copied character for character from the file at "path". quoteLine: the line number where the quote starts. A finding whose quote is longer, or not in that file, is thrown away.`,
    'costToOwner: what it costs the owner. simplerAlternative: a simpler way that fits this codebase. Both are required. symbol: the function or type concerned, if any.',
    '',
    `Also catalog 0-${limits.approaches} software design patterns the code really implements (again, no minimum), then judge whether each idea is sound before whether it is followed.`,
    'Look for concrete patterns, for example:',
    '- Creational: Factory, Builder',
    '- Structural: Adapter, Facade, Proxy, Bridge, Decorator, Composite',
    '- Behavioral: Strategy, Observer, Pub/Sub, State Machine, Command, Mediator, Multiplexer, Chain of Responsibility, Pipeline',
    '- Architectural and frontend: Repository, Supervisor, Actor, Composable, Hooks, Reactive Store, Registry, Schema-Driven Router',
    'patternKind: the exact engineering name of the pattern; use it for category too, and never reword it into everyday language. Leave patternKind out for an approach that is not a named pattern.',
    '- good: a sound idea, used consistently',
    '- rethink: a simpler or safer approach fits better, even if it is used everywhere',
    '- mixed: a sound idea that some places do differently (list them in driftingFiles)',
    'interfaceFiles: the files that define the contract or entry point. implementations: the files that implement or plug into that contract. usedBy: up to 8 short names of the modules that rely on it. driftNote: 1 sentence on what the drifting places do instead (leave empty when good).',
    '',
    'Write every sentence in plain English for a product owner; pattern names stay exact. Return ONLY one JSON object (no prose, no Markdown):',
    '{"findings":[{"kind":"built_twice","severity":"trouble|watch","path":"path","symbol":"name","quote":"exact code","quoteLine":1,"why":"what is wrong, 1 sentence","costToOwner":"1 sentence","simplerAlternative":"1 sentence","linkedFiles":["path"]}],"approaches":[{"id":"short-id","category":"Repository","patternKind":"Repository","title":"Short title","rule":"1 plain sentence","files":["path"],"status":"good|rethink|mixed","driftingFiles":["path"],"interfaceFiles":["path"],"implementations":["path"],"usedBy":["name"],"driftNote":"1 sentence"}]}',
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

function parseClaim(item: unknown, inventory: RepoInventory): ClaimedFinding | null {
  const entry = entryOf(item);
  const { kind } = entry;
  const path = filePath(entry.path, inventory);
  const evidence = evidenceOf(entry);
  const account = accountOf(entry);
  if (!isKind(kind) || !path || !evidence || !account) return null;
  return {
    kind, path, ...evidence, ...account,
    severity: entry.severity === 'trouble' ? 'trouble' : 'watch',
    symbol: typeof entry.symbol === 'string' && /^[\w$.#]{1,80}$/.test(entry.symbol) ? entry.symbol : '',
    linkedFiles: filePaths(entry.linkedFiles, inventory),
  };
}

const slug = (raw: unknown): string =>
  typeof raw === 'string' ? raw.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 48) : '';

/** A code or pattern name kept exactly as written: underscores are part of it, so only Markdown marks are removed. */
const nameOf = (raw: unknown, maxChars: number): string =>
  (typeof raw === 'string' ? raw.replace(/[`*#]+/g, '').replace(/\s+/g, ' ').trim().slice(0, maxChars).trim() : '');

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

/** Null unless the reply is a JSON object carrying both lists; bad entries inside them are dropped one by one. */
export function parseQualityReviewResponse(
  raw: string, inventory: RepoInventory, maxApproaches = MAX_APPROACHES,
): QualityReviewReply | null {
  const json = extractJsonObject(raw, ({ findings, approaches }) => Array.isArray(findings) && Array.isArray(approaches));
  if (!json || !Array.isArray(json.findings) || !Array.isArray(json.approaches)) return null;
  const approaches = new Map<string, ArchitecturePattern>();
  for (const item of json.approaches) {
    const approach = parseApproach(item, inventory);
    if (approach && !approaches.has(approach.id)) approaches.set(approach.id, approach);
  }
  return {
    findings: json.findings.map((item) => parseClaim(item, inventory)).filter((claim): claim is ClaimedFinding => claim !== null),
    approaches: [...approaches.values()].slice(0, maxApproaches),
  };
}

const trimmedLines = (code: string): string[] => code.split('\n').map((line) => line.trim());

/** The 1-based start line of every place the quote occurs, ignoring only indentation. */
function occurrencesOf(content: readonly string[], quote: readonly string[]): number[] {
  const last = quote.length - 1;
  const matchesAt = (start: number): boolean => quote.every((line, i) => {
    const actual = content[start + i] ?? '';
    if (last === 0) return actual.includes(line);
    if (i === 0) return actual.endsWith(line);
    return i === last ? actual.startsWith(line) : actual === line;
  });
  const starts: number[] = [];
  for (let start = 0; start + last < content.length; start += 1) if (matchesAt(start)) starts.push(start + 1);
  return starts;
}

/** A file's lines ready for quote matching; null when it is gone or too large to have been quoted. */
export async function readQuotableLines(path: string): Promise<string[] | null> {
  try {
    const info = await stat(path);
    return info.isFile() && info.size <= MAX_FILE_BYTES ? trimmedLines(await readFile(path, 'utf8')) : null;
  } catch (error) {
    const { code } = error as NodeJS.ErrnoException;
    if (code === 'ENOENT' || code === 'ENOTDIR') return null;
    throw error;
  }
}

interface VerifiedClaim extends ClaimedFinding {
  readonly endLine: number;
  /** Which of the quote's occurrences in the file this is, from 1. */
  readonly occurrence: number;
  readonly content: readonly string[];
}

/** Where the quote now starts, taking the occurrence nearest `near`; null when the code is no longer there. */
export function findQuoteLine(content: readonly string[], quote: string, near: number): number | null {
  const starts = occurrencesOf(content, trimmedLines(quote.trim()));
  return starts.length === 0 ? null : starts.reduce((best, at) => (Math.abs(at - near) < Math.abs(best - near) ? at : best));
}

/** Drops every claim whose quote is not in its file, and corrects `quoteLine` to where the quote really starts. */
async function verifyFindingQuotes(repoDir: string, claims: readonly ClaimedFinding[]): Promise<VerifiedClaim[]> {
  const contents = new Map<string, string[] | null>();
  const verified: VerifiedClaim[] = [];
  for (const claim of claims) {
    const quote = trimmedLines(claim.quote.trim());
    if (quote.join('').length < MIN_QUOTE_CHARS) continue;
    if (!contents.has(claim.path)) contents.set(claim.path, await readQuotableLines(join(repoDir, claim.path)));
    const content = contents.get(claim.path);
    const starts = content ? occurrencesOf(content, quote) : [];
    if (!content || starts.length === 0) continue;
    const start = starts.reduce((best, at) => (Math.abs(at - claim.quoteLine) < Math.abs(best - claim.quoteLine) ? at : best));
    verified.push({
      ...claim, content, quote: claim.quote.replace(/^\s*\n|\s+$/g, ''),
      quoteLine: start, endLine: start + quote.length - 1, occurrence: starts.indexOf(start) + 1,
    });
  }
  return verified;
}

/** Keeps the most severe of any claims of one kind about overlapping lines. */
function mergeOverlaps(claims: readonly VerifiedClaim[]): VerifiedClaim[] {
  const kept: VerifiedClaim[] = [];
  for (const claim of [...claims].sort((a, b) => Number(b.severity === 'trouble') - Number(a.severity === 'trouble'))) {
    const repeats = kept.some((k) => k.kind === claim.kind && k.path === claim.path && k.quoteLine <= claim.endLine && claim.quoteLine <= k.endLine);
    if (!repeats) kept.push(claim);
  }
  return kept;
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

/** An earlier finding about the same code keeps its ID, even when this review quoted more or less of it. */
function priorKey(claim: VerifiedClaim, prior: readonly ArchitectureSemanticFinding[], taken: ReadonlySet<string>): string | null {
  const match = prior.find((p) => p.kind === claim.kind && p.path === claim.path && (p.symbol ?? '') === claim.symbol
    && p.quote !== undefined && !taken.has(p.key) && quotesSameCode(claim, p.quote));
  return match?.key ?? null;
}

/** Verifies, merges and identifies the claimed findings, most severe first. */
export async function finishQualityReview(
  repoDir: string, reply: QualityReviewReply, priorFindings: readonly ArchitectureSemanticFinding[] = [], maxFindings = MAX_FINDINGS,
): Promise<{ semanticFindings: ArchitectureSemanticFinding[]; patterns: readonly ArchitecturePattern[] }> {
  const taken = new Set<string>();
  const semanticFindings = mergeOverlaps(await verifyFindingQuotes(repoDir, reply.findings)).slice(0, maxFindings).map((claim) => {
    const key = priorKey(claim, priorFindings, taken) ?? findingKey(claim, taken);
    taken.add(key);
    const { kind, severity, path, symbol, quote, quoteLine, why, costToOwner, simplerAlternative, linkedFiles } = claim;
    return {
      key, kind, severity, path, symbol, quote, quoteLine, why, costToOwner, simplerAlternative, linkedFiles,
      label: CATEGORIES[kind].label, subject: symbol || basename(path), status: 'open' as const,
    };
  });
  return { semanticFindings, patterns: reply.approaches };
}
