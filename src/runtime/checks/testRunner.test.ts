import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';

const ROOT = path.resolve(__dirname, '..', '..', '..');

const testFiles = (dir: string): string[] =>
  fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      return entry.name === 'node_modules' ? [] : testFiles(full);
    }
    return /\.test\.tsx?$/.test(entry.name) ? [full] : [];
  });

suite('The test runner', () => {
  test('no test file uses node:test, whose results the mocha runner never counts', () => {
    const offenders = ['src', 'webview']
      .flatMap((dir) => testFiles(path.join(ROOT, dir)))
      .filter((file) => /from\s+['"]node:test['"]|require\(\s*['"]node:test['"]\s*\)/.test(fs.readFileSync(file, 'utf8')))
      .map((file) => path.relative(ROOT, file));
    assert.deepEqual(offenders, []);
  });
});
