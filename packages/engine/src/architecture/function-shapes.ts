// Zero-token reading of function shapes: names, where a body ends, and which of its code is its own.
import { JS_EXTENSIONS } from './code-strip';
import { SFC_EXTENSIONS } from './polyglot';

const NOT_NAMES = new Set(['if', 'for', 'while', 'switch', 'catch', 'return', 'function', 'else', 'foreach', 'when', 'match']);

const FUNCTION_HEADERS: readonly RegExp[] = [
  /\b(?:function\*?|def|fn|fun|func(?:\s*\([^)]*\))?)\s+([A-Za-z_]\w*)/,
  /\b(?:const|let)\s+([A-Za-z_]\w*)\s*(?::[^=]+)?=\s*(?:async\s*)?(?:\([^)]*\)?|[A-Za-z_]\w*)\s*(?::[^=]+)?(?:=>|$)/,
  /^\s*(?:[\w<>[\],]+\s+)*([A-Za-z_]\w*)\s*\([^;]*(?:\)\s*(?::[^;={]+)?\{|\(\s*$)/,
];

export function functionName(line: string): string | null {
  for (const header of FUNCTION_HEADERS) {
    const name = header.exec(line)?.[1];
    if (name && !NOT_NAMES.has(name)) return name;
  }
  return null;
}

export const indentOf = (line: string): number => line.length - line.trimStart().length;

/** A line at the header's own indent that still belongs to it: `)`, `{`, or the end of an object parameter (`}: {`, `}) {`). */
const CONTINUES_HEADER = /^\s*(?:[){]|\}\s*[):].*(?:\{|=>)\s*$)/;

/** A body runs while lines stay indented past its header; a wrapped signature or opening brace does not end it. */
function bodyEnd(lines: readonly string[], start: number): number {
  const indent = indentOf(lines[start] ?? '');
  let end = start + 1;
  for (; end < lines.length; end += 1) {
    const line = lines[end] ?? '';
    if (line.trim() && indentOf(line) <= indent && !CONTINUES_HEADER.test(line)) break;
  }
  return end;
}

export const bodyFrom = (lines: readonly string[], start: number): string =>
  lines.slice(start, bodyEnd(lines, start)).join('\n');

/** Past the quote closing the one at `at`, or just past `at` when its line never closes it (prose, not a string). */
function skipQuote(code: string, at: number): number {
  for (let i = at + 1; i < code.length && code[i] !== '\n'; i += 1) {
    if (code[i] === '\\') i += 1;
    else if (code[i] === code[at]) return i + 1;
  }
  return at + 1;
}

/** The index of the `}` closing the `{` at `open`, or the end of the code. */
export function closingBrace(code: string, open: number): number {
  let depth = 0;
  for (let i = open; i < code.length; i += 1) {
    const ch = code[i];
    if (ch === '"' || ch === '\'') i = skipQuote(code, i) - 1;
    else if (ch === '{') depth += 1;
    else if (ch === '}' && (depth -= 1) === 0) return i;
  }
  return code.length;
}

/** How many levels a character opens (1) or closes (-1); `<` only where it hugs a name, as a type argument does. */
function nesting(code: string, i: number, angles: number): { readonly depth: number; readonly angle: number } {
  const ch = code[i] ?? '';
  if ('([{'.includes(ch)) return { depth: 1, angle: 0 };
  if (')]}'.includes(ch)) return { depth: -1, angle: 0 };
  if (ch === '<' && /\w/.test(code[i - 1] ?? '')) return { depth: 0, angle: 1 };
  return { depth: 0, angle: ch === '>' && angles > 0 && !/[=-]/.test(code[i - 1] ?? '') ? -1 : 0 };
}

/** An object type in a return annotation is followed by more type or by the body; the body itself is not. */
const isTypeBrace = (code: string, end: number): boolean => /^\s*[{|&[]/.test(code.slice(end + 1, end + 40));

/** `name = ...`, so an arrow starts the body rather than the first brace after the parameters. */
const isAssigned = (afterName: string): boolean => /^\s*(?::[^=\n]+)?=(?!>)/.test(afterName);

/** The positions outside every bracket, and whether a bracketed group (the parameters) has closed by then. */
function* topLevel(code: string, from: number): Generator<{ readonly at: number; readonly closed: boolean }> {
  let depth = 0;
  let angles = 0;
  let closed = false;
  for (let at = from; at < code.length; at += 1) {
    if (depth === 0 && angles === 0) yield { at, closed };
    const step = nesting(code, at, angles);
    depth += step.depth;
    angles += step.angle;
    closed ||= step.depth < 0 && depth === 0;
  }
}

/** Where the named function's own body begins, past its parameters and return type; null without one. */
function bodyStart(code: string, name: string): number | null {
  // In `const Row = memo(function Row() {`, the function is the second `Row`, not the variable.
  const header = code.slice(0, (code.indexOf('\n') + 1) || code.length);
  const declared = new RegExp(`\\bfunction\\b\\s*\\*?\\s*${name}\\b`).exec(header);
  const from = declared ? declared.index + declared[0].length : code.indexOf(name) + name.length;
  const arrow = !declared && isAssigned(code.slice(from, from + 200));
  for (const { at, closed } of topLevel(code, from)) {
    if (arrow && code.startsWith('=>', at)) return at + 2;
    if (!arrow && closed && code[at] === '{' && !isTypeBrace(code, closingBrace(code, at))) return at + 1;
  }
  return null;
}

const CONTINUES_AFTER = /[?:&|+\-*/=.(]$/;
const CONTINUES_BEFORE = /^\s*[?:&|+\-*/.]/;

/** A newline ends an expression unless an operator carries it across. */
const endsAtNewline = (code: string, i: number, last: string): boolean =>
  code[i] === '\n' && last !== '' && !CONTINUES_AFTER.test(last) && !CONTINUES_BEFORE.test(code.slice(i, i + 80));

/** Where the expression body of an arrow starting at `from` ends. */
function expressionEnd(code: string, from: number): number {
  let depth = 0;
  let last = '';
  for (let i = from; i < code.length; i += 1) {
    const ch = code[i] ?? '';
    if (depth === 0 && (')]},;'.includes(ch) || endsAtNewline(code, i, last))) return i;
    if ('([{'.includes(ch)) depth += 1;
    else if (')]}'.includes(ch)) depth -= 1;
    if (ch.trim()) last = ch;
  }
  return code.length;
}

/** Arrows, `function` expressions and method shorthand. */
const JS_NESTED = /=>\s*\{?|\bfunction\b[^{;]*\{|\b(?!(?:if|for|while|switch|catch|await|with|function)\b)[A-Za-z_$][\w$]*\s*\((?:[^()]|\([^()]*\))*\)\s*(?::\s*[\w$][\w$.<>[\]| ]*)?\{/g;
/** Only where the marker cannot also be a match arm, as `=>` is in Rust, Scala and C#. */
const NESTED_FUNCTIONS: Readonly<Record<string, RegExp>> = {
  ...Object.fromEntries([...JS_EXTENSIONS, ...SFC_EXTENSIONS].map((ext) => [ext, JS_NESTED])),
  '.go': /\bfunc\b[^{\n]*\{/g,
  '.php': /\bfunction\b[^{;]*\{/g,
};

function withoutNestedDefs(body: string): string {
  const lines = body.split('\n');
  const own = [lines[0] ?? ''];
  for (let i = 1; i < lines.length; i += 1) {
    if (/^\s*(?:async\s+)?def\s/.test(lines[i] ?? '')) i = bodyEnd(lines, i) - 1;
    else own.push(lines[i] ?? '');
  }
  return own.join('\n');
}

/** A function's body without the closures and callbacks inside it, which are functions of their own. */
export function ownCode(body: string, name: string, ext: string): string {
  if (ext === '.py') return withoutNestedDefs(body);
  const nested = NESTED_FUNCTIONS[ext];
  const start = nested ? bodyStart(body, name) : null;
  if (!nested || start === null) return body;
  let out = '';
  let kept = 0;
  const opener = new RegExp(nested);
  opener.lastIndex = start;
  for (let match = opener.exec(body); match; match = opener.exec(body)) {
    const after = match.index + match[0].length;
    out += body.slice(kept, after);
    kept = match[0].endsWith('{') ? closingBrace(body, after - 1) + 1 : expressionEnd(body, after);
    opener.lastIndex = kept;
  }
  return out + body.slice(kept);
}
