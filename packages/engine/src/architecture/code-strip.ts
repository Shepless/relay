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

/** With `oneLine`, an unclosed quote is not a string (JSX text such as `Don't`), so null. */
function skipQuotedString(code: string, start: number, quote: string, oneLine: boolean): number | null {
  let i = start + 1;
  while (i < code.length) {
    if (code[i] === '\\') { i += 2; continue; }
    if (code[i] === quote) return i + 1;
    if (oneLine && code[i] === '\n') return null;
    i += 1;
  }
  return oneLine ? null : code.length;
}

/** A JS string never follows a word directly (bar a keyword), so such an apostrophe is prose in screen text. */
const PROSE_APOSTROPHE = /(?<!\b(?:return|typeof|case|in|of|from|import|else|throw|await|yield|default|as))(?<=\p{L})$/u;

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
  const js = JS_EXTS.has(ext) && ch !== '`';
  if (js && ch === '\'' && PROSE_APOSTROPHE.test(code.slice(Math.max(0, i - 8), i))) return null;
  return skipQuotedString(code, i, ch, js);
}

interface Stripped { readonly out: string; readonly end: number; }

/** Walks a JS template literal, returning the code of its `${...}` interpolations so their branches still count. */
function stripTemplate(code: string, start: number, ext: string): Stripped {
  let out = '';
  let i = start + 1;
  while (i < code.length) {
    if (code[i] === '\\') { i += 2; continue; }
    if (code[i] === '`') return { out, end: i + 1 };
    if (code[i] !== '$' || code[i + 1] !== '{') { i += 1; continue; }
    const inner = stripRange(code, i + 2, ext, false, true);
    out += ` ${inner.out} `;
    i = inner.end;
  }
  return { out, end: code.length };
}

/** The literal starting at `i`, as what replaces it and where it ends; null when `i` starts none. */
function stripLiteral(code: string, i: number, lastSignificant: number, ext: string, keepStrings: boolean): Stripped | null {
  if (code[i] === '`' && JS_EXTS.has(ext)) {
    const template = stripTemplate(code, i, ext);
    return { out: keepStrings ? '""' : `""${template.out}`, end: template.end };
  }
  const end = skipString(code, i, ext) ?? skipRegexLiteral(code, i, lastSignificant, ext);
  if (end === null) return null;
  return { out: keepStrings && !isTextBlock(code, i, ext) ? code.slice(i, end) : '""', end };
}

/** Strips from `start`; with `untilBrace`, stops after the `}` that closes an interpolation. */
function stripRange(code: string, start: number, ext: string, keepStrings: boolean, untilBrace: boolean): Stripped {
  let out = '';
  let i = start;
  let lastSignificant = -1;
  let depth = 0;
  while (i < code.length) {
    const commentEnd = skipComment(code, i, ext);
    if (commentEnd !== null) { i = commentEnd; continue; }
    const literal = stripLiteral(code, i, lastSignificant, ext, keepStrings);
    if (literal) {
      out += literal.out;
      lastSignificant = literal.end - 1;
      i = literal.end;
      continue;
    }
    const ch = code[i] ?? '';
    if (untilBrace) {
      if (ch === '}' && depth === 0) return { out, end: i + 1 };
      depth += ch === '{' ? 1 : ch === '}' ? -1 : 0;
    }
    if (ch.trim()) lastSignificant = i;
    out += ch;
    i += 1;
  }
  return { out, end: code.length };
}

/** Strips comments and text blocks (and, unless `keepStrings`, every string and regex literal), leaving `""` for each literal. */
export const stripNoise = (code: string, ext: string, keepStrings: boolean): string =>
  stripRange(code, 0, ext, keepStrings, false).out;

/** Strips comments and text blocks while preserving ordinary string literals verbatim (safe for import extraction regexes). */
export const stripCommentsOnly = (code: string, ext: string): string => stripNoise(code, ext, true);

/** Extracts `<script>` blocks (and Astro `--- ... ---` frontmatter) from SFC files. */
export function extractScriptContent(code: string, ext: string): string {
  let out = '';
  let cursor = 0;
  const keep = (match: RegExpExecArray) => {
    const span = match.indices?.[1];
    if (!span || span[0] < cursor) return;
    out += blank(code.slice(cursor, span[0])) + code.slice(...span);
    cursor = span[1];
  };
  if (ext === '.astro') {
    const fm = /^---\r?\n([\s\S]*?)\r?\n---/d.exec(code);
    if (fm) keep(fm);
  }
  for (const match of code.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/dgi)) {
    keep(match);
  }
  return out + blank(code.slice(cursor));
}

const blank = (text: string) => text.replace(/[^\r\n]/g, ' ');

/** A comment or literal that the text ends inside. `body` follows its opening delimiter. */
interface Unfinished { readonly body: number; readonly closer: string; }

/** `at` follows a newline or semicolon outside parentheses. `last` and `next` locate the code on either side, or -1. */
export interface StatementBreak { at: number; readonly last: number; next: number; }

function delimiters(code: string, i: number, ext: string, comment: boolean): readonly [open: string, close: string] {
  if (!comment) {
    const quote = isTripleQuote(code, i, ext) ? code.slice(i, i + 3) : code[i]!;
    return [quote, quote];
  }
  if (ext === '.lua') return code.startsWith('--[[', i) ? ['--[[', ']]'] : ['--', '\n'];
  return code.startsWith('/*', i) ? ['/*', '*/'] : [code[i] === '#' ? '#' : '//', '\n'];
}

/** The construct spanning `i` to the end of the text, unless its closing delimiter is there. */
function unfinishedAt(code: string, i: number, ext: string, comment: boolean): Unfinished | null {
  const [open, close] = delimiters(code, i, ext, comment);
  const closed = code.length - i >= open.length + close.length && code.endsWith(close);
  return closed ? null : { body: i + open.length, closer: close };
}

/** On the last line, a JS quote or regex with no end can still be finished by the text that follows. */
function unfinishedLine(code: string, i: number, last: number, ext: string): Unfinished | null {
  const ch = code[i]!;
  if (!JS_EXTS.has(ext)) return null;
  const literal = ch === '/' ? BEFORE_REGEX.test(code.slice(Math.max(0, last - 11), last + 1))
    : QUOTE_CHARS.has(ch) && !PROSE_APOSTROPHE.test(code.slice(Math.max(0, i - 8), i));
  return literal ? { body: i + 1, closer: ch } : null;
}

function breakTracker() {
  const breaks: StatementBreak[] = [];
  let depth = 0;
  const found = { breaks, line: 0, token: 0 };
  function code(at: number) {
    const tail = breaks.at(-1);
    if (tail && tail.next < 0) tail.next = at;
  }
  function split(at: number, last: number) {
    const tail = breaks.at(-1);
    if (tail && tail.next < 0 && tail.last === last) tail.at = at;
    else breaks.push({ at, last, next: -1 });
  }
  function character(ch: string, i: number, last: number) {
    if ('(['.includes(ch)) depth++;
    else if (')]'.includes(ch)) depth = Math.max(0, depth - 1);
    else if (',;{}'.includes(ch)) found.token = i + 1;
    else if (ch === '\n') found.line = i + 1;
    if (!depth && (ch === ';' || ch === '\n')) split(i + 1, last);
  }
  return { found, code, character };
}

/**
 * Keeps delimiters for literal imports, so match on the mask and slice values from the original source.
 * Also locates where a long source can be divided: `breaks` between statements, and the end of the last
 * whole `line` or `token` at any depth. None of them falls inside a comment or literal.
 */
export function scanReferences(source: string, ext: string) {
  let mask = '';
  let last = -1;
  let open: Unfinished | null = null;
  const lastLine = source.lastIndexOf('\n');
  const { found, code, character } = breakTracker();
  function hide(i: number, end: number, comment: boolean) {
    if (end === source.length) open ??= comment || source[i] !== '/' ? unfinishedAt(source, i, ext, comment) : null;
    if (comment) return;
    code(i);
    last = end - 1;
  }
  function keep(i: number) {
    const ch = source[i]!;
    if (i > lastLine) open ??= unfinishedLine(source, i, last, ext);
    if (ch.trim()) {
      code(i);
      last = i;
    }
    if (!open) character(ch, i, last);
    mask += ch;
  }
  for (let i = 0; i < source.length;) {
    const comment = skipComment(source, i, ext);
    const hidden = comment ?? skipRegexLiteral(source, i, last, ext);
    const end = hidden ?? skipString(source, i, ext);
    if (end === null) {
      keep(i++);
      continue;
    }
    const token = source.slice(i, end);
    const ch = source[i]!;
    mask += hidden !== null || (isTextBlock(source, i, ext) && !JS_EXTS.has(ext)) || token.length < 2 || !token.endsWith(ch)
      ? blank(token)
      : ch + token.slice(1, -1).replace(/[^\r\n]/g, ':') + ch;
    hide(i, end, comment !== null);
    i = end;
  }
  return { mask, open: open as Unfinished | null, ...found };
}

export const referenceMask = (source: string, ext: string): string => scanReferences(source, ext).mask;
