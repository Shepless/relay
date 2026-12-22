// Language-aware comment & string stripping for import extraction and complexity measurement.
export const JS_EXTENSIONS = ['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs'] as const;
const JS_EXTS = new Set<string>(JS_EXTENSIONS);
const TRIPLE_QUOTE_EXTS = new Set(['.py', '.ex', '.exs', '.java', '.kt', '.kts', '.scala', '.swift', '.dart', '.cs']);
const HASH_COMMENT_EXTS = new Set(['.py', '.rb', '.ex', '.exs', '.sh', '.bash']);
const QUOTE_CHARS = new Set(['\'', '"', '`']);
const RUST_CHAR_LITERAL = /'(?:\\(?:['"\\nrt0]|x[0-9a-fA-F]{2}|u\{[0-9a-fA-F_]{1,12}\})|[^'\\\r\n])'/uy;

/** Text after which a JS `/` starts a regex rather than a division (JSX `</` and `/>` never match). */
const BEFORE_REGEX = /(?:^|[(,=:[!&|?{;+\-*%^~]|=>|\b(?:return|typeof|case|in|of|delete|void|throw|new|else|do|instanceof|yield|await))$/;

function skipToNewline(code: string, start: number): number {
  const end = code.indexOf('\n', start);
  return end === -1 ? code.length : end;
}

function skipQuotedString(code: string, start: number, quote: string): number {
  let i = start + 1;
  while (i < code.length) {
    if (code[i] === '\\') { i += 2; continue; }
    if (code[i] === quote) return i + 1;
    i += 1;
  }
  return code.length;
}

function skipLuaComment(code: string, i: number): number | null {
  if (code[i] !== '-' || code[i + 1] !== '-') return null;
  if (code.slice(i + 2, i + 4) === '[[') {
    const end = code.indexOf(']]', i + 4);
    return end === -1 ? code.length : end + 2;
  }
  return skipToNewline(code, i);
}

function skipSlashComment(code: string, i: number): number | null {
  if (code[i] !== '/') return null;
  const peek = code[i + 1];
  if (peek === '/') return skipToNewline(code, i);
  if (peek !== '*') return null;
  const end = code.indexOf('*/', i + 2);
  return end === -1 ? code.length : end + 2;
}

function skipComment(code: string, i: number, ext: string): number | null {
  const ch = code[i];
  if ((HASH_COMMENT_EXTS.has(ext) || ext === '.php') && ch === '#') return skipToNewline(code, i);
  if (ext === '.lua') return skipLuaComment(code, i);
  return HASH_COMMENT_EXTS.has(ext) ? null : skipSlashComment(code, i);
}

const isTripleQuote = (code: string, i: number, ext: string): boolean =>
  TRIPLE_QUOTE_EXTS.has(ext) && code[i] !== '`' && code[i + 1] === code[i] && code[i + 2] === code[i];

function skipTripleQuoted(code: string, start: number): number {
  const fence = code.slice(start, start + 3);
  let i = start + 3;
  while (i < code.length) {
    if (code[i] === '\\') { i += 2; continue; }
    if (code.startsWith(fence, i)) return i + 3;
    i += 1;
  }
  return code.length;
}

/** Skips a JS regex literal so quotes or comment openers inside it are never misread; null when `/` is a division. */
function skipRegexLiteral(code: string, start: number, lastSignificant: number, ext: string): number | null {
  if (code[start] !== '/' || !JS_EXTS.has(ext)) return null;
  if (!BEFORE_REGEX.test(code.slice(Math.max(0, lastSignificant - 11), lastSignificant + 1))) return null;
  let inClass = false;
  for (let i = start + 1; i < code.length && code[i] !== '\n'; i += 1) {
    const ch = code[i];
    if (ch === '\\') i += 1;
    else if (ch === '[') inClass = true;
    else if (ch === ']') inClass = false;
    else if (ch === '/' && !inClass) return i + 1;
  }
  return null;
}

/** Multi-line text blocks (docstrings, template literals) never hold an import path, only prose or sample code that looks like one. */
const isTextBlock = (code: string, i: number, ext: string): boolean =>
  isTripleQuote(code, i, ext) || (code[i] === '`' && (JS_EXTS.has(ext) || ext === '.go'));

function skipString(code: string, i: number, ext: string): number | null {
  const ch = code[i] ?? '';
  if (!QUOTE_CHARS.has(ch)) return null;
  if (isTripleQuote(code, i, ext)) return skipTripleQuoted(code, i);
  if (ext === '.rs' && ch === '\'') {
    RUST_CHAR_LITERAL.lastIndex = i;
    return RUST_CHAR_LITERAL.exec(code) ? RUST_CHAR_LITERAL.lastIndex : null;
  }
  return skipQuotedString(code, i, ch);
}

/** Strips comments and text blocks (and, unless `keepStrings`, every string and regex literal), leaving `""` for each literal. */
export function stripNoise(code: string, ext: string, keepStrings: boolean): string {
  let out = '';
  let i = 0;
  let lastSignificant = -1;
  while (i < code.length) {
    const commentEnd = skipComment(code, i, ext);
    if (commentEnd !== null) { i = commentEnd; continue; }
    const literalEnd = skipString(code, i, ext) ?? skipRegexLiteral(code, i, lastSignificant, ext);
    if (literalEnd !== null) {
      out += keepStrings && !isTextBlock(code, i, ext) ? code.slice(i, literalEnd) : '""';
      lastSignificant = literalEnd - 1;
      i = literalEnd;
      continue;
    }
    const ch = code[i] ?? '';
    if (ch.trim()) lastSignificant = i;
    out += ch;
    i += 1;
  }
  return out;
}

/** Strips comments and text blocks while preserving ordinary string literals verbatim (safe for import extraction regexes). */
export const stripCommentsOnly = (code: string, ext: string): string => stripNoise(code, ext, true);
