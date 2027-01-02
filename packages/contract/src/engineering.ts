import { limited, relativePath } from './environment';
import { object, refine, string, type Infer } from './schema';

export const ENGINEERING_LIMITS = {
  cell: 256, standards: 64, warningTokens: 1_000, scopeBytes: 65_536,
  owners: 64, ownerBytes: 4_096, paths: 16, patterns: 32, pureRoots: 8,
} as const;

function utf8Bytes(text: string): number {
  let bytes = 0;
  for (const char of text) {
    const point = char.codePointAt(0)!;
    bytes += point <= 0x7f ? 1 : point <= 0x7ff ? 2 : point <= 0xffff ? 3 : 4;
  }
  return bytes;
}

/** `maxBytes` is what the database column holds, where that is tighter than `max` characters of non-English text. */
const line = (max = Infinity, maxBytes = Infinity) => refine(string(1), (text) => {
  if (text.length > max) return `at most ${max} characters`;
  if (utf8Bytes(text) > maxBytes) return `at most ${maxBytes} bytes: use fewer non-English characters`;
  if (text !== text.trim() || /[\x00-\x1f\x7f-\x9f\u2028\u2029]/.test(text)) return 'expected one line without surrounding whitespace';
  return null;
});

// Count the serialized payload, including JSON escapes, without relying on DOM or Node encoders.
function payloadProblem(value: unknown, limit: number): string | null {
  return utf8Bytes(JSON.stringify(value)) > limit ? `encoded size exceeds ${limit} bytes` : null;
}

const cell = line(ENGINEERING_LIMITS.cell);
const standard = object({ do: cell, dont: cell });
export type EngineeringStandard = Infer<typeof standard>;
export const engineeringStandards = refine(limited(standard, ENGINEERING_LIMITS.standards),
  (rows) => payloadProblem(rows, ENGINEERING_LIMITS.scopeBytes));

const escapeCell = (text: string) => text.replace(/[\\|`*_~[\]<>&]/g, '\\$&');

/** Each scope is bounded independently. Only the combined prompt pays for the header and rounding. */
export function renderEngineeringStandards(global: readonly EngineeringStandard[], project: readonly EngineeringStandard[]) {
  const rows = [...engineeringStandards.parse(global), ...engineeringStandards.parse(project)];
  const markdown = rows.length === 0 ? '' : [
    '| Do | Don’t |', '| --- | --- |',
    ...rows.map((row) => `| ${escapeCell(row.do)} | ${escapeCell(row.dont)} |`),
  ].join('\n');
  const tokens = Math.ceil(markdown.length / 4);
  return { markdown, tokens, warning: tokens >= ENGINEERING_LIMITS.warningTokens };
}

const ownerPath = refine(line(), (path) => {
  // A trailing slash declares a directory. Keep it in the contract for repository type checks.
  const name = path.endsWith('/') ? path.slice(0, -1) : path;
  if (name !== name.trim()) return 'unexpected whitespace around folder name';
  const result = relativePath.safeParse(name);
  return result.ok ? null : result.issues[0]!.message;
});

// An open parenthesis protects calls with any arguments. Closed parentheses mean zero arguments.
const call = /^(?:new )?[\p{ID_Start}_$][\p{ID_Continue}$]*(?:(?:\.|::)[\p{ID_Start}_$][\p{ID_Continue}$]*)*\(\)?$/u;
const moduleImport = /^import @?\w+(?:[./:-]\w+)*$/;
const pattern = refine(line(160), (text) =>
  call.test(text) || moduleImport.test(text) ? null : 'expected a call such as fetch( or an import such as import node:fs');

function requiredUnique(items: readonly string[]): string | null {
  if (!items.length) return 'at least one entry required';
  return new Set(items).size === items.length ? null : 'duplicate entry';
}

const patterns = refine(limited(pattern, ENGINEERING_LIMITS.patterns), requiredUnique);
const pureRoot = object({
  path: refine(ownerPath, (path) => path.endsWith('/') ? null : 'expected a folder ending in /'),
  forbiddenPatterns: patterns,
});

const owner = refine(object({
  id: line(64, 128),
  job: line(120, 256),
  paths: refine(limited(ownerPath, ENGINEERING_LIMITS.paths), requiredUnique),
  protectedPatterns: patterns,
  pureRoots: limited(pureRoot, ENGINEERING_LIMITS.pureRoots),
}), (row) => {
  const roots = row.pureRoots.map((root) => root.path);
  if (new Set(roots).size !== roots.length) return 'duplicate pure folder';
  return payloadProblem(row, ENGINEERING_LIMITS.ownerBytes);
});

export type SubsystemOwner = Infer<typeof owner>;
export const subsystemOwners = refine(limited(owner, ENGINEERING_LIMITS.owners), (rows) => {
  if (new Set(rows.map((row) => row.id)).size !== rows.length) return 'duplicate owner ID';
  if (new Set(rows.map((row) => row.job)).size !== rows.length) return 'duplicate job';
  return payloadProblem(rows, ENGINEERING_LIMITS.scopeBytes);
});
