// Pure Stage-1 plain-English normalizer & validator shared by Stage 1 and Stage 2 outputs.
import {
  ACTIVE_FINDING_CATEGORIES,
  ARCHIFY_FINDING_CATEGORIES,
  ARCHIFY_LIMITS,
  FINDING_CATEGORY_META,
  type ArchifyFindingCategory,
} from '@relay-v3/contract';
import { createHash } from 'node:crypto';
import { isReservedPath, isTestOrFixturePath } from '../guardrails/paths';

const EXTRA_NOISE_PATH = /(^|\/)(fitness|scripts|mocks?)(\/|$)/i;

/** Single canonical noise-path predicate excluding Relay reserved files, tests, fixtures, mocks, and repo scripts. */
export function isNoisePath(filePath: string): boolean {
  const norm = filePath.replaceAll('\\', '/').replace(/^\.\//, '').replace(/\/+$/, '');
  return isReservedPath(norm) || isTestOrFixturePath(norm) || EXTRA_NOISE_PATH.test(norm);
}

const CATEGORY_SET = new Set<string>(ARCHIFY_FINDING_CATEGORIES);
const ACTIVE_SET = new Set<string>(ACTIVE_FINDING_CATEGORIES);

const JARGON_REPLACEMENTS: readonly (readonly [RegExp, string])[] = [
  [/\bCOUP-[a-f0-9]+\b/gi, ''],
  [/\bCOMP-[a-f0-9]+\b/gi, ''],
  [/\bARCH-[a-f0-9]+\b/gi, ''],
  [/\bafferent coupling\b/gi, 'incoming dependencies'],
  [/\befferent coupling\b/gi, 'outgoing dependencies'],
  [/\bfan-in\b/gi, 'incoming callers'],
  [/\bfan-out\b/gi, 'outgoing dependencies'],
  [/\binstability index\b/gi, 'change volatility'],
  [/\bgod-class\b/gi, 'oversized module'],
  [/\bhotspot\b/gi, 'complex function'],
  [/\binternal-leak\b/gi, 'internal import'],
  [/\bSCC\b/g, 'dependency loop'],
  [/\bmodule-scope import cycle\b/gi, 'direct circular import'],
];

/** Trims untrusted text to at most `max` characters, marking a cut with an ellipsis. Anything that is not text becomes ''. */
export function clipText(raw: unknown, max: number): string {
  if (typeof raw !== 'string') return '';
  const text = raw.trim();
  if (text.length <= max) return text;
  // Never leave half of a surrogate pair at the cut.
  return `${text.slice(0, max - 1).replace(/[\uD800-\uDBFF]$/, '').trimEnd()}…`;
}

/** Normalizes any Stage-1 or Stage-2 user-facing prose into clean, jargon-free English. */
export function normalizeArchitectureText(raw: unknown, maxLen: number): string {
  if (typeof raw !== 'string') return '';
  let out = raw.replace(/\s+/g, ' ').trim();
  for (const [pattern, replacement] of JARGON_REPLACEMENTS) {
    out = out.replace(pattern, replacement);
  }
  return clipText(out.replace(/\s+([.,;:])/g, '$1').replace(/\s{2,}/g, ' '), maxLen);
}

export function asList(raw: unknown): readonly unknown[] {
  return Array.isArray(raw) ? raw : [];
}

export function asRecord(raw: unknown): Readonly<Record<string, unknown>> {
  return raw !== null && typeof raw === 'object' && !Array.isArray(raw) ? raw as Record<string, unknown> : {};
}

/** A whole line number from 1, or 1 when the value is not one. */
export function cleanLine(raw: unknown): number {
  return typeof raw === 'number' && Number.isSafeInteger(raw) && raw >= 1 ? raw : 1;
}

/** Keeps an id that fits; a longer one keeps its start and ends in a hash of the whole, so it stays unique and stable. */
export function boundedId(id: string, max: number = ARCHIFY_LIMITS.id): string {
  if (id.length <= max) return id;
  const digest = createHash('sha1').update(id).digest('hex');
  return `${id.slice(0, max - digest.length - 1)}-${digest}`;
}

/** Distinct, non-blank ids in order, kept to `known` ones when given and to `max` of them. */
export function cleanIds(raw: unknown, known: ReadonlySet<string> | null, max: number, maxLength: number = ARCHIFY_LIMITS.id): string[] {
  const out = new Set<string>();
  for (const item of asList(raw)) {
    if (out.size >= max) break;
    if (typeof item !== 'string') continue;
    const id = item.trim();
    if (id && id.length <= maxLength && (!known || known.has(id))) out.add(id);
  }
  return [...out];
}

export interface CleanLocation {
  readonly file: string;
  readonly line: number;
  readonly endLine?: number;
}

/** Distinct source places with real line numbers, kept to files in `known` when given and to `max` of them. */
export function cleanLocations(raw: unknown, known: ReadonlySet<string> | null, max: number): CleanLocation[] {
  const out = new Map<string, CleanLocation>();
  for (const item of asList(raw)) {
    if (out.size >= max) break;
    const place = asRecord(item);
    if (typeof place.file !== 'string') continue;
    const file = place.file.trim().replaceAll('\\', '/').replace(/^\.\//, '');
    if (!file || file.length > ARCHIFY_LIMITS.file || (known && !known.has(file))) continue;
    const line = cleanLine(place.line);
    const endLine = cleanLine(place.endLine);
    out.set(`${file}:${line}`, { file, line, ...(endLine >= line && place.endLine ? { endLine } : {}) });
  }
  return [...out.values()];
}

const CATEGORY_ALIASES: Readonly<Record<string, ArchifyFindingCategory>> = {
  'coupling/import-cycle': 'import_cycle',
  'coupling/cycle': 'cycle',
  'architecture/boundary': 'boundary',
  'coupling/stable-dependency': 'stable_dependency',
  'redundancy/duplicate-block': 'duplicate',
  'complexity/function': 'hotspot',
  'relay/uncovered-folder': 'uncovered',
};

export function normalizeFindingCategory(raw: unknown): ArchifyFindingCategory | null {
  if (typeof raw !== 'string') return null;
  const lower = raw.trim().toLowerCase();
  if (CATEGORY_SET.has(lower)) return lower as ArchifyFindingCategory;
  return CATEGORY_ALIASES[lower] ?? null;
}

export function isActiveFindingCategory(category: ArchifyFindingCategory): boolean {
  return ACTIVE_SET.has(category);
}

export function defaultWhyForCategory(category: ArchifyFindingCategory): string {
  return FINDING_CATEGORY_META[category].defaultWhy;
}

/** Extracts the first JSON object from a raw or fenced model reply. */
export function parseJsonObject<T>(raw: string): T | null {
  const fenced = raw.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const text = fenced?.[1]?.trim() ?? raw.trim();
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start === -1 || end <= start) return null;
  try {
    const parsed = JSON.parse(text.slice(start, end + 1)) as unknown;
    return parsed && typeof parsed === 'object' ? (parsed as T) : null;
  } catch {
    return null;
  }
}

const TOKEN_SYNONYMS: readonly (readonly [string, string])[] = [
  ['auth', 'auth'],
  ['websock', 'websocket'],
  ['databas', 'database'],
  ['migrat', 'migration'],
  ['worktree', 'worktree'],
  ['notif', 'notification'],
];

const EXACT_SYNONYMS: Readonly<Record<string, string>> = {
  ws: 'websocket',
  sqlite: 'database',
  db: 'database',
  push: 'notification',
};

/** Canonical stemmer shared across concern deduplication and Q&A keyword matching. */
export function stemToken(raw: string): string {
  const word = raw.toLowerCase().replace(/[^a-z0-9]/g, '');
  if (EXACT_SYNONYMS[word]) return EXACT_SYNONYMS[word]!;
  const pref = TOKEN_SYNONYMS.find(([p]) => word.startsWith(p));
  if (pref) return pref[1];
  if (word.endsWith('ies') && word.length > 5) return `${word.slice(0, -3)}y`;
  if (word.endsWith('ing') && word.length > 5) return word.slice(0, -3);
  if (word.endsWith('s') && !word.endsWith('ss') && word.length > 4) return word.slice(0, -1);
  return word;
}
