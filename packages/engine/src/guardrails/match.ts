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
  const lexer = /\s+|\/\/[^\r\n]*|\/\*[\s\S]*?(?:\*\/|$)|"(?:\\[\s\S]|[^"\\\r\n])*"?|'(?:\\[\s\S]|[^'\\\r\n])*'|[\p{ID_Continue}$]+|::|./syu;
  // Resume literal text only at the brace that closes this substitution.
  const segment = /(?:\\[\s\S]|[^`\\$]|\$(?!\{))*(\$\{|`|$)/y;
  const substitutions: number[] = [];
  const hashComment = /[^\r\n]*/y;
  const privateName = /[\p{ID_Start}_$][\p{ID_Continue}$]*[ \t]*(=|[!?]?:|;)/uy;
  let depth = 0;
  // Brace depths that open a class body, the only place a bare `#name` declares a private field.
  const classBodies: number[] = [];
  let pendingClass = false;
  // Open `<` count in a pending class header; its braces, colons and semicolons belong to type arguments.
  let classGenerics = 0;
  function templateToken(value: string) {
    if (value === '`' || (value === '}' && substitutions.at(-1) === depth)) {
      if (value === '}') substitutions.pop();
      segment.lastIndex = lexer.lastIndex;
      const part = segment.exec(source);
      if (part) {
        if (part[1] === '${') substitutions.push(depth);
        value += part[0];
        lexer.lastIndex = segment.lastIndex;
      }
    } else if (value === '{') {
      depth++;
      if (pendingClass && !classGenerics) {
        classBodies.push(depth);
        pendingClass = false;
      }
    } else if (value === '}') {
      if (classBodies.at(-1) === depth) classBodies.pop();
      depth--;
    }
    return value;
  }

  function classHeader(value: string) {
    // A Python `class Name:` header never opens a brace body.
    if (value === 'class') {
      pendingClass = true;
      classGenerics = 0;
    } else if (pendingClass && value === '<') classGenerics++;
    // `=>` inside a type argument is an arrow, not a closing angle.
    else if (classGenerics && value === '>' && tokens.at(-1) !== '=') classGenerics--;
    else if (!classGenerics && (value === ';' || value === ':')) pendingClass = false;
  }

  function readToken(value: string) {
    if (value === '#') {
      privateName.lastIndex = lexer.lastIndex;
      const field = privateName.exec(source);
      if (tokens.at(-1) !== '.' && !(field && classBodies.at(-1) === depth)) {
        hashComment.lastIndex = lexer.lastIndex;
        hashComment.exec(source);
        lexer.lastIndex = hashComment.lastIndex;
        return ' ';
      }
    }
    classHeader(value);
    return templateToken(value);
  }

  let line = 1;
  let lineStart = 0;
  for (let match; (match = lexer.exec(source));) {
    const value = readToken(match[0]);
    const column = match.index - lineStart + 1;
    if (value.startsWith('//')) {
      const marker = /^\/\/\s*(compat|legacy-shim):/.exec(value);
      if (marker) shims.push({ line, column, marker: marker[1]!, expiresAt: expiry(value) });
    } else if (!value.startsWith('/*') && !/^\s/.test(value)) {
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

function parenthesizedModules(tokens: string[], i: number, close: number | undefined, record: RecordMatch) {
  const start = i + 1;
  if (close === undefined) return;
  const name = quotedName(tokens[start + 1]);
  if (name && close === start + 2) record('import ' + name, i, close + 1);
  else if (tokens[i] === 'import') {
    // Validate the entire group before emitting anything from a possible expression.
    const group = [];
    for (let pos = start + 1; pos < close;) {
      const entry = pos;
      if (identifier(tokens[pos]) || tokens[pos] === '.') pos++;
      const literal = quotedName(tokens[pos++]);
      if (!literal) return;
      group.push({ literal, entry, end: pos });
      if (tokens[pos] === ';') pos++;
    }
    for (const { literal, entry, end } of group) record('import ' + literal, entry, end);
  }
}

// Literal module names only. No alias resolution, prefix matches or evaluation of string expressions.
function modulesAt(tokens: string[], i: number, close: number | undefined, record: RecordMatch) {
  if (qualifier(tokens[i - 1])) return;
  const keyword = tokens[i];
  const start = i + 1;
  if (keyword === 'from') return bareModules(tokens, i, true, record);
  if (tokens[start] === '(') return parenthesizedModules(tokens, i, close, record);
  if (keyword === 'require') return;
  const binding = bindingEnd(tokens, start);
  if (keyword === 'export' && binding === undefined) return;
  const literal = binding ?? start;
  const name = quotedName(tokens[literal]);
  if (name) record('import ' + name, i, literal + 1);
  else if (keyword === 'import') return bareModules(tokens, i, false, record);
}

const moduleSeparators = new Set(['.', '/', ':', '-']);

function aliasEnd(tokens: string[], end: number) {
  return tokens[end] === 'as' && identifier(tokens[end + 1]) ? end + 2 : end;
}

function importedBindingsEnd(tokens: string[], end: number) {
  const grouped = tokens[end] === '(';
  if (grouped) end++;
  while (identifier(tokens[end]) || tokens[end] === '*') {
    end = aliasEnd(tokens, end + 1);
    if (tokens[end] !== ',') break;
    end++;
  }
  if (grouped && tokens[end] === ')') end++;
  return end;
}

function bareModules(tokens: string[], i: number, from: boolean, record: RecordMatch) {
  let start = i + 1;
  while (identifier(tokens[start])) {
    let end = start + 1;
    while (moduleSeparators.has(tokens[end]!) && identifier(tokens[end + 1])) end += 2;
    const name = tokens.slice(start, end).join('');
    if (from) {
      if (tokens[end++] !== 'import') return;
      end = importedBindingsEnd(tokens, end);
      record('import ' + name, i, end);
      return end;
    }
    end = aliasEnd(tokens, end);
    record('import ' + name, start === i + 1 ? i : start, end);
    if (tokens[end] !== ',') return;
    start = end + 1;
  }
}

type RecordMatch = (pattern: string, start: number, end: number) => void;

const methodPrefixes = new Set(['{', '}', ',', ';', '#', 'async', 'static', 'public', 'private', 'protected', 'get', 'set', 'abstract', 'override']);
const declarations = new Set(['function', 'def', 'fn', 'func', 'fun']);

function calleeIndex(tokens: string[], open: number) {
  let callee = open - 1;
  if (tokens[callee] === '>') {
    if (tokens[callee - 1] === '=') return;
    let depth = 1;
    while (depth) {
      if (--callee < 0 || tokens[callee] === ';') return;
      if (tokens[callee] === '>') depth++;
      if (tokens[callee] === '<') depth--;
    }
    callee--;
    if (tokens[callee] === '::') callee--;
  }
  if (!identifier(tokens[callee])) return;
  return callee;
}

function isDeclaration(tokens: string[], first: number, callee: number, close: number | undefined) {
  if (declarations.has(tokens[first - 1]!)) return true;
  if (first !== callee || close === undefined) return false;
  const after = tokens[close + 1];
  return (after === '{' || after === ':') && (first === 0 || methodPrefixes.has(tokens[first - 1]!));
}

function callsAt(tokens: string[], open: number, close: number | undefined, limit: number, record: RecordMatch) {
  const callee = calleeIndex(tokens, open);
  if (callee === undefined) return;
  let first = callee;
  while (qualifier(tokens[first - 1]) && identifier(tokens[first - 2])) first -= 2;
  if (isDeclaration(tokens, first, callee, close)) return;
  // Even a suffix rule must retain the receiver so a changed qualifier is a replacement.
  const constructor = tokens[first - 1] === 'new';
  const at = constructor ? first - 1 : first;
  const end = close === undefined ? tokens.length : close + 1;
  let name = '';
  for (let start = callee; start >= first; start -= 2) {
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
 * not scope analysis. Quoted text is opaque except for literal imports and template substitutions.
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
      // Skip member bindings in "from pkg.io import read".
      const end = modulesAt(tokens, i, closes.get(i + 1), record);
      if (end !== undefined) i = end - 1;
    }
  }
  return { path, tokens, occurrences, shims };
}
