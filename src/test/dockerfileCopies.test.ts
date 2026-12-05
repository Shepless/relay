import * as assert from 'assert';
import * as fs from 'node:fs';
import * as nodePath from 'node:path';

const root = nodePath.resolve(__dirname, '..', '..');
const norm = (p: string) => nodePath.posix.normalize(p.replace(/^\.\//, '')).replace(/\/$/, '');

/** Sources the builder stage copies into the image (the file or folder named by each COPY). */
function builderCopies(dockerfile: string): string[] {
  const start = dockerfile.indexOf('AS builder');
  const end = dockerfile.indexOf('\nFROM ', start);
  const stage = dockerfile.slice(start, end < 0 ? undefined : end);
  const sources: string[] = [];
  for (const line of stage.split('\n')) {
    const m = /^COPY\s+(.+)$/.exec(line.trim());
    if (!m || m[1].startsWith('--from')) {
      continue;
    }
    const parts = m[1].split(/\s+/).filter((p) => !p.startsWith('--'));
    sources.push(...parts.slice(0, -1).map(norm));
  }
  return sources;
}

suite('Dockerfile builder stage', () => {
  const dockerfile = fs.readFileSync(nodePath.join(root, 'Dockerfile'), 'utf8');
  const webpack = fs.readFileSync(nodePath.join(root, 'webpack.config.js'), 'utf8');
  const required = [...webpack.matchAll(/require\(\s*["'](\.\/[^"']+)["']\s*\)/g)].map((m) => norm(m[1]));
  const copies = builderCopies(dockerfile);

  test('webpack.config.js loads at least one local file', () => {
    assert.ok(required.includes('scripts/app-styles.cjs'), required.join(', '));
  });

  test('every local file webpack.config.js requires is copied before webpack runs', () => {
    for (const file of required) {
      const covered = copies.some((c) => c === file || c === '.' || file.startsWith(c + '/'));
      assert.ok(covered, `${file} is required by webpack.config.js but no builder COPY covers it`);
    }
  });
});
