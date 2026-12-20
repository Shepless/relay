// node --test fitness/web-bundle.test.mjs: proves @relay-v3/contract stays tree-shakeable and, once `dist/web` is built
// (phase 1 of the full check), that eager web chunks split out react/ui/markdown vendors without backend tool schemas.
import assert from 'node:assert/strict';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const WEB_DIST = join(ROOT, 'dist', 'web');
const INDEX_HTML = join(WEB_DIST, 'index.html');
const ENTRY_MAX_BYTES = 700_000;
const TOOL_SCHEMA_MARKER = 'Environment variables it is started with';

test('packages/contract declares sideEffects: false so unused backend modules tree-shake', () => {
  const pkg = JSON.parse(readFileSync(join(ROOT, 'packages', 'contract', 'package.json'), 'utf8'));
  assert.equal(pkg.sideEffects, false);
});

test('built web bundle splits eager vendor chunks under 700 KB and drops tool-schemas', (t) => {
  if (!existsSync(INDEX_HTML)) {
    t.skip('dist/web/index.html is not built in this run (full check builds it in phase 1)');
    return;
  }
  const html = readFileSync(INDEX_HTML, 'utf8');
  const entryMatch = html.match(/<script[^>]+type="module"[^>]+src="\/(assets\/[^"]+\.js)"/);
  assert.ok(entryMatch, 'expected a module entry script in dist/web/index.html');
  const entryPath = entryMatch[1];
  const preloads = [...html.matchAll(/<link[^>]+rel="modulepreload"[^>]+href="\/(assets\/[^"]+\.js)"/g)].map((m) => m[1]);

  const entryBytes = statSync(join(WEB_DIST, entryPath)).size;
  assert.ok(entryBytes < ENTRY_MAX_BYTES, `entry chunk ${entryPath} is ${entryBytes} B (limit ${ENTRY_MAX_BYTES} B)`);

  for (const vendor of ['react', 'ui', 'markdown']) {
    assert.ok(
      preloads.some((file) => new RegExp(`^assets/${vendor}-[^/]+\\.js$`).test(file)),
      `expected eager modulepreload for vendor chunk "${vendor}" (found: ${preloads.join(', ')})`,
    );
  }

  const eager = [entryPath, ...preloads];
  for (const file of eager) {
    assert.doesNotMatch(file, /mermaid|shiki|pdf|xterm|xyflow/i, `lazy library chunk leaked into eager load: ${file}`);
    const code = readFileSync(join(WEB_DIST, file), 'utf8');
    assert.equal(code.includes(TOOL_SCHEMA_MARKER), false, `tool-schemas.ts marker found in eager chunk ${file}`);
  }
});
