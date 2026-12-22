// Language-aware comment & string stripping for import extraction and complexity measurement.
const HASH_COMMENT_EXTS = new Set(['.py', '.rb', '.ex', '.exs', '.sh', '.bash']);
const QUOTE_CHARS = new Set(['\'', '"', '`']);
const RUST_CHAR_LITERAL = /'(?:\\(?:['"\\nrt0]|x[0-9a-fA-F]{2}|u\{[0-9a-fA-F_]{1,12}\})|[^'\\\r\n])'/uy;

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

function skipString(code: string, i: number, ext: string): number | null {
  const ch = code[i] ?? '';
  if (!QUOTE_CHARS.has(ch)) return null;
  if (ext === '.rs' && ch === '\'') {
    RUST_CHAR_LITERAL.lastIndex = i;
    return RUST_CHAR_LITERAL.exec(code) ? RUST_CHAR_LITERAL.lastIndex : null;
  }
  return skipQuotedString(code, i, ch);
}

/** Strips comments (and optionally replaces string literals with `""`) using language-appropriate comment syntax. */
export function stripNoise(code: string, ext: string, keepStrings: boolean): string {
  let out = '';
  let i = 0;
  while (i < code.length) {
    const commentEnd = skipComment(code, i, ext);
    if (commentEnd !== null) { i = commentEnd; continue; }
    const stringEnd = skipString(code, i, ext);
    if (stringEnd !== null) {
      out += keepStrings ? code.slice(i, stringEnd) : '""';
      i = stringEnd;
      continue;
    }
    out += code[i] ?? '';
    i += 1;
  }
  return out;
}

/** Strips comments while preserving string literals verbatim (safe for import extraction regexes). */
export const stripCommentsOnly = (code: string, ext: string): string => stripNoise(code, ext, true);
