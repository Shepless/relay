import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test } from 'vitest';
import { commit, sh, tempRepo } from '../git/fixture';
import { knownWindow } from '../pipeline/assembled.fixture';
import { buildGraph } from './graph';
import { scanInventory } from './inventory';
import { auditBench, careful, reviewing, type Asked } from './service.fixture';

const { fixture, workerUrl } = auditBench();

const CORPUS_FILES: Record<string, string> = {
  // TypeScript / JavaScript with alias, type-only import, and duplicate import sites
  'tsconfig.json': JSON.stringify({ compilerOptions: { paths: { '@core/*': ['core/*'] } } }),
  'core/data.ts': 'export type Row = { id: string };\nexport function readData(): Row { return { id: "1" }; }\n',
  'core/shared.ts': 'export const shared = true;\nexport function helper() { return 1; }\n',
  'views/player.tsx': [
    'import type { Row } from "@core/data";',
    'import { readData } from "@core/data";',
    'import { readData as readAgain } from "@core/data";',
    'export function Player(): Row { return readData() ?? readAgain(); }',
  ].join('\n'),
  'screens/show.tsx': 'import { Player } from "../views/player";\nexport function Show() { return Player(); }\n',
  'routes/watch.ts': 'import { Show } from "../screens/show";\nexport const watchRoute = { path: "/watch", view: Show };\n',
  'app/main.ts': 'import { watchRoute } from "../routes/watch";\nvoid watchRoute;\n',
  // iptv-style unowned proxy subsystem and unowned billing subsystem
  'proxy/index.ts': 'import { readData } from "../core/data";\nexport async function proxy() { readData(); return fetch("https://example.invalid"); }\n',
  'billing/index.ts': 'export function charge(cents: number) { return cents; }\n',
  // Negative control: shared helper clients (one helper, two callers)
  'clients/alpha.ts': 'import { helper } from "../core/shared";\nexport const a = () => helper();\n',
  'clients/beta.ts': 'import { helper } from "../core/shared";\nexport const b = () => helper();\n',
  // Python: relative import, stdlib import, floor division (not comment), TYPE_CHECKING guard
  'pypkg/__init__.py': '',
  'pypkg/a.py': 'from typing import TYPE_CHECKING\nfrom os import getenv\nfrom . import b\nif TYPE_CHECKING:\n    from . import types\nx = 9 // read(3)\n',
  'pypkg/b.py': 'from . import a\n',
  'pypkg/types.py': 'class Item: pass\n',
  // Rust: grouped crate use, std external, qualified call
  'rustapp/src/lib.rs': 'mod net;\nmod fs;\nuse std::io;\nuse crate::{net, fs};\npub fn run() { io::read(file); }\n',
  'rustapp/src/net.rs': 'pub fn connect() {}\n',
  'rustapp/src/fs.rs': 'pub fn open() {}\n',
  // Go: module boundary with grouped aliased import and bound call
  'goapp/go.mod': 'module example.org/corpus\n',
  'goapp/net/net.go': 'package net\nfunc Send() {}\n',
  'goapp/main.go': 'package main\nimport (\n\tn "example.org/corpus/net"\n)\nfunc run() { n.Send() }\n',
  // C++: quoted include resolves, angle include stays external despite unrooted lib/stdio.h, prototype is not a call
  'headers/b.h': '#pragma once\n',
  'lib/stdio.h': '// not on an include root\n',
  'native/a.cpp': '#include "../headers/b.h"\n#include <stdio.h>\nint read(int fd);\n',
  // Extensionless file and unknown extension
  'bin/runner': 'require("../core/shared.ts")\n',
  'notes/custom.weird': 'import "./nonexistent"\nread()\n',
};

const OWNERS = [
  {
    id: 'data',
    job: 'Read data',
    paths: ['core/data.ts'],
    protectedPatterns: ['read(', 'io::read('],
    pureRoots: [],
  },
];

async function scanCorpus(files: Record<string, string>, docBody: string, dirty?: () => void) {
  const { root, repo, cleanup } = tempRepo();
  try {
    const pin = commit(repo, files);
    dirty?.();
    if (dirty) {
      // Also mutate tracked source, tsconfig, and add an untracked file to prove dirty trees are ignored.
      writeFileSync(join(repo, 'tsconfig.json'), '{}');
      writeFileSync(join(repo, 'core/data.ts'), 'fetch("dirty");');
      writeFileSync(join(repo, 'untracked.ts'), 'import "./core/data";');
    }
    mkdirSync(join(root, 'docs'), { recursive: true });
    const docPath = join(root, 'docs', 'guide.md');
    writeFileSync(docPath, docBody);
    const inventory = await scanInventory({
      repo,
      pin,
      owners: OWNERS,
      recordsDir: root,
      signal: AbortSignal.timeout(15_000),
      workerUrl,
    });
    const graph = buildGraph(inventory);
    return { root, repo, pin, docPath, inventory, graph, cleanup };
  } catch (error) {
    cleanup();
    throw error;
  }
}

test('polyglot corpus extracts exact dependencies, ignores dirty trees, classifies iptv-style layers, and stays order-independent', async ({ onTestFinished }) => {
  const docA = 'Read [data](core/data.ts) and [line](core/data.ts:1)\n';
  const docB = 'Read [data](core/data.ts) and [line](core/data.ts:9)\n';
  expect(Buffer.byteLength(docA)).toBe(Buffer.byteLength(docB));

  const forward = await scanCorpus(CORPUS_FILES, docA, () => {});
  onTestFinished(() => {
    forward.inventory.close();
    forward.cleanup();
  });

  // Reverse insertion order and swap Living Doc with an equal-size replacement.
  const reversedEntries = Object.entries(CORPUS_FILES).reverse();
  const shuffled = await scanCorpus(Object.fromEntries(reversedEntries), docB);
  onTestFinished(() => {
    shuffled.inventory.close();
    shuffled.cleanup();
  });

  const file = (inv: typeof forward.inventory, path: string) => inv.files.get(path)!;

  // TS/JS: alias resolution, type-only vs runtime, two duplicate runtime sites emitted before grouping
  const playerSites = [...file(forward.inventory, 'views/player.tsx').sites];
  expect(playerSites.map((s) => ({ target: s.targetPath, typeOnly: s.typeOnly, line: s.start.line }))).toEqual([
    { target: 'core/data.ts', typeOnly: true, line: 1 },
    { target: 'core/data.ts', typeOnly: false, line: 2 },
    { target: 'core/data.ts', typeOnly: false, line: 3 },
  ]);

  // Python: relative import, stdlib getenv, TYPE_CHECKING import marked typeOnly, floor division read() preserved
  const pySites = [...file(forward.inventory, 'pypkg/a.py').sites];
  expect(pySites.find((s) => s.targetPath === 'pypkg/b.py')?.typeOnly).toBe(false);
  expect(pySites.find((s) => s.targetPath === 'pypkg/types.py')?.typeOnly).toBe(true);
  expect(pySites.find((s) => s.literal === 'getenv')?.fromModule).toBe('os');
  expect([...file(forward.inventory, 'pypkg/a.py').operations].some((op) => op.name === 'read' && op.verified && op.line === 6)).toBe(true);

  // Rust: mod declarations plus grouped crate::{net, fs} expanded, std::io external, io::read matched
  const rustSites = [...file(forward.inventory, 'rustapp/src/lib.rs').sites];
  expect(rustSites.filter((s) => s.resolution === 'resolved').map((s) => ({ target: s.targetPath, line: s.start.line, deferred: s.deferred })))
    .toEqual([
      { target: 'rustapp/src/net.rs', line: 1, deferred: true },
      { target: 'rustapp/src/fs.rs', line: 2, deferred: true },
      { target: 'rustapp/src/net.rs', line: 4, deferred: false },
      { target: 'rustapp/src/fs.rs', line: 4, deferred: false },
    ]);
  expect(rustSites.find((s) => s.literal.startsWith('std::io'))?.resolution).toBe('external');
  expect([...file(forward.inventory, 'rustapp/src/lib.rs').operations].some((op) => op.name === 'io::read' && op.verified)).toBe(true);

  // Go: grouped aliased import bound to package net and n.Send call resolved
  const goSites = [...file(forward.inventory, 'goapp/main.go').sites];
  expect(goSites).toMatchObject([{ binding: 'n', targetPath: 'goapp/net/net.go', resolution: 'resolved' }]);
  expect([...file(forward.inventory, 'goapp/main.go').operations].some((op) => op.name === 'n.Send' && op.verified && op.binding === 'goapp/net/net.go')).toBe(true);

  // C++: quoted include resolved, angle include stays external (not matched to unrooted lib/stdio.h), prototype unverified
  const cppSites = [...file(forward.inventory, 'native/a.cpp').sites];
  expect(cppSites.map((s) => ({ literal: s.literal, resolution: s.resolution, target: s.targetPath }))).toEqual([
    { literal: '../headers/b.h', resolution: 'resolved', target: 'headers/b.h' },
    { literal: 'stdio.h', resolution: 'external', target: undefined },
  ]);
  expect([...file(forward.inventory, 'native/a.cpp').operations].every((op) => !op.verified)).toBe(true);

  // Extensionless resolved via generic syntax; unknown extension recorded as generic syntax and unresolved
  expect([...file(forward.inventory, 'bin/runner').sites]).toMatchObject([
    { syntax: 'generic', resolution: 'resolved', targetPath: 'core/shared.ts' },
  ]);
  expect([...file(forward.inventory, 'notes/custom.weird').sites]).toMatchObject([
    { syntax: 'generic', resolution: 'unresolved' },
  ]);

  // Dirty working tree ignored (untracked.ts absent, committed tsconfig and core/data.ts preserved)
  expect(forward.inventory.files.has('untracked.ts')).toBe(false);
  expect(forward.inventory.files.get('core/data.ts')!.operations.some((op) => op.name === 'fetch')).toBe(false);

  // Equal-size Living Doc replacement produces a distinct content hash and updated link statuses
  expect(forward.inventory.docs?.digest).not.toBe(shuffled.inventory.docs?.digest);
  expect(forward.inventory.docs?.links.map((l) => l.status)).toEqual(['current', 'current']);
  expect(shuffled.inventory.docs?.links.map((l) => l.status)).toEqual(['current', 'invalid_range']);

  // iptv-style clean consumer UI/router placement vs unowned proxy and billing subsystems
  for (const dir of ['app', 'routes', 'screens', 'views']) {
    expect(forward.graph.dirs.get(dir), dir).toMatchObject({ layerId: 'interface', uncovered: false });
  }
  for (const dir of ['proxy', 'billing']) {
    expect(forward.graph.dirs.get(dir)?.uncovered, dir).toBe(true);
  }

  // Shuffled commit order yields identical node IDs, edge signatures, and site resolutions
  const nodeIds = (g: typeof forward.graph) => g.modules.map((m) => m.id).sort();
  const edgeKeys = (g: typeof forward.graph) => g.edges.map((e) => `${e.fromId}->${e.toId}:${e.kind}:${e.label}`).sort();
  expect(nodeIds(shuffled.graph)).toEqual(nodeIds(forward.graph));
  expect(edgeKeys(shuffled.graph)).toEqual(edgeKeys(forward.graph));
});

test('partial clone rejects missing blobs offline without fetching or changing files on disk', async ({ onTestFinished }) => {
  const { root, repo, cleanup } = tempRepo();
  onTestFinished(cleanup);
  const pin = commit(repo, {
    'src/main.ts': 'import "./lib";\n',
    'src/lib.ts': 'export const ok = true;\n',
  });
  sh(repo, 'config', 'uploadpack.allowFilter', 'true');
  const clone = join(root, 'partial');
  sh(root, 'clone', '--quiet', '--no-checkout', '--origin', 'upstream', '--filter=blob:none', '--no-local', repo, clone);
  sh(clone, 'config', 'protocol.file.allow', 'always');

  const snapshot = () => readdirSync(clone, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => join(entry.parentPath, entry.name))
    .sort()
    .map((path) => [path, readFileSync(path)]);
  const before = snapshot();

  await expect(scanInventory({
    repo: clone,
    pin,
    owners: null,
    signal: AbortSignal.timeout(5_000),
    workerUrl,
  })).rejects.toThrow();

  expect(snapshot()).toEqual(before);
});

/** Thirteen places decide one operation, which is too many for one request. Only the importer disagrees. */
const CONFLICT_FILES: Record<string, string> = {
  ...Object.fromEntries(Array.from({ length: 12 }, (_, i) => [`shops/shop-${i + 1}/save.ts`, 'import * as journal from "journal";\njournal.append("entry");\n'])),
  'importer/save.js': 'import * as journal from "journal";\njournal.append("entry", { drop: true });\n',
};
const CONTROL_FILES: Record<string, string> = {
  // Different calls, but all of them leave the decision to one shared helper.
  'mailer/mail.ts': 'export function send(to: string) { return to; }\n',
  'desks/east/notify.ts': 'import * as mail from "../../mailer/mail";\nmail.send("east");\n',
  'desks/west/notify.ts': 'import * as mail from "../../mailer/mail";\nmail.send("west");\n',
  // Different on purpose, and the code says so.
  'players/phone/play.ts': 'import * as player from "player";\n// On purpose: phones cannot stream in the background.\nplayer.open("native");\n',
  'players/browser/play.ts': 'import * as player from "player";\nplayer.open("stream");\n',
};

const textOf = ({ required, operations }: Asked['questions'][number]) => [...required, ...operations.flatMap(op => op.spans)];

/** A careful reader accepts a difference that the quoted code explains. */
function attentive(prompt: string) {
  const { questions } = JSON.parse(prompt) as Asked;
  const reply = JSON.parse(careful(prompt)) as { results: { questionId: string }[] };
  const explained = new Set(questions.filter(q => textOf(q).some(w => w.text.includes('On purpose:'))).map(q => q.id));
  return JSON.stringify({ ...reply, results: reply.results.map(result => explained.has(result.questionId) ? { ...result, outcome: 'clear', claims: [] } : result) });
}

test('a review of the committed corpus finds the one conflict between its first and last requests, and none in a shared helper or an intentional difference', async () => {
  const { options, prompts } = reviewing(attentive);
  const f = fixture(options, { ...CORPUS_FILES, ...CONFLICT_FILES, ...CONTROL_FILES });
  knownWindow(f.conn);
  const rev = await f.enable();
  f.service.start();
  await f.run(rev);
  await f.until('complete');

  const asked = (label: string) => prompts.flatMap(prompt => (JSON.parse(prompt) as Asked).questions).filter(q => q.label === label && q.subject?.type === 'concern');
  const parts = asked('journal.append');
  expect(parts.map(q => textOf(q).some(w => w.path === 'importer/save.js'))).toEqual([false, true]);
  // The odd one out is compared with the first request's place, which goes with every part.
  expect(parts[1]!.required).toEqual(parts[0]!.required);

  const { snapshot, counts } = f.service.head();
  expect(counts.issues).toBe(1);
  const issues = await f.service.get({ op: 'issues', snapshot });
  if (issues.op !== 'issues') throw new Error('unexpected op');
  const detail = await f.service.get({ op: 'detail', snapshot, id: issues.data.items[0]!.id });
  if (detail.op !== 'detail') throw new Error('unexpected op');
  expect(detail.data).toMatchObject({ kind: 'Duplicate logic', status: 'open', concernIds: { total: 1 } });

  const concerns = await f.service.get({ op: 'concerns', snapshot, limit: 50 });
  if (concerns.op !== 'concerns') throw new Error('unexpected op');
  expect(concerns.data.nextCursor).toBeNull();
  expect(concerns.data.items.filter(c => c.state === 'split').map(c => [c.label, c.id])).toEqual([['journal.append', detail.data.concernIds.items[0]]]);

  // The helper's callers decide nothing themselves, so no request is spent on them.
  const helper = concerns.data.items.find(c => c.label === 'mailer/mail.ts.send');
  expect(helper).toMatchObject({ explanation: 'Relay found no separate decisions to compare here.', overlay: { issueCount: 0 } });
  expect(asked(helper!.label)).toEqual([]);
  // The intentional difference was really asked about, with its reason in view, and stayed clear.
  const [player, ...more] = asked('player.open');
  expect(more).toEqual([]);
  expect(new Set(player!.decisions.map(d => d.outcome)).size).toBe(2);
  expect(textOf(player!).some(w => w.text.includes('On purpose:'))).toBe(true);
  expect(concerns.data.items.find(c => c.label === 'player.open')).toMatchObject({ overlay: { issueCount: 0 } });
});
