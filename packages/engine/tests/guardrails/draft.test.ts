import { subsystemOwners } from '@relay-v3/contract';
import { spawn } from 'node:child_process';
import { symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test, vi } from 'vitest';
import { commit, copyEmptyGitRepo, tempRepo } from '../_helpers/git';
import { draftOwners } from '../../src/guardrails/draft';

vi.mock('node:child_process', { spy: true });

test('owner-draft-scanner distinguishes deferral, unrecognized code and scan failure', async ({ onTestFinished }) => {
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
});

test('ordinary calls and test imports count as code without crowding out subsystem hints', async ({ onTestFinished }) => {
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
