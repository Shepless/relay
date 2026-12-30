// The architectural boundary rules Oxlint cannot express, walked over the TypeScript syntax tree of one source file.
// `fitness/gates.test.mjs` runs them against violating and valid fixtures and against every package source file.
import { dirname, posix } from 'node:path';
import ts from 'typescript';

const LEGACY_HOLD = new Set(['holdKind', 'holdCode', 'holdReason']);
const WEB_STATUS_PROPS = new Set(['hold', 'nextRetryAt']);
const SLICE_ONLY_STATES = new Set(['planned', 'active', 'completed']);
const ERROR_NAMES = new Set(['e', 'err', 'error', 'cause', 'caught', 'failure', 'reason']);
const COMPARISONS = new Set([ts.SyntaxKind.EqualsEqualsToken, ts.SyntaxKind.EqualsEqualsEqualsToken, ts.SyntaxKind.ExclamationEqualsToken, ts.SyntaxKind.ExclamationEqualsEqualsToken]);

const isTest = (path) => /\.test\.tsx?$/.test(path);
const unparen = (node) => (ts.isParenthesizedExpression(node) ? unparen(node.expression) : node);
const packageOf = (path) => /^packages\/([^/]+)\//.exec(path)?.[1] ?? null;
const screenEntry = (path) => /^packages\/web\/src\/screens\/([^/]+)/.exec(path)?.[1]?.replace(/\.[^.]+$/, '') ?? null;

/** Every module specifier a file imports, re-exports, requires or loads dynamically, with its node for the line number. */
function* moduleSpecifiers(sf) {
  const stack = [sf];
  while (stack.length > 0) {
    const node = stack.pop();
    const literal = (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) ? node.moduleSpecifier
      : ts.isCallExpression(node) && (node.expression.kind === ts.SyntaxKind.ImportKeyword || (ts.isIdentifier(node.expression) && node.expression.text === 'require')) ? node.arguments[0]
        : undefined;
    if (literal && ts.isStringLiteralLike(literal)) yield { text: literal.text, node };
    ts.forEachChild(node, (child) => {
      stack.push(child);
    });
  }
}

const propertyName = (node) => (ts.isPropertyAccessExpression(node) ? node.name.text
  : ts.isElementAccessExpression(node) && ts.isStringLiteralLike(node.argumentExpression) ? node.argumentExpression.text : null);

/** The rule name for a node in a package source file, or null. `rel` is the repo-relative posix path. */
function syntaxViolation(node, rel) {
  const web = rel.startsWith('packages/web/src/');
  const name = propertyName(node);
  if (name !== null && LEGACY_HOLD.has(name)) return 'legacy-hold-member';
  if (!web) return null;
  if (name !== null && WEB_STATUS_PROPS.has(name)) return 'web-slice-status';
  if (ts.isBindingElement(node) && ts.isObjectBindingPattern(node.parent) && !ts.isComputedPropertyName(node.propertyName ?? node.name)) {
    const key = node.propertyName ?? node.name;
    if (ts.isIdentifier(key) && WEB_STATUS_PROPS.has(key.text)) return 'web-slice-status';
  }
  if (ts.isBinaryExpression(node) && COMPARISONS.has(node.operatorToken.kind)) {
    const [state, literal] = ts.isStringLiteralLike(node.right) ? [node.left, node.right] : [node.right, node.left];
    if (ts.isStringLiteralLike(literal) && SLICE_ONLY_STATES.has(literal.text) && ts.isPropertyAccessExpression(state) && state.name.text === 'state') return 'web-slice-status';
  }
  if (isTest(rel) || rel.startsWith('packages/web/src/transport/')) return null;
  const isMessage = ts.isPropertyAccessExpression(node) && node.name.text === 'message';
  if (isMessage && ts.isIdentifier(node.expression) && ERROR_NAMES.has(node.expression.text)) return 'web-raw-error';
  if (isMessage && ts.isAsExpression(unparen(node.expression))) return 'web-raw-error';
  if (isMessage && ts.isConditionalExpression(node.parent) && node.parent.whenTrue === node) {
    const { condition } = node.parent;
    if (ts.isBinaryExpression(condition) && condition.operatorToken.kind === ts.SyntaxKind.InstanceOfKeyword && ts.isIdentifier(condition.right) && condition.right.text === 'Error') return 'web-raw-error';
  }
  if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === 'String') {
    const [arg] = node.arguments;
    if (arg && ts.isIdentifier(arg) && ERROR_NAMES.has(arg.text)) return 'web-raw-error';
  }
  return null;
}

/** Returns `line:rule` for each boundary violation in `code`, which sits at repo-relative posix path `rel`. */
export function boundaryViolations(rel, code) {
  const sf = ts.createSourceFile(rel, code, ts.ScriptTarget.Latest, true, rel.endsWith('x') ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
  const found = [];
  const report = (node, rule) => found.push(`${sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1}:${rule}`);
  const pkg = packageOf(rel);
  const entry = isTest(rel) ? null : screenEntry(rel);
  for (const { text, node } of moduleSpecifiers(sf)) {
    if (!text.startsWith('.')) continue;
    const target = posix.join(dirname(rel), text);
    if (pkg && target.startsWith('packages/') && packageOf(`${target}/`) !== pkg) report(node, 'cross-package-relative-import');
    const targetEntry = screenEntry(target);
    if (entry && targetEntry && targetEntry !== entry && !/\.test(\.[^.]+)?$/.test(target)) report(node, 'screen-imports-screen');
  }
  const visit = (node) => {
    const rule = syntaxViolation(node, rel);
    if (rule) report(node, rule);
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return found.sort((a, b) => Number.parseInt(a, 10) - Number.parseInt(b, 10));
}

const EXTENSIONS = ['', '.ts', '.tsx', '.mts', '.js', '.mjs', '/index.ts', '/index.tsx'];

/**
 * Files that sit on an import cycle of any length, through runtime and `import type` edges alike (Oxlint's cycle rule
 * skips type-only edges). `sources` maps repo-relative posix paths to code; only relative specifiers are followed.
 */
export function importCycleFiles(sources) {
  const edges = new Map();
  for (const [path, code] of sources) {
    const next = new Set();
    // the scanner alone (no syntax tree) lists static, type-only, re-export, require and dynamic specifiers
    for (const { fileName } of ts.preProcessFile(code, true, true).importedFiles) {
      if (!fileName.startsWith('.')) continue;
      const base = posix.join(dirname(path), fileName.replace(/\.[cm]?jsx?$/, ''));
      const hit = EXTENSIONS.map((ext) => base + ext).find((candidate) => sources.has(candidate));
      if (hit) next.add(hit);
    }
    edges.set(path, [...next]);
  }
  // Tarjan's strongly connected components: a component of two or more files (or a self-import) is a cycle.
  const index = new Map();
  const low = new Map();
  const onStack = new Set();
  const stack = [];
  const cyclic = [];
  let counter = 0;
  const connect = (start) => {
    const work = [[start, 0]];
    index.set(start, counter);
    low.set(start, counter++);
    stack.push(start);
    onStack.add(start);
    while (work.length > 0) {
      const frame = work[work.length - 1];
      const [node, cursor] = frame;
      const targets = edges.get(node);
      if (cursor < targets.length) {
        frame[1]++;
        const to = targets[cursor];
        if (!index.has(to)) {
          index.set(to, counter);
          low.set(to, counter++);
          stack.push(to);
          onStack.add(to);
          work.push([to, 0]);
        } else if (onStack.has(to)) low.set(node, Math.min(low.get(node), index.get(to)));
        continue;
      }
      work.pop();
      if (work.length > 0) {
        const parent = work[work.length - 1][0];
        low.set(parent, Math.min(low.get(parent), low.get(node)));
      }
      if (low.get(node) === index.get(node)) {
        const component = [];
        let member;
        do {
          member = stack.pop();
          onStack.delete(member);
          component.push(member);
        } while (member !== node);
        if (component.length > 1 || edges.get(node).includes(node)) cyclic.push(...component);
      }
    }
  };
  for (const path of edges.keys()) if (!index.has(path)) connect(path);
  return cyclic.sort();
}
