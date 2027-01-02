import { subsystemOwners } from '@relay-v3/contract';
import { OwnersStore } from '@relay-v3/storage';
import { spawn } from 'node:child_process';
import { renameSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, onTestFinished, test, vi } from 'vitest';
import { commit, copyEmptyGitRepo, sh, tempRepo } from '../_helpers/git';
import { testProject } from '../_helpers/pipeline';
import { draftOwners } from '../../src/guardrails/draft';
import { GUIDE_INDEX, readGuide } from '../../src/guardrails/guides';
import { lookupOwner, scanOutside } from '../../src/guardrails/lookup';
import { matchSource, type NamedOperation } from '../../src/guardrails/match';
import { OwnerService } from '../../src/guardrails/owners';
import { reconcileOwners } from '../../src/guardrails/reconcile';
import { spreadAcrossFolders } from '../../src/guardrails/sampling';

vi.mock('node:child_process', { spy: true });

describe('owners', () => {
test('owners-lookup-service seeds pinned per-rule counts and previews newly exposed uses before a path swap', async ({ onTestFinished }) => {
  const { repo, cleanup } = tempRepo();
  onTestFinished(cleanup);
  const db = testProject();
  onTestFinished(() => db.db.close());
  const store = new OwnersStore(db);
  const service = new OwnerService({ repoDir: repo, mainBranch: 'main' }, store);
  const row = { id: 'io', job: 'IO', paths: ['io/'], protectedPatterns: ['open(', 'close('], pureRoots: [] };
  const empty = commit(repo, { 'shared.txt': '', '.gitignore': 'ignored' });
  await expect(service.saveApproved({ base: empty, expectedRev: 0, rows: [row] })).rejects.toThrow(/committed code/);
  symlinkSync('io', join(repo, 'link'));
  const asset = 'io/asset.bin';
  const base = commit(repo, {
    'io/run': 'open(); open()', [asset]: '\0'.repeat(3 * 1024 * 1024),
    'io2/client.ts': 'open(); open() // close()', binary: 'close()\0',
    '.relay/setup.js': 'open()', 'relay-big.bin': 'x'.repeat(3 * 1024 * 1024),
    'io2/vendor.bin': '\0'.repeat(3 * 1024 * 1024),
  });
  writeFileSync(join(repo, 'io2/client.ts'), 'close()');
  const second = { ...row, id: 'other', job: 'Other', paths: ['io2/client.ts', asset], protectedPatterns: ['open('] };
  const bad = { base, expectedRev: 0, rows: [{ ...row, paths: ['io/', 'IO/', 'link/', 'io2/client.ts/'] }] };
  expect((await service.preview(bad)).missing).toMatchObject([{ path: 'IO/' }, { path: 'link/' }, { path: 'io2/client.ts/' }]);
  await expect(service.saveApproved(bad)).rejects.toThrow(/path/);
  const saved = await service.saveApproved({ base, expectedRev: 0, rows: [row, second] });
  expect(saved.rows.map(item => item.counts)).toEqual([
    [{ pattern: 'open(', current: 2, ceiling: 2 }, { pattern: 'close(', current: 0, ceiling: 0 }],
    [{ pattern: 'open(', current: 2, ceiling: 2 }],
  ]);
  await expect(service.preview({ base, expectedRev: 1, rows: [] })).resolves.toMatchObject({ rows: [] });
  const swap = { base, expectedRev: 1, rows: [{ ...row, paths: ['io2/', asset] }] };
  const preview = await service.preview(swap, { limit: 1 });
  expect(preview.impacted).toMatchObject({ total: 2, sites: [{ id: 'io', path: 'io/run', column: 1 }] });
  expect((await service.preview(swap, { cursor: preview.impacted.nextCursor! })).impacted.sites)
    .toEqual([{ id: 'io', path: 'io/run', line: 1, column: 9, pattern: 'open(' }]);
  commit(repo, { added: 'open()' });
  await expect(service.saveApproved(swap)).rejects.toThrow(/target changed/);
  expect(store.read()).toEqual(saved);
});

test('owner scans skip binaries, count past 2 MiB files and huge literals, and let other work run', async ({ onTestFinished }) => {
  const { repo, cleanup } = tempRepo();
  onTestFinished(cleanup);
  const row = { id: 'io', job: 'IO', paths: ['io/'], protectedPatterns: ['open('], pureRoots: [] };
  const base = commit(repo, {
    'io/run': '', 'vendor.bin': '\0'.repeat(3 * 1024 * 1024), 'big.ts': `// ${'filler '.repeat(140)}\n`.repeat(3_000) + 'open()',
  });
  for (const pin of [base, null]) {
    expect(await lookupOwner(repo, { rev: 1, rows: [row] }, 'io', { base: pin }))
      .toMatchObject({ total: 1, sites: [{ path: 'big.ts', line: 3_001, column: 1 }] });
  }

  // One literal too large to hold whole is read past, without reading its text as code.
  {
    const { repo, cleanup } = tempRepo();
    onTestFinished(cleanup);
    const row = { id: 'io', job: 'IO', paths: ['io/'], protectedPatterns: ['open('], pureRoots: [] };
    const body = 'open(x);'.repeat(9 * 128 * 1024);
    const base = commit(repo, {
      'io/run': '', 'double.js.map': `{"mappings":"${body}"}; open()`, 'single.js': `x = '${'A'.repeat(body.length)}'; open()`,
      'template.js': `x = \`\${a}${body}\`; open()\nopen()`,
    });
    // An unclosed single quote may be an apostrophe, so only the other two can hold text that looks like a call.
    const { sites } = await lookupOwner(repo, { rev: 1, rows: [row] }, 'io', { base });
    expect(sites.map(({ path, line, column }) => [path, line, column - (line === 1 ? body.length : 0)])).toEqual([
      ['double.js.map', 1, 18], ['single.js', 1, 9], ['template.js', 1, 13], ['template.js', 2, 1],
    ]);
  }

  // Other work runs between small files.
  {
    const { repo, cleanup } = tempRepo();
    onTestFinished(cleanup);
    const row = { id: 'io', job: 'IO', paths: ['io/'], protectedPatterns: ['open('], pureRoots: [] };
    const text = 'open();\n' + 'value();\n'.repeat(1_800);
    const base = commit(repo, { 'io/run': '', ...Object.fromEntries(Array.from({ length: 100 }, (_, i) => [`${i}.ts`, text])) });
    let turn = 0;
    let pending = setImmediate(function next() {
      turn++;
      pending = setImmediate(next);
    });
    onTestFinished(() => clearImmediate(pending));
    const perTurn = new Map<number, number>();
    await scanOutside(repo, base, [row], () => perTurn.set(turn, (perTurn.get(turn) ?? 0) + 1));
    expect([...perTurn.values()].reduce((sum, count) => sum + count)).toBe(100);
    // 16 KiB files, yielding every 64 KiB.
    expect(Math.max(...perTurn.values())).toBeLessThanOrEqual(8);
  }
});

});

describe('reconcile', () => {
const owner = { id: 'io', job: 'Storage', paths: ['db/'], protectedPatterns: ['open('], pureRoots: [] };
const observed = (count: number) => new Map([[owner.id, new Map([['open(', count]])]]);

function setup() {
  const { repo, cleanup } = tempRepo();
  onTestFinished(cleanup);
  const conn = testProject();
  onTestFinished(() => conn.db.close());
  const store = new OwnersStore(conn);
  const project = { repoDir: repo, mainBranch: 'main' };
  const base = commit(repo, { 'db/io': 'open()', 'db2/use': 'open(); open()' });
  const initial = store.saveApproved(0, base, [owner], observed(2));
  const reconcile = (scan: Parameters<typeof reconcileOwners>[2] = async () => { throw new Error('Unexpected rescan'); }) =>
    reconcileOwners(store, project, scan, new AbortController().signal);
  return { repo, conn, store, initial, reconcile };
}

test('debt-reconcile follows only the target, resumes after an interrupted catch-up and ignores test paths', async () => {
  const { repo, conn, store, initial, reconcile } = setup();
  sh(repo, 'checkout', '-qb', 'unmerged');
  const draft = commit(repo, { 'db2/use': '' });
  expect((await reconcile()).snapshot).toEqual(initial);
  sh(repo, 'checkout', '-q', 'main');
  const first = commit(repo, { 'db2/use': 'open()', 'db/io': 'open(); open()' });
  // A merge whose second parent was clean never lowered the target to zero.
  let parent = sh(repo, 'commit-tree', 'HEAD^{tree}', '-p', first, '-p', draft, '-m', 'merge');
  for (let i = 0; i < 14; i++) parent = sh(repo, 'commit-tree', 'HEAD^{tree}', '-p', parent, '-m', 'unchanged');
  sh(repo, 'update-ref', 'refs/heads/main', parent, first);
  commit(repo, { 'db2/use': '// open()' });
  const tip = commit(repo, { 'db2/use': 'open(); open(); open()' });

  const batch = await reconcile();
  expect(batch).toMatchObject({ pending: true,
    snapshot: { base: parent, rows: [{ counts: [{ current: 1, ceiling: 1 }] }] } });
  conn.db.exec(`CREATE TEMP TRIGGER interrupt BEFORE UPDATE OF owners_base ON project_settings
    BEGIN SELECT RAISE(ABORT, 'interrupted'); END`);
  await expect(reconcile()).rejects.toThrow('interrupted');
  expect(store.read()).toEqual(batch.snapshot);
  conn.db.exec('DROP TRIGGER interrupt');
  const recovered = await reconcile();
  expect(recovered).toMatchObject({ pending: false, gap: null,
    snapshot: { base: tip, rev: initial.rev, rows: [{ counts: [{ current: 3, ceiling: 0 }] }] } });
  expect(await reconcile()).toEqual(recovered);

  const lastVerified = commit(repo, { 'db2/use': 'open()' });
  symlinkSync(join(repo, 'shared.txt'), join(repo, 'absolute'));
  const external = commit(repo, { 'db2/use': 'open(); open()' });
  expect(await reconcile(async () => observed(2))).toMatchObject({
    pending: false, gap: { from: lastVerified, to: external },
    snapshot: { base: external, rows: [{ counts: [{ current: 2, ceiling: 0 }] }] },
  });
  expect((await reconcile()).gap).toBeNull();

  // Calls in tests, fixtures and reserved paths leave outside counts at zero.
  {
    const { repo, store, initial, reconcile } = setup();
    const paths = ['src/io.test.ts', 'fixtures/io.ts', '.relay/io.ts'];
    const files = (text: string) => Object.fromEntries(paths.map(path => [path, text]));
    const base = commit(repo, { 'db2/use': '', ...files('open()') });
    store.advance(initial.rev, initial.base!, base, observed(0));
    for (const text of ['', 'open()']) {
      const tip = commit(repo, files(text));
      expect((await reconcile()).snapshot).toMatchObject({
        base: tip, rows: [{ counts: [{ current: 0, ceiling: 0 }] }],
      });
    }
  }
});

test('a lost cursor forces a pinned rescan, and counts stay exact when one landing spans several chunks', async () => {
  const { repo, store, initial, reconcile } = setup();
  const cleaned = commit(repo, { 'db2/use': '' });
  await reconcile();
  sh(repo, 'checkout', '-q', '--detach', initial.base!);
  sh(repo, 'branch', '-f', 'main', initial.base!);
  await expect(reconcile(async () => {
    store.saveApproved(initial.rev, cleaned, [{ ...owner, job: 'Files' }], observed(0));
    return observed(2);
  })).rejects.toThrow(/Owners changed/);
  expect(store.read().base).toBe(cleaned);
  const result = await reconcile(async (target, rows) => {
    expect(target).toBe(initial.base);
    expect(rows[0]?.job).toBe('Files');
    return observed(2);
  });
  expect(result).toMatchObject({ pending: false, gap: { from: cleaned, to: initial.base },
    snapshot: { base: initial.base, rows: [{ counts: [{ current: 2, ceiling: 0 }] }] } });
  expect((await reconcile()).gap).toBeNull();

  // One landing spans several chunks and holds a large asset.
  {
    const { repo, reconcile } = setup();
    const filler = `// ${'filler '.repeat(140)}\n`.repeat(1_800);
    const files = Object.fromEntries(Array.from({ length: 3 }, (_, i) => [`src/${i}.ts`, `// ${i}\n${filler}`]));
    const tip = commit(repo, { ...files, 'asset.bin': '\0'.repeat(3 * 1024 * 1024), 'db2/use': 'open()' });
    expect(await reconcile()).toMatchObject({
      gap: null, snapshot: { base: tip, rows: [{ counts: [{ current: 1, ceiling: 1 }] }] },
    });
  }
});
});

describe('lookup', () => {
test('owners-lookup-service pages one live job, binds cursors, refuses escaped paths and honors global excludes', async ({ onTestFinished }) => {
  const { repo, root, cleanup } = tempRepo();
  onTestFinished(cleanup);
  const io = { id: 'io', job: 'IO', paths: ['io/'], protectedPatterns: ['open('], pureRoots: [] };
  const list = { rev: 1, rows: [io, { ...io, id: 'other', job: 'Other', paths: ['other/', 'io/asset.bin'], protectedPatterns: ['send('] }] };
  const base = commit(repo, {
    'io/asset.bin': '\0'.repeat(3 * 1024 * 1024),
    'io2/client.test.ts': 'open()', 'fixtures/client.ts': 'open()',
    'io/run': 'open()', 'io2/client.ts': 'send()', removed: 'open()', '.gitignore': 'ignored\n',
  });
  unlinkSync(join(repo, 'removed'));
  writeFileSync(join(repo, 'ignored'), 'open()');
  writeFileSync(join(repo, 'staged'), 'open()');
  sh(repo, 'add', 'staged');
  writeFileSync(join(repo, 'io2/client.ts'), 'send()\nopen(); open()');
  writeFileSync(join(repo, 'new file'), 'open()');
  writeFileSync(join(repo, 'relay.config.js'), 'open()'.repeat(512 * 1024));
  const first = await lookupOwner(repo, list, 'io', { limit: 2 });
  expect(first).toMatchObject({ paths: ['io/'], total: 4, sites: [
    { path: 'io2/client.ts', pattern: 'open(', line: 2, column: 1 },
    { path: 'io2/client.ts', pattern: 'open(', line: 2, column: 9 },
  ] });
  const cursor = first.nextCursor!;
  expect(await lookupOwner(repo, list, 'io', { cursor })).toMatchObject({
    snapshot: first.snapshot, total: 4, sites: [{ path: 'new file' }, { path: 'staged' }], nextCursor: null,
  });
  expect(await lookupOwner(repo, list, 'io', { base })).toMatchObject({ total: 1, sites: [{ path: 'removed' }] });
  await expect(lookupOwner(repo, list, 'other', { cursor })).rejects.toThrow(/Stale/);
  writeFileSync(join(repo, 'new file'), 'open(1)');
  await expect(lookupOwner(repo, list, 'io', { cursor })).rejects.toThrow(/Stale/);
  renameSync(join(repo, 'io2'), join(root, 'outside'));
  symlinkSync(join(root, 'outside'), join(repo, 'io2'));
  await expect(lookupOwner(repo, list, 'io')).rejects.toThrow(/Unsafe/);

  // Untracked matches respect the global excludes file.
  {
    const { repo, root, cleanup } = tempRepo();
    onTestFinished(cleanup);
    process.env.GIT_CONFIG_GLOBAL = join(root, 'gitconfig');
    const excludes = join(root, 'custom ignores');
    writeFileSync(excludes, 'ignored.ts\n');
    sh(repo, 'config', '--global', 'core.excludesFile', excludes);
    writeFileSync(join(repo, 'ignored.ts'), 'open()');
    writeFileSync(join(repo, 'visible.ts'), 'open()');
    const io = { id: 'io', job: 'IO', paths: ['io/'], protectedPatterns: ['open('], pureRoots: [] };
    expect(await lookupOwner(repo, { rev: 1, rows: [io] }, 'io')).toMatchObject({
      total: 1, sites: [{ path: 'visible.ts' }],
    });
  }
});
});

describe('match', () => {
test('matcher-accuracy keeps calls across line drift, exact pure patterns and literal module imports', () => {
  const scan = (text: string) => matchSource('tools/run', text, ['db.connect(', 'new DatabaseSync(']);
  const source = 'db.connect("a"); db.connect(new DatabaseSync(")"));';
  const before = scan(source);
  const shifted = scan('\r\n// db.connect()\r\n' + source);
  const spans = ({ tokens, occurrences }: typeof before) =>
    occurrences.map(({ start, end }) => tokens.slice(start, end).join(''));
  expect(spans(before)).toEqual(['db.connect("a")', 'db.connect(newDatabaseSync(")"))', 'newDatabaseSync(")")']);
  expect(spans(shifted)).toEqual(spans(before));
  expect(shifted.occurrences.map(({ line, column }) => [line, column])).toEqual([[3, 1], [3, 18], [3, 29]]);
  expect(spans(scan(source.replace('"a"', '"b"')))[0]).toBe('db.connect("b")');

  // Pure patterns use exact name segments and tell empty calls from quoted arguments.
  {
    const patterns = ['fetch(', 'io::read(', 'Date.now()', 'new Date()', 'Math.random()'];
    const result = matchSource('pure/test.unknown', [
      'function fetch() {} prefetch(); λfetch(); $fetch(); NotDate.now(); new Date("now"); Date(); Math.random(seed);',
      '"fetch()"; `Date.now()`; /* Math.random() */ # io::read()',
      'global.fetch(url); sys::io::read(file); clock.Date . now(/* empty */);',
      'new /* UTC */ global.Date(\n); Math.random();',
    ].join('\n'), patterns);
    expect(result.occurrences.map(hit => hit.pattern)).toEqual(patterns);
    const extra = matchSource('pure/script', [
      '`Date.now() \\${fetch()} ${{ stamp: Date.now(), text: "}" }.stamp} ${`${Math.random()}`}`',
      'class Clock { #stamp = Date.now(); async read(key: Key): Promise<Result<T>> { this.#stamp = Date.now(); } }',
      'class Store<T extends { id: string }, F = () => void> { #stamp = Date.now(); }',
      'const client = { open(signal, options = {}) { return fetch<Response>(url); } }; client.open();',
      'if fetch(url): pass',
      'db.query<Row<Item>>(sql); new DatabaseSync<T>(path); io::read::<T>(file);',
      "fn f<'a>(x: &str) { io::read(x); }",
      "const S: &'static str = \"x\"; io::read(S);",
      "'fetch()'; #fetch()",
      '#note: Date.now();',
      '#data = open(path)',
      'class Store:\n    #cache = open(path)\n    config = { #key = fetch(url)\n }',
    ].join('\n'), [...patterns, 'open(', 'read(', 'db.query(', 'new DatabaseSync(']);
    expect(extra.occurrences.map(hit => hit.pattern)).toEqual([
      'Date.now()', 'Math.random()', 'Date.now()', 'Date.now()', 'Date.now()', 'fetch(', 'open(', 'fetch(', 'db.query(', 'new DatabaseSync(',
      'read(', 'io::read(', 'read(', 'io::read(', 'read(', 'io::read(',
    ]);
    const fetch = result.occurrences[0]!;
    expect(result.tokens.slice(fetch.start, fetch.end)).toEqual(['global', '.', 'fetch', '(', 'url', ')']);
  }

  // Only literal module imports match, across import forms and module boundaries.
  {
    const scan = (source: string) => matchSource('pure/script', source, [
      'import fs', 'import node:fs', 'import @org/io', 'import pkg.io', 'import read', 'import os', 'import io',
      'import fmt', 'import net/http',
    ]);
    const result = scan([
      'import fs from "node:fs"; import "node:fs/promises"; require("node:fs" + suffix);',
      'import("@org/io"); require("fs"); from pkg.io import read',
      'import pkg.io.extra; import pkg.io; import fs-extra; export { read } from "node:fs"',
      'log("node:fs"); obj.require("fs"); // import "node:fs"',
      'import (\n "fmt"\n http "net/http"\n); import("fs" + suffix);',
    ].join('\n'));
    expect(result.occurrences.map(hit => hit.pattern)).toEqual([
      'import node:fs', 'import @org/io', 'import fs', 'import pkg.io', 'import pkg.io', 'import node:fs',
      'import fmt', 'import net/http',
    ]);
    const spans = (text: string) => {
      const { occurrences, tokens } = scan(text);
      return occurrences.map(({ start, end }) => tokens.slice(start, end).join(' '));
    };
    expect(spans('import os as system, io')).toEqual(['import os as system', 'io']);
    expect(spans('from pkg.io import read')).toEqual(['from pkg . io import read']);
    expect(spans('from pkg.io import write')).toEqual(['from pkg . io import write']);
  }
});

test('only real shim comments carry an expiry, and spans keep their original positions', () => {
  const { shims } = matchSource('src/x', [
    String.raw`"escaped \" // compat: 2028-02-29"; /* // legacy-shim: */`,
    'this.#stamp = Date.now(); // compat: remove by 2028-02-29',
    '// legacy-shim: 2027-02-29',
    '// compat: 2027-2-01',
    '// compat: 2027-02-01 or 2027-02-02',
    '// ordinary // compat:',
  ].join('\n'), []);
  expect(shims).toEqual([
    { line: 2, column: 27, marker: 'compat', expiresAt: Date.UTC(2028, 1, 29) },
    { line: 3, column: 1, marker: 'legacy-shim', expiresAt: null },
    { line: 4, column: 1, marker: 'compat', expiresAt: null },
    { line: 5, column: 1, marker: 'compat', expiresAt: null },
  ]);

  // Neutral spans keep UTF-16 positions and one operation per qualified call or import.
  {
    const source = '/*😀*/ io :: read(new Box(`a\r\n😀`)); // ignored()\r\n' +
      'import (\r\n http "net/http"\r\n "fmt"\r\n); require("fs"); io::read()';
    const operations: NamedOperation[] = [];
    const { tokens, positions, occurrences } = matchSource('script', source, [], op => operations.push(op));
    expect(occurrences).toEqual([]);
    expect(positions.map(({ offset, endOffset }) => source.slice(offset, endOffset))).toEqual(tokens);
    expect(positions[0]).toMatchObject({ line: 1, column: 8, endColumn: 10 });
    expect(positions[tokens.indexOf('`a\r\n😀`')]).toMatchObject({ line: 1, endLine: 2, endColumn: 4 });
    expect(operations.map(({ kind, name, start, end }) =>
      [kind, name, source.slice(positions[start]!.offset, positions[end - 1]!.endOffset)])).toEqual([
      ['call', 'io::read', 'io :: read(new Box(`a\r\n😀`))'],
      ['call', 'new Box', 'new Box(`a\r\n😀`)'],
      ['import', 'net/http', 'http "net/http"'],
      ['import', 'fmt', '"fmt"'],
      ['import', 'fs', 'require("fs")'],
      ['call', 'io::read', 'io::read()'],
    ]);
    const withRules: NamedOperation[] = [];
    const result = matchSource('script', source, ['read(', 'io::read(', 'require('], op => withRules.push(op));
    expect(withRules).toEqual(operations);
    expect(result.occurrences.map(hit => hit.pattern)).toEqual(['read(', 'io::read(', 'require(', 'read(', 'io::read(']);
  }
});
});

describe('guides', () => {
test('four-fixed-guides advertises only four short lookups and keeps their bodies on demand', () => {
  const names = ['testing', 'boundaries', 'performance', 'hygiene'];
  const lines = GUIDE_INDEX.split('\n');
  expect(lines.map(line => /^files_read action=guide name=(\w+) — .{1,60}$/.exec(line)?.[1])).toEqual(names);

  const bodies = names.map(readGuide);
  expect(new Set(bodies).size).toBe(names.length);
  for (const body of bodies) {
    for (const paragraph of body.split('\n')) expect(GUIDE_INDEX).not.toContain(paragraph.trim());
  }
  for (const name of ['', 'Testing', 'testing ', 'constructor', '../testing']) {
    expect(() => readGuide(name)).toThrow('Unknown practice guide');
  }
});
});

describe('sampling', () => {
test('sampling takes local files first, then siblings, without rescanning drained folders or overflowing on deep paths', () => {
  const paths = ['z/1', 'a/z/1', 'b', 'a/a/1', 'a/local', 'z/2', 'a/a/2', 'a', 'a/local2'];
  expect(spreadAcrossFolders(paths)).toEqual([
    'b', 'a/local', 'z/1', 'a', 'a/a/1', 'z/2', 'a/z/1', 'a/local2', 'a/a/2',
  ]);

  // One busy folder drains after thousands of singleton folders drop out.
  {
    const busy = Array.from({ length: 25_000 }, (_, i) => 'busy/' + i);
    const singletons = busy.map((_, i) => 'single' + i + '/file');
    const nested = singletons.map(path => 'busy/' + path);
    const paths = [...busy, ...singletons, ...nested];
    const visits = [0, 0];
    const result = spreadAcrossFolders(paths, depth => {
      visits[depth] = visits[depth]! + 1;
      if (visits[depth]! > paths.length) throw new Error(`Too many queue inspections at depth ${depth}`);
    });
    expect(visits).toEqual([paths.length, busy.length + nested.length]);
    expect(result).toEqual([busy[0], ...singletons.sort(), ...nested.sort(), ...busy.slice(1)]);
  }

  // Very deep shared prefixes do not consume the call stack.
  {
    const prefix = 'dir/'.repeat(20_000);
    const paths = [prefix + 'z/file', prefix + 'a/file', prefix + 'own'];
    expect(spreadAcrossFolders(paths)).toEqual(paths.toReversed());
  }
});
});

describe('draft', () => {
test('owner-draft-scanner tells deferral, unrecognized code and scan failure apart, and keeps subsystem hints', async ({ onTestFinished }) => {
  const { repo, root, cleanup } = tempRepo();
  onTestFinished(cleanup);
  const empty = join(root, 'empty');
  copyEmptyGitRepo(empty);
  const deferred = { hasCode: false, rows: [] };
  expect(await draftOwners(empty)).toEqual(deferred);
  writeFileSync(join(repo, 'image'), Buffer.from([255, 216, 255]));
  symlinkSync('README.md', join(repo, 'link'));
  commit(repo, {
    'src/pay.test.ts': 'new Bank()', 'fixtures/sample.py': 'client.send()',
    'vite.config.ts': 'defineConfig()', 'deploy/Dockerfile.dev': 'build()', 'docker-compose.yml': 'run()',
    ...Object.fromEntries(['html', 'css', 'scss', 'svg', 'json', 'yaml', 'toml', 'xml'].map(ext => ['app.' + ext, 'render()'])),
    'shared.txt': '', 'README.md': 'example()', '.gitignore': 'ignored()', binary: 'x\0image()',
    'relay.environment.json': '{}', '.relay/release.json': '{}', 'relay-settings.json': '{}',
    '.github/CODEOWNERS': '* @team', '.gitlab/issue_templates/bug.md': 'report()',
  });
  writeFileSync(join(repo, 'local'), 'untracked()');
  expect(await draftOwners(repo)).toEqual(deferred);
  commit(repo, { local: '', 'logic.unknown': 'value := 42' });
  expect(await draftOwners(repo)).toEqual({ hasCode: true, rows: [] });
  commit(repo, {
    'src/license.ts': 'new License(key)', '.github/actions/build/run.js': 'new Builder()',
    '.gitlab/scripts/readme.unknown': 'new Deployment()', 'src/changelog.xyz': 'new Changes()',
  });
  expect((await draftOwners(repo)).rows.flatMap(row => row.protectedPatterns).sort()).toEqual([
    'new Builder(', 'new Changes(', 'new Deployment(', 'new License(',
  ]);
  expect(await draftOwners(repo, '0'.repeat(40))).toMatchObject({ hasCode: null, rows: [], error: expect.any(String) });
  await expect(draftOwners(repo, 'HEAD', AbortSignal.abort())).rejects.toMatchObject({ name: 'AbortError' });

  // Ordinary calls and test imports count as code without crowding out subsystem hints.
  {
    const { repo, cleanup } = tempRepo();
    onTestFinished(cleanup);
    const noise = [
      'import "vitest"; import "jest"; import "node:test"; import pytest',
      'new Set(); new Map(); new WeakMap(); new WeakSet(); new Date(); new Error(); new RegExp(); new Promise(); new URL();',
      "new Intl.NumberFormat('en'); new Intl.DateTimeFormat('en');",
      'JSON.parse(); Object.keys(); Array.from(); Math.min(); Number.isFinite(); String.raw(); Boolean(); console.log();',
      'setTimeout(); clearTimeout(); setInterval(); clearInterval(); vi.fn(); jest.mock(); expect(); describe(); test(); it();',
      'beforeEach(); afterEach(); beforeAll(); afterAll();',
      'expect(value).toEqual(expected); expect(value).not.toBeNull(); vi.fn().mockReturnValue(42);',
      "import './local'; import '../shared'; import 'bun:test'; import 'node:test/reporters';",
      "value.trim(); name.startsWith('a'); SECTIONS.map(render); items.map(fn); helper(); new TypeError();",
    ].join('\n');
    commit(repo, { 'shared.txt': '', 'src/run.ts': noise });
    expect(await draftOwners(repo)).toEqual({ hasCode: true, rows: [] });
    const modules = ['node:sqlite', 'node:crypto', 'node:fs', 'node:child_process', 'path', 'payments'];
    commit(repo, {
      ...Object.fromEntries(modules.map((name, i) => [
        'src/' + i + '.ts', `new Client${i}(); import { run } from '${name}';`,
      ])),
      'src/run.ts': noise + '\nnew BillingClient()',
      'src/run.spec.ts': 'import "mock-client"',
    });
    expect((await draftOwners(repo)).rows.flatMap(row => row.protectedPatterns).sort()).toEqual(
      [...modules.map(name => 'import ' + name), 'new BillingClient('].sort(),
    );
  }
});

test('owner-draft-scanner spreads bounded, witnessed proposals across a pinned tree', async ({ onTestFinished }) => {
  const { repo, cleanup } = tempRepo();
  onTestFinished(cleanup);
  const small = commit(repo, {
    'shared.txt': '',
    'billing/charge.xyz': '// new Pretend()\n"new Example()"\nfunction charge() { new Bank(amount) }',
    'sync': 'import "network"',
  });
  const files: Record<string, string> = {};
  for (let i = 0; i < 100; i++) files['src/module' + i + '.ts'] = 'import "module' + i + '"';
  const flat = commit(repo, files);
  for (let i = 0; i < 300; i++) files['archive/' + i] = 'new Archive(item)';
  for (let i = 0; i < 20; i++) files['service' + i + '/run'] = 'new Service' + i + '()';
  const tip = commit(repo, files);
  writeFileSync(join(repo, 'sync'), 'dirty()');
  const draft = await draftOwners(repo, small);
  expect(draft.rows.map(row => [row.paths, row.protectedPatterns])).toEqual([
    [['sync'], ['import network']], [['billing/'], ['new Bank(']],
  ]);
  const modules = (await draftOwners(repo, flat)).rows.filter(row => row.paths[0]?.startsWith('src/'));
  expect(modules.length).toBeGreaterThanOrEqual(8);
  expect(modules.length).toBeLessThanOrEqual(15);
  expect(new Set(modules.map(row => row.id)).size).toBe(modules.length);
  for (const row of modules) {
    expect(row.paths).toEqual(['src/' + row.protectedPatterns[0]!.slice('import '.length) + '.ts']);
  }
  const full = await draftOwners(repo);
  expect(full.rows).toHaveLength(15);
  expect(new Set(full.rows.map(row => row.paths[0]!.split('/')[0])).size).toBe(15);
  expect(subsystemOwners.parse(full.rows)).toEqual(full.rows);
  expect(full.rows).toEqual(expect.arrayContaining(draft.rows));
  vi.mocked(spawn).mockClear();
  expect(await draftOwners(repo, tip)).toEqual(full);
  // Listing and one batch read, regardless of file count or commit history.
  expect(vi.mocked(spawn).mock.calls.map(([, args]) =>
    Array.isArray(args) && args.find(arg => arg === 'ls-tree' || arg === 'cat-file'))).toEqual(['ls-tree', 'cat-file']);
});
});
