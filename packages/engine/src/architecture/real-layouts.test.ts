// Regression fixtures for the project layouts the v3 architecture audits found broken on anything not shaped like Relay.
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, expect, test } from 'vitest';
import { testProject } from '../pipeline/fixture';
import { scanProjectArchitecture, type ArchitectureScanSnapshot } from './scanner';
import { ArchitectureService } from './service';

const cleanups: (() => void)[] = [];
afterEach(() => cleanups.splice(0).reverse().forEach((fn) => fn()));

function write(root: string, files: Readonly<Record<string, string>>): void {
  for (const [rel, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, rel)), { recursive: true });
    writeFileSync(join(root, rel), content);
  }
}

function tempDir(): string {
  const root = mkdtempSync(join(tmpdir(), 'relay-arch-layout-'));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

async function scan(files: Readonly<Record<string, string>>): Promise<ArchitectureScanSnapshot> {
  const repo = tempDir();
  write(repo, files);
  return scanProjectArchitecture({ repoDir: repo });
}

const partIds = (snap: ArchitectureScanSnapshot) => snap.parts.map((part) => part.id);
const importsOf = (snap: ArchitectureScanSnapshot, path: string) => snap.files.find((file) => file.path === path)?.imports;
const linkPairs = (snap: ArchitectureScanSnapshot) => snap.links.map((link) => `${link.from} -> ${link.to}`);

test('Next.js: app/ and root config stay apart, and type-only or commented imports make no loop', async () => {
  const snap = await scan({
    'package.json': '{"name":"shop"}',
    'tsconfig.json': '{ "compilerOptions": { "paths": { "@/*": ["./*"] } } }',
    'next.config.mjs': 'export default {};\n',
    'app/page.tsx': "import { money } from '@/lib/money';\nexport default function Page() { return money(1); }\n",
    'lib/money.ts': [
      "import type Page from '@/app/page';",
      "// import { other } from '@/app/page';",
      'export const money = (n: number) => n;',
    ].join('\n'),
  });

  expect(partIds(snap)).toEqual(['root', 'app', 'lib']);
  expect(snap.files.filter((f) => f.partId === 'root').map((f) => f.path)).toEqual(['next.config.mjs']);
  expect(importsOf(snap, 'app/page.tsx')).toEqual(['lib/money.ts']);
  expect(linkPairs(snap)).toContain('app -> lib');
  expect(snap.cycles).toEqual([]);
});

test('FastAPI + React + packages/email: the product is never swallowed by one small workspace folder', async () => {
  const snap = await scan({
    'backend/pyproject.toml': '[project]\nname = "backend"\n',
    'backend/app/main.py': 'from app.routers import orders\n',
    'backend/app/routers/orders.py': 'def list_orders():\n    return []\n',
    'frontend/package.json': '{"name":"frontend"}',
    'frontend/src/App.tsx': "import { api } from './api';\nexport const App = () => api;\n",
    'frontend/src/api.ts': 'export const api = 1;\n',
    'packages/email/package.json': '{"name":"email"}',
    'packages/email/src/welcome.tsx': 'export const Welcome = () => null;\n',
  });

  expect(partIds(snap)).toEqual(['backend', 'frontend', 'packages/email']);
  expect(importsOf(snap, 'backend/app/main.py')).toEqual(['backend/app/routers/orders.py']);
  expect(importsOf(snap, 'frontend/src/App.tsx')).toEqual(['frontend/src/api.ts']);
});

test('Go: cmd/api and internal/api are two parts with their own files and a link between them', async () => {
  const snap = await scan({
    'go.mod': 'module example.com/shop\n',
    'cmd/api/main.go': 'package main\n\nimport "example.com/shop/internal/api"\n\nfunc main() { api.Run() }\n',
    'internal/api/server.go': 'package api\n\nfunc Run() {}\n',
  });

  expect(snap.parts.map((p) => [p.id, p.name, p.fileCount])).toEqual([
    ['cmd/api', 'API (cmd)', 1],
    ['internal/api', 'API (internal)', 1],
  ]);
  expect(linkPairs(snap)).toEqual(['cmd/api -> internal/api']);
});

test('Python src layout: absolute imports resolve and TYPE_CHECKING imports make no loop', async () => {
  const snap = await scan({
    'pyproject.toml': '[project]\nname = "shop"\n',
    'src/shop/models.py': 'from typing import TYPE_CHECKING\n\nif TYPE_CHECKING:\n    from shop.orders import Order\n\nclass User:\n    pass\n',
    'src/shop/orders.py': 'from shop.models import User\n\nclass Order:\n    owner: User\n',
  });

  expect(importsOf(snap, 'src/shop/orders.py')).toEqual(['src/shop/models.py']);
  expect(snap.cycles).toEqual([]);
});

test('Rust Cargo: members = ["components/*"] become parts, and a mod tree is not a loop', async () => {
  const snap = await scan({
    'Cargo.toml': '[workspace]\nmembers = ["components/*"]\n',
    'components/core/Cargo.toml': '[package]\nname = "my-core"\n',
    'components/core/src/lib.rs': 'mod parse;\npub fn limit() -> u32 { 1 }\n',
    'components/core/src/parse.rs': 'use crate::lib::limit;\npub fn parse() { limit(); }\n',
    'components/cli/Cargo.toml': '[package]\nname = "my-cli"\n',
    'components/cli/src/main.rs': 'use my_core::limit;\nfn main() { limit(); }\n',
  });

  expect(partIds(snap)).toEqual(['components/cli', 'components/core']);
  expect(linkPairs(snap)).toEqual(['components/cli -> components/core']);
  expect(snap.cycles).toEqual([]);
});

test('Android: Gradle modules get unique ids, JNI headers resolve, and generated headers are left out', async () => {
  const snap = await scan({
    'settings.gradle.kts': 'include(":app", ":core:data")\n',
    'app/build.gradle.kts': 'plugins { }\n',
    'app/src/main/java/com/demo/Main.kt': 'package com.demo\nimport com.demo.data.Repo\nclass Main(val repo: Repo)\n',
    'app/src/main/cpp/bridge.cpp': '#include "bridge.h"\n#include "schema_generated.h"\n',
    'app/src/main/cpp/bridge.h': 'void bridge();\n',
    'app/src/main/cpp/schema_generated.h': 'struct Schema {};\n',
    'core/data/build.gradle.kts': 'plugins { }\n',
    'core/data/src/main/java/com/demo/data/Repo.kt': 'package com.demo.data\nclass Repo\n',
  });

  expect(partIds(snap)).toEqual(['root', 'app', 'core/data']);
  expect(importsOf(snap, 'app/src/main/cpp/bridge.cpp')).toEqual(['app/src/main/cpp/bridge.h']);
  expect(linkPairs(snap)).toContain('app -> core/data');
  expect(snap.files.map((f) => f.path)).not.toContain('app/src/main/cpp/schema_generated.h');
});

function serviceFor(files: Readonly<Record<string, string>>, analyzeRunner?: (request: { readonly pass: 'map' | 'quality' }) => Promise<{ model: string; text: string }>) {
  const root = tempDir();
  const repoDir = join(root, 'repo');
  write(repoDir, files);
  const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', ...args], { cwd: repoDir, stdio: 'ignore' });
  const commit = () => { git('add', '.'); git('commit', '-m', 'change'); };
  git('init', '-b', 'main');
  commit();
  const conn = testProject(join(root, 'project.db'));
  conn.db.exec('UPDATE project_settings SET architecture_enabled = 1 WHERE id = 1');
  const service = new ArchitectureService({ conn, repoDir, ...(analyzeRunner ? { analyzeRunner } : {}) });
  cleanups.push(() => { void service.close(); conn.db.close(); });
  return { repoDir, commit, service };
}

test('a game repo with engine, server and tools folders is never described as Relay, nor given invented steps', async () => {
  const { service } = serviceFor({
    'package.json': '{"name":"orbit-game"}',
    'src/main.ts': "import { serve } from './server/net';\nserve();\n",
    'src/engine/loop.ts': 'export const tick = () => 1;\n',
    'src/server/net.ts': "import { tick } from '../engine/loop';\nexport const serve = () => tick();\n",
    'src/tools/pack.ts': 'export const pack = () => 2;\n',
  });
  const view = await service.scan(30);

  // `src/main.ts` makes `src` a part around the others; each file still belongs to its deepest part only.
  expect(Object.fromEntries(view.parts.map((p) => [p.id, p.topFiles.map((f) => [f.path, f.partId])]))).toEqual({
    src: [['src/main.ts', 'src']],
    'src/engine': [['src/engine/loop.ts', 'src/engine']],
    'src/server': [['src/server/net.ts', 'src/server']],
    'src/tools': [['src/tools/pack.ts', 'src/tools']],
  });
  expect(view.parts.map((p) => p.name)).toEqual(expect.arrayContaining(['Engine', 'Server', 'Tools']));
  expect(JSON.stringify(view)).not.toMatch(/relay|slice|lead chat|AI accounts|web sockets|SQLite|saved project files/i);
  expect(view.roles?.flatMap((r) => [...r.owns, ...r.flowSteps])).toEqual([]);
});

test('three rounds of AI updates replace renamed items, reject an empty reply and add no verdict for size', async () => {
  const big = `export function run(a: boolean) {\n${'  if (a && a) return;\n'.repeat(1_100)}}\n`;
  let reply = '';
  let quality = '';
  const { repoDir, commit, service } = serviceFor(
    { 'package.json': '{}', 'src/core/big.ts': big, 'src/ui/view.ts': 'export const view = 1;\n' },
    async ({ pass }) => ({ model: 'claude/opus', text: pass === 'quality' ? quality : reply }),
  );
  const blueprint = (suffix: string) => JSON.stringify({
    systemSummary: `Round ${suffix}.`,
    roles: [{ id: `logic-${suffix}`, name: `Logic ${suffix}`, partId: 'src/core', paths: ['src/core'] }],
  });
  const review = (suffix: string) => JSON.stringify({
    approaches: [{ id: `rule-${suffix}`, title: `Rule ${suffix}`, files: ['src/ui/view.ts'], status: 'good' }],
    findings: [{
      kind: 'over_complicated', severity: 'watch', path: 'src/core/big.ts', quote: 'if (a && a) return;', quoteLine: 2,
      why: 'Repeats one check.', costToOwner: 'Slow to change.', simplerAlternative: 'Check once.',
    }],
  });
  const nextRound = async (round: number) => {
    write(repoDir, { 'src/ui/view.ts': `export const view = ${round};\n` });
    commit();
    await service.scan(30);
  };

  reply = blueprint('one');
  quality = review('one');
  await service.analyze(30);
  await nextRound(2);
  quality = review('two');
  const second = await service.analyze(30);
  expect(second.roles?.map((r) => r.id)).toEqual(['logic-one']);
  expect(second.patterns?.map((p) => p.id)).toEqual(['rule-two']);

  await nextRound(3);
  quality = '{}';
  await expect(service.analyze(30)).rejects.toThrow('invalid JSON');
  const kept = await service.get(30);
  expect(kept.review).toEqual(second.review);
  expect(kept.roles?.map((r) => r.id)).toEqual(['logic-one']);
  // A huge branchy file is no verdict of its own, so the AI's severity stands.
  expect(kept.findings.filter((f) => f.path === 'src/core/big.ts')).toMatchObject([{ severity: 'watch', why: 'Repeats one check.' }]);
});
