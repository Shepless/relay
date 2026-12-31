import type { AuditEdge } from '@relay-v3/contract';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';
import { afterAll, beforeAll, expect, test } from 'vitest';
import { commit, tempRepo } from '../git/fixture';
import { scanInventory } from './inventory';
import { buildGraph } from './graph';

let inventory: Awaited<ReturnType<typeof scanInventory>>;
let graph: ReturnType<typeof buildGraph>;
const bundle = mkdtempSync(join(tmpdir(), 'relay-graph-'));
const outfile = join(bundle, 'scan.mjs');
const workerUrl = pathToFileURL(outfile);
afterAll(() => {
  inventory?.close();
  rmSync(bundle, { recursive: true, force: true });
});
beforeAll(async () => {
  const { root, repo, cleanup } = tempRepo();
  try {
    await build({ entryPoints: ['packages/engine/src/architecture/scan-worker.ts'], outfile, bundle: true, platform: 'node', format: 'esm' });
    const pin = commit(repo, {
      'core/data.ts': 'import "./other"; export function readData() {}',
      'core/other.ts': 'import "./data";',
      'core/extra.ts': 'export const extra = 1;',
      'core/shared.ts': 'export const shared = true;',
      'views/player.tsx': 'import { readData } from "../core/data"; export function View(){return readData()}',
      'screens/show.ts': 'import "../views/player";',
      'routes/watch.ts': 'import "../screens/show"; export const route = { path: "/watch" };',
      'app/main.ts': 'import { route } from "../routes/watch"; route;',
      'proxy/index.ts': 'import "../core/data"; void fetch("https://example.org")',
      'pages/tax.ts': 'import "../core/data"; export function tax() {}',
      'views/tax.tsx': 'import "../pages/tax";',
      'typed/panel.ts': 'import type { Row } from "vault"; import * as vault from "vault"; export const row = 1;',
      'components/row.ts': 'import type { Row } from "vault"; import "../core/data";',
      'void/use.ts': 'void seal(1);', 'void/Api.java': 'interface Api { void seal(int x); }',
      'src/main.ts': 'import "./App";', 'src/App.tsx': 'export function App() {}',
      'src/owned.ts': 'fetch()',
      'billing/index.ts': 'import "decimal"; export function price() {}',
      'views/cart.tsx': 'import "../billing/index";', 'screens/pay.tsx': 'import "../billing/index";',
      'left/x.ts': 'import "../right/y";', 'right/y.ts': 'import "../left/x";',
      'nested/a/a.ts': 'import "../b/b"; read();', 'nested/b/b.ts': 'export const value=1;',
      'pure/io.py': 'from os import getenv\nx = 9 // read(3)',
      'pure/self.ts': 'import "./tests/run";',
      'lib/policy.ts': 'export const policy = true;',
      'a/use.ts': 'import "../lib/policy"; import * as x from "storage"; x.save(1);',
      'b/use.ts': 'import "../lib/policy"; import * as y from "storage"; y.save(2);',
      'one/use.ts': 'policy.check(); store.persist();', 'two/use.ts': 'policy.check(); store.persist();',
      'pure/run.rs': 'use crate::{net,fs}; io::read(file);',
      'pure/net.rs': '', 'pure/fs.rs': '',
      'pure/tests/run.ts': 'io.read();',
      'native/a.cpp': '#include "../headers/b.h"\nint read(int fd);\nint *read(int fd);\nint &read(int fd);', 'headers/b.h': '',
      'unknown/x.weird': 'read()',
      'pkg/go.mod': 'module example.org/p', 'pkg/main.go': 'import (\n n "example.org/p/net"\n)\nfunc run(){ n.Send() }',
      'pkg/net/a.go': '', 'pkg/net/b.go': '',
      'py/a.py': 'from . import b', 'py/b.py': 'from . import a',
      'other/a.ts': 'const cache = {}; cache.save(1);',
      ...Object.fromEntries(Array.from({ length: 60 }, (_, i) =>
        ['screens' + i + '/main.ts', 'import "../core/data";'])),
      'another/a.ts': 'const cache = {}; cache.save(2);',
    });
    const owners = [
      { id: 'data', job: 'Read data', paths: ['src/owned.ts', 'core/data.ts', 'core/other.ts', 'core/shared.ts'],
        protectedPatterns: ['read(', 'io::read('], pureRoots: [] },
      { id: 'pure', job: 'Calculation', paths: ['pure/', 'core/shared.ts', 'missing/'], protectedPatterns: [],
        pureRoots: [{ path: 'pure/', forbiddenPatterns: ['read(', 'import os', 'import ./tests/run'] }] },
      { id: 'vault', job: 'Vault', paths: ['vault/'], protectedPatterns: ['import vault'], pureRoots: [] },
      { id: 'seal', job: 'Seal', paths: ['seal/'], protectedPatterns: ['seal('], pureRoots: [] },
    ];
    mkdirSync(join(root, 'docs'));
    writeFileSync(join(root, 'docs/policy.md'), 'Check limits: [first](one/use.ts) [second](two/use.ts)');
    inventory = await scanInventory({ repo, recordsDir: root, pin, signal: AbortSignal.timeout(10000), workerUrl, owners });
    graph = buildGraph(inventory);
  } finally { cleanup(); }
});

test('interface consumers are clean, an HTTP proxy and the unclaimed part of a folder remain visible', () => {
  for (const dir of ['views', 'screens', 'routes', 'app', 'src', 'components']) {
    expect(graph.dirs.get(dir)).toMatchObject({ layerId: 'interface', uncovered: false });
  }
  expect(graph.dirs.get('billing')?.uncovered).toBe(true);
  expect(graph.dirs.get('proxy')?.uncovered).toBe(true);
  expect(graph.dirs.get('pages')?.uncovered).toBe(true);
  expect(graph.residuals.get('core')).toEqual(['core/extra.ts']);
  expect(graph.homes.get('core/shared.ts')).toMatchObject({ overlap: true, ownerIds: { items: ['data', 'pure'] } });
  expect(graph.homes.get('pure/run.rs')?.missingPath).toBe(true);
  expect(graph.modules.reduce((n, m) => n + m.fileCount, 0)).toBe(inventory.files.size);
});

async function layers(files: Record<string, string>) {
  const { root, repo, cleanup } = tempRepo();
  try {
    const pin = commit(repo, {
      'core/data.ts': 'export function readData() {}',
      'screens/show.tsx': 'import "../core/data"; import "../billing/index"; export function Show() {}',
      'views/cart.tsx': 'import "../billing/index"; export function Cart() {}',
      'routes/watch.ts': 'import "../screens/show"; export const route = { path: "/watch" };',
      'pages/settings.ts': 'import "../core/data"; export const settings = { title: "Settings" };',
      'billing/index.ts': 'import "decimal"; export function price() {}',
      'proxy/index.ts': 'import "../core/data"; void fetch("https://example.org")',
      ...files,
    });
    const scanned = await scanInventory({ repo, recordsDir: root, pin, signal: AbortSignal.timeout(10000), workerUrl,
      owners: [{ id: 'data', job: 'Read data', paths: ['core/'], protectedPatterns: [], pureRoots: [] }] });
    try {
      const { dirs } = buildGraph(scanned);
      return (dir: string) => ({ layerId: dirs.get(dir)?.layerId, uncovered: dirs.get(dir)?.uncovered });
    } finally { scanned.close(); }
  } finally { cleanup(); }
}

const imports = 'import { route } from "../routes/watch"; import { settings } from "../pages/settings"; ';
const topLevel = { layerId: 'interface', uncovered: false };

test.each([
  ['app/main.ts', 'route; settings;'],
  ['src/router.ts', 'export const router = [route, settings];'],
  ['src/index.ts', 'route; settings;'],
])('%s alone keeps the routes and settings it reads in the interface layer', async (path, body) => {
  const layer = await layers({ [path]: imports + body });
  for (const dir of [path.split('/')[0]!, 'routes', 'pages', 'screens', 'views']) expect(layer(dir), dir).toEqual(topLevel);
  for (const dir of ['billing', 'proxy']) expect(layer(dir).uncovered, dir).toBe(true);
});

test.each([
  ['exports code', { 'src/index.ts': imports + 'export const list = [route, settings];' }],
  ['is read by another folder', { 'src/index.ts': imports + 'route; settings;', 'jobs/run.ts': 'import "../src/index";' }],
])('an index that %s is not an entrypoint', async (_, files) => {
  const layer = await layers(files);
  for (const dir of ['src', 'routes', 'pages', 'billing', 'proxy']) expect(layer(dir).uncovered, dir).toBe(true);
});

test('one bypass per operation, pure restrictions even in tests, and distinct lexical and dependency evidence', () => {
  expect(graph.boundaryBreaks).toBe(4);
  const breaks = (path: string) => graph.homes.get(path)!.overlay.boundaryBreakCount;
  expect(['components/row.ts', 'typed/panel.ts', 'void/use.ts'].map(breaks)).toEqual([0, 0, 1]);
  expect([...inventory.files.get('components/row.ts')!.operations][0]).toMatchObject({ verified: true, hits: [{ outside: ['vault'] }] });
  expect([...inventory.files.get('void/Api.java')!.operations]).toMatchObject([{ name: 'seal', verified: false }]);
  expect(graph.pureViolationCount).toBe(5);
  expect(graph.edges.find(e => e.kind === 'bypass')).toMatchObject({ label: 'Skips Read data', actualTargetId: null });
  expect(graph.edges.filter(e => e.kind === 'pure').map(e => e.label)).toEqual(Array(5).fill('Wrong layer'));
  expect([...inventory.files.get('pure/run.rs')!.operations].at(-1)?.hits).toHaveLength(2);
  expect([...inventory.files.get('native/a.cpp')!.operations].map(op => op.verified)).toEqual([false, false, false]);
  expect([...inventory.files.get('pure/io.py')!.operations]).toMatchObject([
    { name: 'os', verified: true, line: 1 }, { name: 'read', verified: true, line: 2, column: 10 },
  ]);
  expect([...inventory.files.get('pure/io.py')!.sites]).toMatchObject([{ literal: 'getenv', fromModule: 'os' }]);
  expect(graph.dirs.get('unknown')?.coverage.generic).toBe(1);
  expect(graph.edges.map(e => e.kind)).toEqual(expect.arrayContaining(['include', 'package', 'import']));
  expect(graph.edges.filter(e => e.fromId === e.toId).map(e => e.kind)).toEqual(['pure']);
  expect(inventory.files.get('pure/run.rs')!.sites.length).toBe(2);
  expect(graph.dirs.get('nested')!.overlay.boundaryBreakCount).toBe(1);
  for (const [a, b] of [['left', 'right'], ['right', 'left']] as const) {
    expect(graph.edges.some(e => e.fromId === graph.dirs.get(a)!.id && e.toId === graph.dirs.get(b)!.id)).toBe(true);
  }
  expect(graph.edges.find(e => e.kind === 'package')?.toId).toBe(graph.dirs.get('pkg/net')?.id);
  expect(graph.edges.find(e => e.kind === 'call')?.toId).toBe(graph.dirs.get('pkg/net')?.id);
  expect(graph.concerns.find(c => c.label === 'cache.save')).toBeUndefined();
  expect(graph.concerns.find(c => c.label === 'storage.save')?.state).toBe('unowned');
  expect(graph.concerns.find(c => c.label === 'policy.check then store.persist')?.totalModules).toBe(2);
  expect(graph.concerns.find(c => c.label === 'Read data')?.state).toBe('unknown');
});

function readPort(atId: string, direction: 'in' | 'out') {
  const edges: AuditEdge[] = [];
  let cursor: string | null = null;
  do {
    const page = graph.incident(null, atId, direction, cursor);
    edges.push(...page.items);
    cursor = page.nextCursor;
  } while (cursor);
  return edges;
}

test('each one-unit page preserves endpoints, loops and exact continuation in both directions', () => {
  const seen = new Set<string>();
  let cursor: string | null = null;
  do {
    const layout = graph.map(null, null, cursor, 1);
    cursor = layout.nextCursor;
    for (const edge of layout.edges) {
      expect(layout.nodes.map(n => n.id)).toEqual(expect.arrayContaining([edge.fromId, edge.toId]));
      for (const member of graph.members(null, edge.id).items) seen.add(member);
    }
    for (const port of layout.ports) {
      const edges = readPort(port.atId, port.direction);
      expect(new Set(edges.map(e => e.id)).size).toBe(port.edgeCount);
      expect(edges.filter(e => e.id === layout.edges[0]?.id)).toHaveLength(port.drawnCount);
      for (const edge of edges) {
        expect(port.direction === 'in' ? edge.toId : edge.fromId).toBe(port.atId);
        for (const member of graph.members(null, edge.id).items) seen.add(member);
      }
    }
  } while (cursor);
  const internal = graph.edges.filter(e => !seen.has(e.id));
  expect(internal.map(e => e.kind).sort()).toEqual(['call', 'import', 'package']);
  for (const edge of internal) {
    const parent = graph.nodes.get(edge.toId)!.parentId;
    expect(parent).toBeTruthy();
    expect(graph.nodes.get(edge.fromId)!.parentId ?? edge.fromId).toBe(parent);
    expect(graph.map(parent, edge.toId).edges.some(e => graph.members(parent, e.id).items.includes(edge.id))).toBe(true);
  }
  const focus = graph.homes.get('core/data.ts')!.id;
  const focused = graph.map(null, focus, null, 50);
  expect(focused.edges.every(e => e.fromId === focus || e.toId === focus)).toBe(true);
  expect(focused.nextCursor).not.toBeNull();
  expect(Buffer.byteLength(JSON.stringify(focused))).toBeLessThan(64 * 1024);
  expect(graph.map(graph.dirs.get('core')!.id, focus).nodes.some(n => n.id === focus)).toBe(true);
});

test('a shared caller needs comparison evidence before a responsibility can be single or split', () => {
  const cache = graph.concerns.find(c => c.label === 'lib/policy.ts')!;
  expect(cache.moduleIds.items).toContain(graph.dirs.get('lib')!.id);
  expect(cache.totalModules).toBe(3);
  const job = graph.concerns.find(c => c.label === 'Read data')!;
  const proof = { implementationIds: [graph.dirs.get('lib')!.id, graph.dirs.get('a')!.id], compared: true };
  const reviewed = buildGraph(inventory, new Map([
    [cache.id, { ...proof, verifiedConflictIssueId: 'a'.repeat(64) }],
    [job.id, { ...proof, implementationIds: job.ownerModuleIds.items }],
  ]));
  expect(reviewed.concerns.find(c => c.id === cache.id)?.state).toBe('split');
  expect(reviewed.concerns.find(c => c.id === job.id)?.state).toBe('single');
});

test('documented responsibilities and aliased calls retain participant witnesses', () => {
  for (const label of ['Check limits', 'storage.save']) {
    const concern = graph.concerns.find(c => c.label === label)!;
    expect(concern.totalModules).toBe(2);
    expect(graph.groups.get(concern.id)!.witnesses.size).toBe(2);
  }
  const group = graph.groups.get(graph.concerns.find(c => c.label === 'storage.save')!.id)!;
  for (const path of ['a/use.ts', 'b/use.ts']) {
    const call = [...inventory.files.get(path)!.operations].at(-1)!;
    expect(group.witnesses.get(graph.homes.get(path)!.id)?.has(graph.operationId(call))).toBe(true);
  }
});

test('unassessed totals stay unknown on modules, concerns, edges, bundles and ports', () => {
  const unknown = buildGraph({ ...inventory, owners: null });
  const layout = unknown.map(null, unknown.dirs.get('core')!.id, null, 1);
  expect(layout.ports.length).toBeGreaterThan(0);
  for (const counts of [...layout.ports, ...[...unknown.modules, ...unknown.concerns, ...unknown.edges,
    ...layout.edges].map(row => row.overlay)]) {
    expect(counts).toMatchObject({ boundaryBreakCount: null, pureViolationCount: null });
  }
});

test('a connected pair with long path previews remains traversable under the default byte budget', () => {
  const files = new Map(inventory.files);
  const paths = [];
  for (const dir of ['left', 'right']) {
    const owned = dir + '/owned.ts';
    paths.push(owned);
    files.set(owned, { ...inventory.files.get('core/extra.ts')!, path: owned });
    for (let i = 0; i < 10; i++) {
      const path = dir + '/' + '界'.repeat(220) + i + '.ts';
      files.set(path, { ...inventory.files.get('core/extra.ts')!, path });
    }
  }
  const long = buildGraph({ ...inventory, files, owners: [...inventory.owners!, {
    id: 'long', job: 'Owned', paths, protectedPatterns: [], pureRoots: [],
  }] });
  const layout = long.map(long.dirs.get('left')!.id, long.homes.get('left/x.ts')!.id);
  expect(Buffer.byteLength(JSON.stringify(layout))).toBeLessThanOrEqual(12 * 1024);
  expect(layout.nodes.length).toBe(2);
  for (const node of layout.nodes) {
    expect(node.paths.nextCursor).toBeTruthy();
    const rest = long.paths(node.id, node.paths.nextCursor);
    expect(rest.items.length + node.paths.items.length).toBe(node.paths.total);
  }
});
