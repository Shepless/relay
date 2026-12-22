// Zero-token decision counting: how many branches a file or function holds, per language.
import { extractScriptContent, stripNoise } from './code-strip';
import { SFC_EXTENSIONS } from './polyglot';

const BASE_KEYWORDS = ['if', 'for', 'while', 'case', 'catch'];
/** Words that branch only in some languages; elsewhere they are ordinary names (`const match = ...`). */
const EXTRA_KEYWORDS: Readonly<Record<string, readonly string[]>> = {
  '.py': ['elif', 'except'], '.rb': ['elsif', 'unless', 'when', 'rescue'], '.php': ['elseif', 'foreach', 'match'],
  '.cs': ['foreach', 'when'], '.kt': ['when'], '.kts': ['when'], '.scala': ['match'], '.swift': ['guard'],
  '.rs': ['match'], '.ex': ['when'], '.exs': ['when'], '.lua': ['elseif'], '.sh': ['elif'], '.bash': ['elif'],
};
const WORD_OPERATORS = new Set(['.py', '.rb', '.lua']);
/** `?` here is a nullable type or error propagation, never a ternary. */
const NO_TERNARY = new Set(['.rs', '.go', '.kt', '.kts', '.scala', '.ex', '.exs', '.sh', '.bash']);
/** `Type?` hugs its type, so only a spaced `?` is a ternary. */
const SPACED_TERNARY = new Set(['.cs', '.swift', '.dart', '.java', '.php']);
const JSX_EXTENSIONS = new Set(['.tsx', '.jsx', '.js']);

function operatorPattern(ext: string): RegExp {
  if (WORD_OPERATORS.has(ext)) return /\b(?:and|or)\b/g;
  if (NO_TERNARY.has(ext)) return /&&|\|\||\?\?/g;
  if (SPACED_TERNARY.has(ext)) return /&&|\|\||\?\?|(?<=\s)\?(?=\s)/g;
  return /&&|\|\||\?\?|\?(?![.?]|\s*:)/g;
}

/** Blanks screen text between tags, whose ordinary words ("if", "for", "?") are not branches. */
const stripJsxText = (code: string): string => code
  .replace(/(?<=[>}])[^<>{}]*(?=<\/)/g, ' ')
  .replace(/(?<=(?<![=-])>)[^<>{}()=&|;?:]*(?=\{|<[A-Za-z])/g, ' ');

/** A file's code with comments, literals and screen text removed. */
export function analysableCode(code: string, ext: string): string {
  if (SFC_EXTENSIONS.has(ext)) return stripNoise(extractScriptContent(code, ext), '.ts', false);
  const cleaned = stripNoise(code, ext, false);
  return JSX_EXTENSIONS.has(ext) ? stripJsxText(cleaned) : cleaned;
}

export function countDecisions(cleaned: string, ext: string): number {
  const words = [...BASE_KEYWORDS, ...(EXTRA_KEYWORDS[ext] ?? [])].join('|');
  const keywords = cleaned.match(new RegExp(`(?<!\\.)\\b(?:${words})\\b`, 'g'))?.length ?? 0;
  return keywords + (cleaned.match(operatorPattern(ext))?.length ?? 0);
}
