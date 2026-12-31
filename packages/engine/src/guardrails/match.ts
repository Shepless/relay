interface Location {
  line: number;
  column: number;
}

interface Occurrence extends Location {
  pattern: string;
  start: number;
  end: number;
}

interface Shim extends Location {
  marker: string;
  expiresAt: number | null;
}

function expiry(comment: string): number | null {
  const dates = comment.match(/(?<![\w-])\d{4}-\d\d-\d\d(?![\w-])/g);
  if (dates?.length !== 1) return null;
  const date = dates[0]!;
  const time = Date.parse(date + 'T00:00:00Z');
  // Date.parse normalizes impossible days into the next month.
  return Number.isFinite(time) && new Date(time).toISOString().startsWith(date) ? time : null;
}

// Keep quoted arguments as single opaque tokens. Stripping them would turn Date("...") into Date().
function tokenize(source: string) {
  const tokens: string[] = [];
  const locations: Location[] = [];
  const shims: Shim[] = [];
  const closes = new Map<number, number>();
  const opens: number[] = [];
  const lexer = /\s+|\/\/[^\r\n]*|#[^\r\n]*|\/\*[\s\S]*?(?:\*\/|$)|"(?:\\[\s\S]|[^"\\\r\n])*"?|'(?:\\[\s\S]|[^'\\\r\n])*'?|`(?:\\[\s\S]|[^`\\])*`?|[\p{ID_Continue}$]+|::|./gsu;
  let line = 1;
  let lineStart = 0;
  for (const match of source.matchAll(lexer)) {
    const value = match[0];
    const column = match.index - lineStart + 1;
    if (value.startsWith('//')) {
      const marker = /^\/\/\s*(compat|legacy-shim):/.exec(value);
      if (marker) shims.push({ line, column, marker: marker[1]!, expiresAt: expiry(value) });
    } else if (!value.startsWith('/*') && !/^[#\s]/.test(value)) {
      if (value === '(') opens.push(tokens.length);
      if (value === ')' && opens.length) closes.set(opens.pop()!, tokens.length);
      locations.push({ line, column });
      tokens.push(value);
    }
    if (!/[\r\n]/.test(value)) continue;
    for (const newline of value.matchAll(/\r\n?|\n/g)) {
      line++;
      lineStart = match.index + newline.index + newline[0].length;
    }
  }
  return { tokens, locations, shims, closes };
}

const qualifier = (token: string | undefined) => token === '.' || token === '::';
const identifier = (token: string | undefined) => token !== undefined && /^[\p{ID_Start}_$]/u.test(token);

function quotedName(token: string | undefined) {
  if (token && /^['"`]/.test(token) && token.length >= 2 && token.at(-1) === token[0]) {
    return token.slice(1, -1);
  }
}

// Only accept "from" after a binding list, never a standalone string following an unrelated identifier.
function bindingEnd(tokens: string[], start: number) {
  let i = start;
  if (tokens[i] === 'type') i++;
  if (identifier(tokens[i])) {
    i++;
    if (tokens[i] === ',') i++;
  }
  if (tokens[i] === '*') {
    i++;
    if (tokens[i] === 'as') i += 2;
  } else if (tokens[i] === '{') {
    i++;
    while (identifier(tokens[i]) || tokens[i] === ',') i++;
    if (tokens[i] !== '}') return;
    i++;
  }
  if (tokens[i] === 'from') return i + 1;
}

// Literal module names only. No alias resolution, prefix matches or evaluation of string expressions.
function moduleAt(tokens: string[], i: number) {
  if (qualifier(tokens[i - 1])) return;
  const keyword = tokens[i];
  const start = i + 1;
  if (keyword === 'from') return bareModule(tokens, start, true);
  if (tokens[start] === '(') {
    const name = quotedName(tokens[start + 1]);
    if (name && tokens[start + 2] === ')') return { name, end: start + 3 };
    return;
  }
  if (keyword === 'require') return;
  const binding = bindingEnd(tokens, start);
  if (keyword === 'export' && binding === undefined) return;
  const literal = binding ?? start;
  const name = quotedName(tokens[literal]);
  if (name) return { name, end: literal + 1 };
  if (keyword === 'import') return bareModule(tokens, start, false);
}

const moduleSeparators = new Set(['.', '/', ':', '-']);

function bareModule(tokens: string[], start: number, from: boolean) {
  if (!identifier(tokens[start])) return;
  let end = start + 1;
  while (moduleSeparators.has(tokens[end]!) && identifier(tokens[end + 1])) end += 2;
  if (from && tokens[end] !== 'import') return;
  return { name: tokens.slice(start, end).join(''), end: from ? end + 1 : end };
}

type RecordMatch = (pattern: string, start: number, end: number) => void;

const declarations = new Set(['function', 'def', 'fn', 'func', 'fun']);

function callsAt(tokens: string[], open: number, close: number | undefined, limit: number, record: RecordMatch) {
  if (!identifier(tokens[open - 1])) return;
  let first = open - 1;
  while (qualifier(tokens[first - 1]) && identifier(tokens[first - 2])) first -= 2;
  if (declarations.has(tokens[first - 1]!)) return;
  // Even a suffix rule must retain the receiver so a changed qualifier is a replacement.
  const constructor = tokens[first - 1] === 'new';
  const at = constructor ? first - 1 : first;
  const end = close === undefined ? tokens.length : close + 1;
  let name = '';
  for (let start = open - 1; start >= first; start -= 2) {
    name = tokens[start]! + name;
    if (name.length >= limit) break;
    const prefix = constructor ? 'new ' + name : name;
    record(prefix + '(', at, end);
    if (close === open + 1) record(prefix + '()', at, end);
    if (start > first) name = tokens[start - 1]! + name;
  }
}

/**
 * Pass the union of validated protected and forbidden patterns for this path.
 * Spans are half-open indices into the returned token stream, independent of line drift.
 * Compare spans within the same path only. Locations are one-based UTF-16 coordinates.
 * Calls match complete name segments, including qualified suffixes. This is lexical,
 * not scope analysis. Quoted text (including backticks) is opaque except at imports.
 */
export function matchSource(path: string, source: string, patterns: readonly string[]) {
  const { tokens, locations, shims, closes } = tokenize(source);
  const wanted = new Set(patterns);
  const occurrences: Occurrence[] = [];
  function record(pattern: string, start: number, end: number) {
    if (wanted.has(pattern)) occurrences.push({ pattern, start, end, ...locations[start]! });
  }

  const limit = patterns.reduce((max, pattern) => Math.max(max, pattern.length), 0);
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i]!;
    if (token === '(') callsAt(tokens, i, closes.get(i), limit, record);
    if (token === 'import' || token === 'require' || token === 'from' || token === 'export') {
      const module = moduleAt(tokens, i);
      if (!module) continue;
      record('import ' + module.name, i, module.end);
      // In "from pkg.io import read", read is a member, not another imported module.
      if (token === 'from') i = module.end - 1;
    }
  }
  return { path, tokens, occurrences, shims };
}
