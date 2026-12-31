import { execFileSync } from 'node:child_process';
import { mkdirSync, renameSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { BroadcastChannel } from 'node:worker_threads';
import { build } from 'esbuild';
import { expect, test, vi } from 'vitest';
import { treePages } from '../git/blobs';
import { commit, sh, tempRepo } from '../git/fixture';
import { offlineGit } from '../git/git';
import { scanInventory } from './inventory';

test('pinned manifests, forward declarations, source gaps, docs and first-parent touches survive checkout changes', async ({ onTestFinished }) => {
  const { root, repo, cleanup } = tempRepo();
  onTestFinished(cleanup);
  const outfile = join(root, 'scan.mjs');
  await build({ entryPoints: ['packages/engine/src/architecture/scan-worker.ts'], outfile, bundle: true, platform: 'node', format: 'esm' });
  // One fast import keeps the 500-commit boundary test cheap. The side
  // branch is a second parent, so its independent edit must never be counted.
  const history = Array.from({ length: 501 }, (_, i) =>
    'commit refs/heads/long\ncommitter Test <test@example.invalid> ' + (1700000000 + i) +
    ' +0000\ndata 1\nx\nM 100644 inline counter\ndata 3\n' + String(i).padStart(3, '0') + '\n\n').join('');
  execFileSync('git', ['fast-import', '--quiet'], { cwd: repo, input: history, timeout: 10000 });
  sh(repo, 'checkout', '-q', 'long');
  sh(repo, 'merge', '--allow-unrelated-histories', '-q', '--no-edit', 'main');
  symlinkSync('src/lib.ts', join(repo, 'link'));
  commit(repo, {
    'base.json': '{"compilerOptions":{"paths":{"@/*":["src/*"]}}}', 'tsconfig.json': '{"extends":"./base.json"}',
    'src/lib.ts': 'export const one = 1;', 'src/main.ts': 'import "@/lib"; import "@/lib";',
    'a.cs': 'using Later;', 'z.cs': 'namespace Later {}', 'other': 'require("./src/lib.ts")',
    'bin': 'a\0b', '.relay/secret': 'fetch()', 'helper.ts': '', 'docs/local.ts': '', 'local.ts': '',
    'big.ts': ' '.repeat(65531) + 'import "./src/lib";\n' + '// 📘 fetch()\n'.repeat(150000) + 'fetch()',
    ...Object.fromEntries(Array.from({ length: 31 }, (_, i) => ['bulk/' + i, ''])),
  });
  const pin = commit(repo, { 'src/lib.ts': 'export const one = 2;', 'newline\nfile': 'ok' });
  writeFileSync(join(repo, 'base.json'), '{}');
  writeFileSync(join(repo, 'src/main.ts'), 'fetch()');
  writeFileSync(join(repo, 'missing.h'), '');
  mkdirSync(join(root, 'docs'));
  const doc = join(root, 'docs/guide.md');
  writeFileSync(doc, '[source](src/main.ts) \x60src/lib.ts:2\x60 [gone](missing.h)\nSee src/lib.ts#L1. [escape](../../bad) https://example.org/no/file\n[helper](./helper.ts) [local](./local.ts)');
  const input = { repo, pin, signal: AbortSignal.timeout(10000), workerUrl: pathToFileURL(outfile), owners: null, recordsDir: root };
  const result = await scanInventory(input);
  onTestFinished(result.close);
  const file = (path: string) => result.files.get(path)!;
  expect([...file('src/main.ts').sites].map(s => s.targetPath)).toEqual(['src/lib.ts', 'src/lib.ts']);
  expect([...file('a.cs').sites][0]?.targetPath).toBe('z.cs');
  expect([...file('other').sites]).toMatchObject([{ syntax: 'generic', targetPath: 'src/lib.ts' }]);
  expect(['link', 'bin', '.relay/secret', 'big.ts'].map(p => file(p).syntax)).toEqual(['link', 'binary', 'reserved', 'known']);
  expect(result.gaps).toEqual([]);
  expect([...file('big.ts').sites]).toMatchObject([{ targetPath: 'src/lib.ts', start: { line: 1, column: 65540 } }]);
  expect([...file('big.ts').operations].at(-1)).toMatchObject({ name: 'fetch', line: 150002,
    start: 65531 + 'import "./src/lib";\n'.length + '// 📘 fetch()\n'.length * 150000, verified: true });
  expect(result.docs?.links.map(l => l.status)).toEqual(['current', 'invalid_range', 'missing', 'current', 'unsafe', 'missing', 'current']);
  expect(result.history).toMatchObject({ complete: true, commits: 500 });
  expect(result.history.edits.get('counter')).toBe(497);
  expect(result.history.edits.get('shared.txt')).toBe(1);
  expect(result.history.edits.get('src/lib.ts')).toBe(2);
  expect([...result.history.pairs]).toEqual([['newline\nfile\0src/lib.ts', 1]]);
});

test('abort terminates an unresponsive worker without waiting for a reply', async ({ onTestFinished }) => {
  const { repo, cleanup } = tempRepo();
  onTestFinished(cleanup);
  const pin = commit(repo, { 'index.js': 'go()' });
  const controller = new AbortController();
  const channel = new BroadcastChannel(pin);
  onTestFinished(() => channel.close());
  channel.onmessage = () => controller.abort();
  const workerUrl = new URL('data:text/javascript,import {parentPort,BroadcastChannel} from "node:worker_threads";' +
    'parentPort.on("message",()=>new BroadcastChannel("' + pin + '").postMessage("ready"))');
  const scan = scanInventory({ repo, pin, signal: controller.signal, owners: [], workerUrl });
  await expect(scan).rejects.toThrow(/abort/i);
});

test('a missing object blocks inventory even when the checkout still contains the file', async ({ onTestFinished }) => {
  const { root, repo, cleanup } = tempRepo();
  onTestFinished(cleanup);
  const pin = commit(repo, { 'still-here.ts': 'export const present = true;' });
  const oid = sh(repo, 'rev-parse', pin + ':still-here.ts');
  renameSync(join(repo, '.git/objects', oid.slice(0, 2), oid.slice(2)), join(root, 'missing'));
  await expect(scanInventory({ repo, pin, signal: AbortSignal.timeout(5000), owners: null }))
    .rejects.toThrow(/complete pinned Git tree/);
});

test('a checkpoint resumes a flat listing beyond 64 MiB without buffering the listing', async ({ onTestFinished }) => {
  const { repo, cleanup } = tempRepo();
  onTestFinished(cleanup);
  const oid = sh(repo, 'rev-parse', 'HEAD:shared.txt');
  const row = '100644 blob ' + oid + '\t' + 'a'.repeat(2048);
  const tree = execFileSync('git', ['mktree'], { cwd: repo, encoding: 'utf8',
    input: Array.from({ length: 32768 }, (_, i) => row + String(i).padStart(5, '0') + '\n').join('') }).trim();
  const pin = sh(repo, 'commit-tree', tree, '-m', 'flat');
  const signal = AbortSignal.timeout(10000);
  let resume = { pin, count: 0 };
  for await (const { cursor } of treePages(repo, pin, signal)) {
    resume = cursor;
    break;
  }
  expect(resume.count).toBeGreaterThan(0);
  let count = resume.count;
  for await (const { entries } of treePages(repo, pin, signal, resume)) {
    expect(entries[0]!.path.slice(-5)).toBe(String(count).padStart(5, '0'));
    count += entries.length;
  }
  expect(count).toBe(32768);
});

test('wide first-parent changes and deferred sites survive many worker pages', async ({ onTestFinished }) => {
  const { root, repo, cleanup } = tempRepo();
  onTestFinished(cleanup);
  const outfile = join(root, 'scan.mjs');
  await build({ entryPoints: ['packages/engine/src/architecture/scan-worker.ts'], outfile, bundle: true, platform: 'node', format: 'esm' });
  const files = Array.from({ length: 1300 }, (_, i) =>
    'M 100644 inline wide/' + 'x'.repeat(200) + i + '\ndata 0\n\n').join('');
  const log = Array.from({ length: 32 }, (_, i) =>
    'commit refs/heads/wide\ncommitter Test <test@example.invalid> ' + (1700000000 + i) +
    ' +0000\ndata 1\nx\n' + (i ? '' : files) + 'M 100644 inline wide/counter\ndata 2\n' + String(i).padStart(2, '0') + '\n\n').join('');
  execFileSync('git', ['fast-import', '--quiet'], { cwd: repo, input: log, timeout: 10000 });
  sh(repo, 'checkout', '-q', 'wide');
  const pin = commit(repo, {
    'a.cs': 'using Later;\n'.repeat(24000), 'z.cs': 'namespace Later {}',
    'comment.ts': '/*' + 'fetch();'.repeat(40000) + '*/fetch()',
    ...Object.fromEntries(Array.from({ length: 24 }, (_, i) =>
      ['part' + i + '/package.json', ' '.repeat(140000) + JSON.stringify({ name: 'part' + i })])),
  });
  const signal = AbortSignal.timeout(10000);
  const pages = treePages(repo, pin, signal);
  const first = await pages.next();
  if (first.done) throw new Error('Expected a first tree page');
  await pages.return(undefined);
  let saved = first.value.cursor.count;
  const result = await scanInventory({ repo, pin, owners: [], signal, workerUrl: pathToFileURL(outfile),
    progress: {
      async *read() { yield first.value; },
      async append(page) {
        expect(page.cursor.count).toBe(saved + page.entries.length);
        saved = page.cursor.count;
      },
    },
  });
  onTestFinished(result.close);
  expect(saved).toBe(result.files.size);
  expect(result.history).toMatchObject({ complete: true, reason: null, commits: 33 });
  expect(result.history.edits.get('wide/counter')).toBe(32);
  expect([...result.files.get('comment.ts')!.operations]).toMatchObject([{ name: 'fetch', start: 320004 }]);
  expect(result.parts.get('part23')?.packageName).toBe('part23');
  const sites = result.files.get('a.cs')!.sites;
  expect(sites.length).toBe(24000);
  expect(sites.some(s => s.targetPath !== 'z.cs')).toBe(false);
  for (const page of sites.pages()) expect(page.length).toBeLessThanOrEqual(256);
});

test('large files keep references and bindings across windows and share Git reads', async ({ onTestFinished }) => {
  const { root, repo, cleanup } = tempRepo();
  onTestFinished(cleanup);
  const outfile = join(root, 'scan.mjs');
  await build({ entryPoints: ['packages/engine/src/architecture/scan-worker.ts'], outfile, bundle: true, platform: 'node', format: 'esm' });
  // Fill just past one window, then repeat the statement so that every possible
  // cut position for a newline falls inside at least one copy.
  const fill = (line: string, bytes: number) => line.repeat(Math.ceil(bytes / line.length));
  const names = Array.from({ length: 40 }, (_, i) => '  name' + i + ',\n').join('');
  const multiline = 'import {\n' + names + '}\n  from\n  "./lib"\n';
  const go = 'package main\nimport n "example.org/p/net"\n';
  const prose = "<p>Don't stop</p>\n";
  const pin = commit(repo, {
    'lib.ts': 'export const one = 1;',
    'multi.ts': fill(multiline, 300_000),
    'page.vue': '<template>\n' + fill(prose, 90_000) + '</template>\n<script setup lang="ts">\nimport {\n one\n} from "./lib";\n'
      + fill('work(one);\n', 200_000) + 'import "./lib";\n</script>\n<style>\n' + fill('a { color: red }\n', 90_000) + '</style>\n',
    'late.astro': '---\n' + fill('work();\n', 150_000) + 'import "./lib";\n---\n' + fill(prose, 90_000),
    'go.mod': 'module example.org/p', 'net/a.go': 'package net',
    'late.go': go + fill('// note\nvar x = 1\n', 200_000) + 'func run() { n.Send() }\n',
    'shadow.go': go + 'func run() { n.Send() }\n' + fill('var x = 1\n', 200_000) + 'func other(n T) {}\n',
    'late.ts': 'import * as store from "storage";\n' + fill('const x = 1;\n', 200_000) + 'store.save(1);',
    'guard.py': 'from typing import TYPE_CHECKING\n' + fill('x = 1\n', 65_500) + 'if TYPE_CHECKING:\n' + fill('    import guard\n', 100_000),
    'native.c': fill('int\nread(int fd);\n', 200_000),
    'huge.ts': 'const x = [\n' + fill('1,\n', 3_000_000) + '];\nimport "./lib";\n',
    ...Object.fromEntries(Array.from({ length: 200 }, (_, i) => ['assets/' + i, i + '\0'.repeat(140_000)])),
  });
  const reads = [vi.spyOn(offlineGit, 'objects'), vi.spyOn(offlineGit, 'batch')];
  onTestFinished(() => reads.forEach(spy => spy.mockRestore()));
  const result = await scanInventory({ repo, pin, signal: AbortSignal.timeout(20000), workerUrl: pathToFileURL(outfile),
    owners: [{ id: 'read', job: 'Read', paths: ['owned/'], protectedPatterns: ['read('], pureRoots: [] }] });
  onTestFinished(result.close);
  expect(reads[0]!.mock.calls).toHaveLength(1);
  expect(reads[1]!.mock.calls.length).toBeLessThan(6);
  const file = (path: string) => result.files.get(path)!;
  const sites = [...file('multi.ts').sites];
  expect(sites).toHaveLength(Math.ceil(300_000 / multiline.length));
  expect(sites.every(site => site.targetPath === 'lib.ts' && site.start.column === 4)).toBe(true);
  expect(sites.at(-1)!.end.line).toBe(sites.length * 44);
  expect(Array.from(file('page.vue').sites, s => s.targetPath)).toEqual(['lib.ts', 'lib.ts']);
  expect(Array.from(file('late.astro').sites, s => s.targetPath)).toEqual(['lib.ts']);
  const last = (path: string) => [...file(path).operations].filter(op => op.operation === 'call').at(-1);
  expect(last('late.go')).toMatchObject({ name: 'n.Send', verified: true, binding: 'net/a.go', targetSite: [...file('late.go').sites][0]!.siteId });
  expect(last('late.ts')).toMatchObject({ name: 'store.save', binding: 'storage' });
  expect(last('shadow.go')).toMatchObject({ name: 'n.Send', targetSite: null, binding: null });
  expect(Array.from(file('guard.py').sites).filter(s => s.literal === 'guard').every(s => s.typeOnly)).toBe(true);
  expect(file('native.c').operations.some(op => op.verified)).toBe(false);
  expect(file('assets/0').syntax).toBe('binary');
  // A statement larger than any window is disclosed and never blocks the rest.
  expect(result.gaps.map(f => f.path)).toEqual(['huge.ts']);
  expect([...file('huge.ts').sites].at(-1)?.targetPath).toBe('lib.ts');
}, 30000);
