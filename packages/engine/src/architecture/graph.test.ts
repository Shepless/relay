import type { AuditEdge } from '@relay-v3/contract';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';
import { beforeAll, expect, test } from 'vitest';
import { commit, tempRepo } from '../git/fixture';
import { scanInventory } from './inventory';
import { buildGraph } from './graph';

let inventory: Awaited<ReturnType<typeof scanInventory>>;
let graph: ReturnType<typeof buildGraph>;
beforeAll(async () => {
  const { root, repo, cleanup } = tempRepo();
  try {
    const outfile = join(root, 'scan.mjs');
    await build({ entryPoints: ['packages/engine/src/architecture/scan-worker.ts'], outfile, bundle: true, platform: 'node', format: 'esm' });
    const pin = commit(repo, {
      'core/data.ts': 'import "./other"; export function readData() {}',
      'core/other.ts': 'import "./data";',
      'core/extra.ts': 'export const extra = 1;',
      'core/shared.ts': 'export const shared = true;',
      'views/player.tsx': 'import { readData } from "../core/data"; export function View(){return readData()}',
      'screens/show.ts': 'import "../views/player";',
      'routes/watch.ts': 'import "../screens/show";',
      'app/main.ts': 'import "../routes/watch";',
      'proxy/index.ts': 'import "../core/data"; export async function proxy(){return fetch("https://example.org")}',
      'pure/run.rs': 'use crate::{net,fs}; io::read(file);',
      'pure/net.rs': '', 'pure/fs.rs': '',
      'pure/tests/run.ts': 'io.read();',
      'native/a.cpp': '#include "b.h"\nint read(int fd);', 'native/b.h': '',
      'unknown/x.weird': 'read()',
      'pkg/go.mod': 'module example.org/p', 'pkg/main.go': 'import (\n n "example.org/p/net"\n)\nfunc run(){ n.Send() }',
      'pkg/net/a.go': '', 'pkg/net/b.go': '',
      'py/a.py': 'from . import b', 'py/b.py': 'from . import a',
      'other/a.ts': 'import "../proxy/index"; cache.save(1);',
      ...Object.fromEntries(Array.from({ length: 60 }, (_, i) =>
        ['screens' + i + '/main.ts', 'import "../core/data";'])),
      'another/a.ts': 'cache.save(2);',
    });
    const owners = [
      { id: 'data', job: 'Read data', paths: ['core/data.ts', 'core/other.ts', 'core/shared.ts'],
        protectedPatterns: ['read(', 'io::read('], pureRoots: [] },
      { id: 'pure', job: 'Calculation', paths: ['pure/', 'core/shared.ts', 'missing/'], protectedPatterns: [],
        pureRoots: [{ path: 'pure/', forbiddenPatterns: ['read('] }] },
    ];
    inventory = await scanInventory({ repo, pin, signal: AbortSignal.timeout(10000), workerUrl: pathToFileURL(outfile), owners });
    graph = buildGraph(inventory);
  } finally { cleanup(); }
});

test('interface consumers are clean, an HTTP proxy and the unclaimed part of a folder remain visible', () => {
  for (const dir of ['views', 'screens', 'routes', 'app']) {
    expect(graph.dirs.get(dir)).toMatchObject({ layerId: 'interface', uncovered: false });
  }
  expect(graph.dirs.get('proxy')?.uncovered).toBe(true);
  expect(graph.residuals.get('core')).toEqual(['core/extra.ts']);
  expect(graph.homes.get('core/shared.ts')).toMatchObject({ overlap: true, ownerIds: { items: ['data', 'pure'] } });
  expect(graph.homes.get('pure/run.rs')?.missingPath).toBe(true);
  expect(graph.modules.reduce((n, m) => n + m.fileCount, 0)).toBe(inventory.files.size);
});

test('one bypass per operation, pure restrictions even in tests, and distinct lexical and dependency evidence', () => {
  expect(graph.boundaryBreaks).toBe(1);
  expect(graph.pureViolationCount).toBe(2);
  expect(graph.edges.find(e => e.kind === 'bypass')).toMatchObject({ label: 'Skips Read data', actualTargetId: null });
  expect(graph.edges.filter(e => e.kind === 'pure').map(e => e.label)).toEqual(['Wrong layer', 'Wrong layer']);
  expect(inventory.files.get('pure/run.rs')?.operations.at(-1)?.hits).toHaveLength(2);
  expect(inventory.files.get('native/a.cpp')?.operations.at(-1)?.verified).toBe(false);
  expect(graph.dirs.get('unknown')?.coverage.generic).toBe(1);
  expect(graph.edges.map(e => e.kind)).toEqual(expect.arrayContaining(['include', 'package', 'import']));
  expect(graph.edges.some(e => e.fromId === e.toId)).toBe(true);
  expect(graph.edges.find(e => e.kind === 'use')).toMatchObject({ siteCount: 2 });
  expect(graph.edges.find(e => e.kind === 'package')?.toId).toBe(graph.dirs.get('pkg/net')?.id);
  expect(graph.edges.find(e => e.kind === 'call')?.toId).toBe(graph.dirs.get('pkg/net')?.id);
  expect(graph.concerns.find(c => c.label === 'cache.save')?.state).toBe('unowned');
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
  expect(seen).toEqual(new Set(graph.edges.map(e => e.id)));
  const focus = graph.homes.get('core/data.ts')!.id;
  const focused = graph.map(null, focus, null, 50);
  expect(focused.edges.every(e => e.fromId === focus || e.toId === focus)).toBe(true);
  expect(focused.nextCursor).not.toBeNull();
  expect(Buffer.byteLength(JSON.stringify(focused))).toBeLessThan(64 * 1024);
  expect(graph.map(graph.dirs.get('core')!.id, focus).nodes.some(n => n.id === focus)).toBe(true);
});

test('a shared caller needs comparison evidence before a responsibility can be single or split', () => {
  const cache = graph.concerns.find(c => c.label === 'cache.save')!;
  const job = graph.concerns.find(c => c.label === 'Read data')!;
  const proof = { implementationIds: cache.moduleIds.items, compared: true };
  const reviewed = buildGraph(inventory, new Map([
    [cache.id, { ...proof, verifiedConflictIssueId: 'a'.repeat(64) }],
    [job.id, { ...proof, implementationIds: job.ownerModuleIds.items }],
  ]));
  expect(reviewed.concerns.find(c => c.id === cache.id)?.state).toBe('split');
  expect(reviewed.concerns.find(c => c.id === job.id)?.state).toBe('single');
});
