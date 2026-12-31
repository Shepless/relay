import { expect, test } from 'vitest';
import { matchSource, type NamedOperation } from './match';

test('matcher-accuracy preserves repeated, nested and replaced calls across line drift', () => {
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
});

test('pure patterns use exact name segments and distinguish empty calls from quoted arguments', () => {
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
});

test('only literal module imports match across import forms and module boundaries', () => {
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
});

test('only actual shim comments carry a single valid UTC expiry', () => {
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
});

test('neutral spans retain original UTF-16 positions and one operation per qualified call or import', () => {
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
});
