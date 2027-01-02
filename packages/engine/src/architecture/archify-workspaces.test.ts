import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { archifyDiagramView } from '@relay-v3/contract';
import { afterEach, expect, test } from 'vitest';
import { buildArchifyWorkspace } from './archify-pure';
import { analyzeLanguage, runArchifyStaticScan } from './archify-worker';

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makeRepo(files: Readonly<Record<string, string>>): string {
  const root = mkdtempSync(join(tmpdir(), 'relay-archify-ws-'));
  dirs.push(root);
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
  return root;
}

const manifest = (name: string, rest: object = {}) => JSON.stringify({ name, type: 'module', ...rest });

const WORKSPACE = {
  'package.json': manifest('demo', { private: true, workspaces: ['packages/*'] }),
  'packages/core/package.json': manifest('@demo/core', {
    exports: {
      '.': { types: './dist/index.d.ts', import: './dist/index.js' },
      './subpath': './src/subpath.ts',
      './features/*': './dist/features/*.js',
    },
  }),
  'packages/core/src/index.ts': 'export const core = 1;\n',
  'packages/core/src/subpath.ts': 'export const sub = 2;\n',
  'packages/core/src/features/auth.ts': 'export const auth = 3;\n',
  'packages/core/src/secret.ts': 'export const secret = 4;\n',
  'packages/plain/package.json': manifest('plain', { main: 'lib/main.js' }),
  'packages/plain/lib/main.js': 'export const plain = 1;\n',
  'packages/plain/lib/extra.js': 'export const extra = 1;\n',
  'packages/web/package.json': manifest('@demo/web'),
  'packages/web/src/app.ts': [
    "import { core } from '@demo/core';",
    "import { sub } from '@demo/core/subpath';",
    "import { auth } from '@demo/core/features/auth';",
    "import { plain } from 'plain';",
    "import { extra } from 'plain/lib/extra';",
    "import { secret } from '@demo/core/secret';",
    "import React from 'react';",
    "import { z } from 'zod';",
    'export const app = [core, sub, auth, plain, extra, secret, React, z];',
    '',
  ].join('\n'),
};

test('local package imports resolve without node_modules and everything else stays external', () => {
  const root = makeRepo(WORKSPACE);
  // Building the map validates the linked facts against Archify's strict schemas and throws on any error.
  const { callIndex, graph } = analyzeLanguage(root, 'ts');

  expect(Object.fromEntries(callIndex.imports.map((row) => [row.line, row.to]))).toEqual({
    1: 'packages/core/src/index.ts',
    2: 'packages/core/src/subpath.ts',
    3: 'packages/core/src/features/auth.ts',
    4: 'packages/plain/lib/main.js',
    5: 'packages/plain/lib/extra.js',
  });
  // Lines 6 to 8: a subpath `exports` does not list, and two third-party packages.
  expect(graph).toMatchObject({ unresolved: { external: 3 } });
});

test('a local package that tsconfig paths point at a declaration file still links to its source', () => {
  const root = makeRepo({
    'package.json': manifest('demo', { private: true, workspaces: ['packages/*'] }),
    'tsconfig.json': JSON.stringify({
      compilerOptions: { module: 'ESNext', moduleResolution: 'Bundler', paths: { '@demo/core': ['./types/core.d.ts'] } },
      include: ['packages'],
    }),
    'types/core.d.ts': 'export declare const core: number;\n',
    'packages/core/package.json': manifest('@demo/core', { exports: './src/index.ts' }),
    'packages/core/src/index.ts': 'export const core = 1;\n',
    'packages/web/package.json': manifest('@demo/web'),
    'packages/web/src/app.ts': "import { core } from '@demo/core';\nexport const app = core;\n",
  });
  // Archify counts this import as unknown, not external, and rejects facts whose counts do not add up.
  const { callIndex, graph } = analyzeLanguage(root, 'ts');

  expect(callIndex.imports.map((row) => row.to)).toEqual(['packages/core/src/index.ts']);
  expect(graph).toMatchObject({ unresolved: { external: 0, unknown: 0, outside: 0, opaque: 0 } });
});

test('a scan of a pinned commit draws arrows between packages with their counts', () => {
  const root = makeRepo(WORKSPACE);
  const git = (...args: string[]) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
  git('init', '-q', '-b', 'main');
  git('add', '.');
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.com', '-c', 'commit.gpgsign=false', 'commit', '-qm', 'init');

  const { scan } = runArchifyStaticScan({ repoDir: root, commitSha: git('rev-parse', 'HEAD') });
  const { diagram } = buildArchifyWorkspace({
    scan, owners: [], ownersConfigured: false, decisions: new Map(), scopeId: null, focusId: null, now: 1,
  });

  archifyDiagramView.parse(diagram);
  expect(Object.fromEntries(scan.moduleGraph.modules.map((m) => [m.path, [m.fanIn, m.fanOut]]))).toMatchObject({
    'packages/web/src': [0, 3],
    'packages/core/src': [1, 0],
    'packages/core/src/features': [1, 0],
    'packages/plain': [1, 0],
  });
  expect(diagram.routes.map((route) => route.id).sort()).toEqual(['packages/web->packages/core', 'packages/web->packages/plain']);
});
