// node --test relay-v3/fitness/: every RPC in `RPC_CATALOG` and every view a `ViewSub` can name has a runtime handler in the
// server or the engine, so a procedure or view nobody serves (a phantom the web app would call into the void) cannot return.
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import ts from 'typescript';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

/** The contract as it runs: bundled in memory, so the catalog and view schemas are read from the source of truth. */
async function loadContract() {
  const { outputFiles } = await build({
    absWorkingDir: ROOT,
    entryPoints: ['packages/contract/src/index.ts'],
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node22',
    write: false,
    outfile: 'contract.mjs',
    logLevel: 'silent',
  });
  return import(`data:text/javascript;base64,${Buffer.from(outputFiles[0].text).toString('base64')}`);
}

/** The runtime sources of a package: no tests and no test fixtures. */
function runtimeSources(directory) {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) return runtimeSources(path);
    return /\.ts$/.test(entry.name) && !/\.test\.ts$|^fixture\.ts$/.test(entry.name) ? [path] : [];
  });
}

/**
 * What the server's and engine's runtime code names as a handler: the keys of object literals (an RPC handler map, a
 * view's reader or source), and the strings of `case` labels and `as const` lists (a served-view list). Never a bare string
 * elsewhere, so a name merely mentioned in a type or a value does not count as served.
 */
function handlerNames() {
  const keys = new Set();
  const labels = new Set();
  for (const file of ['server', 'engine'].flatMap((pkg) => runtimeSources(join(ROOT, 'packages', pkg, 'src')))) {
    const source = ts.createSourceFile(file, readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true);
    const visit = (node) => {
      const named = (ts.isPropertyAssignment(node) || ts.isMethodDeclaration(node) || ts.isShorthandPropertyAssignment(node)) && ts.isObjectLiteralExpression(node.parent);
      if (named && (ts.isIdentifier(node.name) || ts.isStringLiteralLike(node.name))) keys.add(node.name.text);
      if (ts.isCaseClause(node) && ts.isStringLiteralLike(node.expression)) labels.add(node.expression.text);
      if (ts.isArrayLiteralExpression(node) && ts.isAsExpression(node.parent)) for (const element of node.elements) if (ts.isStringLiteralLike(element)) labels.add(element.text);
      ts.forEachChild(node, visit);
    };
    visit(source);
  }
  return { keys, served: new Set([...keys, ...labels]) };
}

test('every RPC in the catalog and every view a subscription can name is served by the server or the engine', async () => {
  const { RPC_CATALOG, viewSub } = await loadContract();
  const { keys, served } = handlerNames();
  const views = viewSub.shape.view.options.map((option) => option.shape.name.literal);

  assert.ok(keys.has('roadmap.get') && served.has('plan') && !keys.has('git.view') && !served.has('git') && !served.has('health'), 'the scan should find the engine\'s own handler and view, and none of the retired ones');
  assert.deepEqual(Object.keys(RPC_CATALOG).filter((rpc) => !keys.has(rpc)), [], 'RPCs nothing serves');
  assert.deepEqual(views.filter((view) => !served.has(view)), [], 'views nothing serves');
});
