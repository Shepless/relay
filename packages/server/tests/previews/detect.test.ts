import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, expect, test, describe } from 'vitest';
import { detectProjectStack } from '../../src/previews/detect';
import { execFileSync } from 'node:child_process';
import { gitWorktrees, headCommit } from '../../src/previews/targets';

const roots: string[] = [];
afterEach(() => roots.splice(0).forEach((root) => rmSync(root, { recursive: true, force: true })));

/** A checkout holding `files` (path → text; a path ending in `/` is an empty folder), scanned at a fixed clock. */
function scan(files: Readonly<Record<string, string>>) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'relay-detect-')));
  roots.push(root);
  for (const [path, text] of Object.entries(files)) {
    if (path.endsWith('/')) mkdirSync(join(root, path), { recursive: true });
    else {
      mkdirSync(dirname(join(root, path)), { recursive: true });
      writeFileSync(join(root, path), text);
    }
  }
  return detectProjectStack(root, () => 1234);
}

const pkg = (fields: Record<string, unknown>): string => JSON.stringify(fields);
/** The icon, role and command of each item, which is what a screen draws and a preview runs. */
const brief = (items: readonly { stackIcon: string; role: string; command: string }[]) => items.map(({ stackIcon, role, command }) => ({ stackIcon, role, command }));

test('a Node monorepo suggests its frontend as the entry and its API beside it, each in its own folder on $PORT', async () => {
  const found = await scan({
    'package.json': pkg({ name: 'shop', workspaces: ['apps/*', 'packages/*'], devDependencies: { typescript: '5' } }),
    'apps/web/package.json': pkg({ name: '@shop/web', dependencies: { next: '15', react: '19' }, scripts: { dev: 'next dev' } }),
    'apps/api/package.json': pkg({ name: '@shop/api', dependencies: { express: '5' }, scripts: { start: 'node server.js' } }),
    'packages/ui/package.json': pkg({ name: '@shop/ui', dependencies: { react: '19' } }),
    'apps/node_modules/leftpad/package.json': pkg({ scripts: { dev: 'x' } }),
  });
  expect(brief(found.items)).toEqual([
    { stackIcon: 'express', role: 'http_entry', command: 'npm run start' },
    { stackIcon: 'nextjs', role: 'http_entry', command: 'npm run dev' },
  ]);
  expect(found).toMatchObject({ source: 'apps/api/package.json', detectedAt: 1234 });
  expect(found.suggested).toEqual({
    kind: 'web-process',
    devBridge: true,
    services: [
      { name: 'web', command: 'npm run dev', port: 'auto', cwd: 'apps/web', entry: true },
      { name: 'api', command: 'npm run start', port: 'auto', cwd: 'apps/api' },
    ],
  });
});

test('dev servers that ignore $PORT are told it, with the package manager the lockfile names', async () => {
  const { items } = await scan({
    'package.json': pkg({ devDependencies: { vite: '6' }, scripts: { dev: 'vite' } }),
    'bun.lock': '',
    'web/package.json': pkg({ dependencies: { '@angular/core': '19' }, scripts: { start: 'ng serve' } }),
  });
  expect(items.map((item) => item.command)).toEqual([
    'bun run dev --port $PORT --host 127.0.0.1',
    'bun run start --port $PORT --host 127.0.0.1',
  ]);
});

test.each([
  [{ start: 'npm run build && node dist', 'start:dev': 'nest start --watch' }, 'start:dev'],
  [{ build: 'tsc', start: 'npm run build && node dist', watch: 'tsx watch src/server.ts' }, 'watch'],
  [{ start: 'node server.js', serve: 'nodemon server.js' }, 'serve'],
  [{ dev: 'npm run build && node dist', start: 'vite' }, 'start'],
  [{ start: 'node server.js', watch: 'tsc --watch' }, 'start'],
  [{ start: 'npm run build && node dist' }, 'start'],
  [{ dev: 'npm run build:css && next dev', start: 'next start' }, 'dev'],
  [{ dev: 'pnpm run build:packages && vite', start: 'node dist/server.js' }, 'dev'],
  [{ dev: 'rm -rf build && tsx watch src/index.ts', start: 'node build/index.js' }, 'dev'],
  [{ dev: 'tsc --build && nodemon dist/x.js', start: 'node dist/x.js' }, 'dev'],
  [{ 'start:dev': 'npm run build:libs && nest start --watch', start: 'node dist/main' }, 'start:dev'],
  [{ dev: 'vite build --config vite.config.ts && node dist', start: 'node server.js' }, 'start'],
])('a hot-reloading script wins over building and starting: %o runs %s', async (scripts, script) => {
  const { items } = await scan({ 'package.json': pkg({ dependencies: { express: '5' }, scripts }) });
  expect(items[0]?.command).toBe(`npm run ${script}`);
});

test('a Compose file suggests web-compose with its first published app service, and names the data stores beside it', async () => {
  const found = await scan({
    'docker-compose.yml': [
      'name: shop', 'services:', '  db:', '    image: postgres:16', '  cache: # sessions', '    image: "redis:7"', '  mongo:', '    image: mongo:8',
      '  web:', '    build: .', '    ports:', '      - "3000:3000"', 'volumes:', '  data: {}',
    ].join('\n'),
  });
  expect(found.items).toEqual([{
    id: 'app', name: 'docker-compose.yml', framework: 'Docker Compose', stackIcon: 'docker', cwd: '', command: 'docker compose -f docker-compose.yml up', port: null, role: 'compose',
    detail: '4 services: db, cache, mongo, web · postgres, redis, mongodb',
  }]);
  expect(found.suggested).toEqual({ kind: 'web-compose', composeFile: 'docker-compose.yml', primaryService: 'web', devBridge: true });
});

test('Compose is preferred where the stack is not Node: a preview file always, any Compose file beside only non-Node stacks, never beside Node', async () => {
  const compose = ['services:', '  api:', '    build: .', '    ports:', '      - "8000:8000"'].join('\n');
  const preview = await scan({ 'package.json': pkg({ dependencies: { next: '15' }, scripts: { dev: 'next dev' } }), 'docker-compose.yml': compose, 'docker-compose.preview.yml': compose });
  expect(preview.suggested).toEqual({ kind: 'web-compose', composeFile: 'docker-compose.preview.yml', primaryService: 'api', devBridge: true });
  const first = await scan({ 'pyproject.toml': '[project]\ndependencies = ["fastapi"]\n', 'compose.yml': compose, 'compose.preview.yml': compose });
  expect(first.suggested).toMatchObject({ kind: 'web-compose', composeFile: 'compose.preview.yml' });
  const python = await scan({ 'pyproject.toml': '[project]\ndependencies = ["fastapi"]\n', 'docker-compose.yml': compose });
  expect(python.suggested).toEqual({ kind: 'web-compose', composeFile: 'docker-compose.yml', primaryService: 'api', devBridge: true });
  const node = await scan({ 'package.json': pkg({ dependencies: { express: '5' }, scripts: { start: 'node s.js' } }), 'docker-compose.yml': compose });
  expect(node.suggested).toMatchObject({ kind: 'web-process' });
});

test('Python projects are told apart by framework, each with a command that serves on $PORT', async () => {
  const found = await scan({
    'backend/requirements.txt': 'fastapi==0.115\nuvicorn\n',
    'backend/app/main.py': '',
    'api/manage.py': '',
    'api/requirements.txt': 'Django\n',
    'server/pyproject.toml': '[project]\ndependencies = ["flask>=3"]\n',
    'client/requirements.txt': 'fastapi-utils\n',
  });
  expect(brief(found.items)).toEqual([
    { stackIcon: 'django', role: 'http_entry', command: 'python manage.py runserver 127.0.0.1:$PORT' },
    { stackIcon: 'fastapi', role: 'http_entry', command: 'python -m uvicorn app.main:app --host 127.0.0.1 --port $PORT --reload' },
    { stackIcon: 'flask', role: 'http_entry', command: 'python -m flask run --host 127.0.0.1 --port $PORT' },
  ]);
});

test('Go, Rust and Tauri: a server framework makes an HTTP entry, a bare binary a console, and a desktop shell is listed but never suggested', async () => {
  const found = await scan({
    'go.mod': 'module x\nrequire github.com/gin-gonic/gin v1\n',
    'main.go': 'package main',
    'services/tool/go.mod': 'module tool\n',
    'services/tool/cmd/run/main.go': 'package main',
    'services/engine/Cargo.toml': '[package]\nname = "engine"\n',
    'services/site/Cargo.toml': '[package]\nname = "site"\n[dependencies]\naxum = "0.8"\n',
    'services/ws/Cargo.toml': '[workspace]\nmembers = ["a"]\n',
    'apps/desktop/package.json': pkg({ devDependencies: { vite: '6' }, scripts: { dev: 'vite', tauri: 'tauri' } }),
    'apps/desktop/src-tauri/Cargo.toml': '[package]\nname = "desktop"\n',
  });
  expect(found.items.map((item) => [item.stackIcon, item.role, item.command])).toEqual([
    ['go', 'http_entry', 'go run .'],
    ['vite', 'http_entry', 'npm run dev -- --port $PORT --host 127.0.0.1'],
    ['tauri', 'process', 'cargo tauri dev'],
    ['rust', 'console', 'cargo run'],
    ['rust', 'http_entry', 'cargo run'],
    ['go', 'console', 'go run ./cmd/run'],
  ]);
  expect(found.suggested).toMatchObject({ kind: 'web-process', services: [{ name: 'desktop', entry: true }, { name: 'app' }, { name: 'site' }] });
});

test('mobile projects: Flutter and Expo run on the web, native Android and iOS are listed only, and a JS project owns its android folder', async () => {
  const found = await scan({
    'apps/flutter/pubspec.yaml': 'name: a\ndependencies:\n  flutter:\n    sdk: flutter\n',
    'apps/flutter/android/': '',
    'apps/expo/package.json': pkg({ dependencies: { expo: '53', 'react-native': '0.79' }, scripts: { start: 'expo start' } }),
    'apps/expo/android/': '',
    'apps/rn/package.json': pkg({ dependencies: { 'react-native': '0.79' }, scripts: { start: 'react-native start' } }),
    'apps/droid/android/': '',
    'apps/phone/Phone.xcodeproj/': '',
  });
  expect(found.items.map((item) => [item.cwd, item.stackIcon, item.role])).toEqual([
    ['apps/droid', 'android', 'process'], ['apps/expo', 'expo', 'http_entry'], ['apps/flutter', 'flutter', 'http_entry'],
    ['apps/phone', 'ios', 'process'], ['apps/rn', 'react-native', 'process'],
  ]);
  expect(found.suggested).toMatchObject({ kind: 'web-process', services: [{ name: 'expo', command: 'npx expo start --web --port $PORT', entry: true }, { name: 'flutter' }] });
});

test('a worker or CLI becomes a console suggestion only when nothing serves a page', async () => {
  const found = await scan({
    'package.json': pkg({ name: 'jobs', scripts: { worker: 'node jobs.js' } }),
    'cli/package.json': pkg({ bin: { tool: 'bin/tool.js' } }),
  });
  expect(brief(found.items)).toEqual([{ stackIcon: 'terminal', role: 'console', command: 'npm run worker' }]);
  expect(found.suggested).toEqual({ kind: 'console', name: 'app', command: 'npm run worker' });
});

test('a package with a bin is a CLI console even with a start script, unless an HTTP framework serves it', async () => {
  const cli = await scan({ 'package.json': pkg({ name: 'tool', bin: { tool: 'cli.mjs' }, scripts: { start: 'node cli.mjs' } }) });
  expect(cli.items).toMatchObject([{ stackIcon: 'terminal', role: 'console', framework: 'CLI', command: 'node cli.mjs', port: null }]);
  expect(cli.suggested).toEqual({ kind: 'console', name: 'app', command: 'node cli.mjs' });
  const web = await scan({ 'package.json': pkg({ name: 'site', bin: 'cli.mjs', dependencies: { express: '5' }, scripts: { start: 'node server.js' } }) });
  expect(brief(web.items)).toEqual([{ stackIcon: 'express', role: 'http_entry', command: 'npm run start' }]);
  expect(web.suggested).toMatchObject({ kind: 'web-process' });
});

test('the scan stays within its bounds: 24 subfolders, 64 KB a manifest, no build output or linked folder', async () => {
  const files: Record<string, string> = {
    'package.json': pkg({ name: 'big', scripts: { dev: 'x' }, padding: 'x'.repeat(64 * 1024) }),
    'apps/dist/package.json': pkg({ scripts: { dev: 'x' } }),
  };
  for (let n = 0; n < 30; n++) files[`apps/svc${String(n).padStart(2, '0')}/package.json`] = pkg({ scripts: { dev: 'node s.js' } });
  const found = await scan(files);
  expect(found.items).toHaveLength(24);
  expect(found.items.map((item) => item.cwd)).toEqual(Array.from({ length: 24 }, (_, n) => `apps/svc${String(n).padStart(2, '0')}`));
  // only eight services run together: the entry first, then the rest in order
  const { suggested } = found;
  expect(suggested?.kind === 'web-process' ? suggested.services.map((service) => service.name) : null).toEqual(Array.from({ length: 8 }, (_, n) => `svc0${n}`));
});

test('a checkout with nothing recognisable, or no folder at all, finds nothing', async () => {
  await expect(scan({ 'README.md': '# hi', 'package.json': '{ not json', 'lib/package.json': pkg({ scripts: { dev: 'x' } }) })).resolves.toEqual({ source: 'none', detectedAt: 1234, items: [], suggested: null });
  await expect(detectProjectStack('/nonexistent/relay-detect', () => 1)).resolves.toMatchObject({ source: 'none', suggested: null });
});

describe('targets', () => {
  let root = '';
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  const git = (cwd: string, ...args: string[]): void => {
    execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'init.defaultBranch=main', ...args], { cwd, stdio: 'ignore' });
  };

  test('a project lists its own checkout first, then each linked worktree with its branch (null when detached)', async () => {
    root = realpathSync(mkdtempSync(join(tmpdir(), 'relay-targets-')));
    const repo = join(root, 'repo');
    git(root, 'init', repo);
    git(repo, 'commit', '--allow-empty', '-m', 'first');
    git(repo, 'worktree', 'add', '-b', 'feat', join(root, 'feat'));
    git(repo, 'worktree', 'add', '--detach', join(root, 'look'));

    expect(await gitWorktrees(repo)).toEqual([
      { branch: 'main', path: repo },
      { branch: 'feat', path: join(root, 'feat') },
      { branch: null, path: join(root, 'look') },
    ]);
    expect(await gitWorktrees(root)).toEqual([]);
  });

  test('a checkout\'s HEAD is its short commit, moving with each new commit, and null outside a git checkout', async () => {
    root = realpathSync(mkdtempSync(join(tmpdir(), 'relay-head-')));
    const repo = join(root, 'repo');
    git(root, 'init', repo);
    git(repo, 'commit', '--allow-empty', '-m', 'first');
    const first = await headCommit(repo);
    expect(first).toBe(execFileSync('git', ['rev-parse', '--short', 'HEAD'], { cwd: repo, encoding: 'utf8' }).trim());
    git(repo, 'commit', '--allow-empty', '-m', 'second');
    const second = await headCommit(repo);
    expect(second).toMatch(/^[0-9a-f]{7,}$/);
    expect(second).not.toBe(first);
    expect(await headCommit(root)).toBeNull();
  });

  test('a slice worktree names its slice from its branch (or its own trailed commit), and is labelled by its commit subject once the Slice trailer matches', async () => {
    root = realpathSync(mkdtempSync(join(tmpdir(), 'relay-slice-')));
    const repo = join(root, 'repo');
    const sliceId = '1f5d86d6-0c3a-4b7e-8d2f-9a1b2c3d4e5f';
    git(root, 'init', repo);
    git(repo, 'commit', '--allow-empty', '-m', 'first');
    git(repo, 'worktree', 'add', '-b', `relay/${sliceId}/run1`, join(root, 'fresh'));
    git(repo, 'worktree', 'add', '-b', `relay/slice-${sliceId.slice(0, 8)}`, join(root, 'built'));
    git(join(root, 'built'), 'commit', '--allow-empty', '-m', 'Add the thing', '-m', `Slice: ${sliceId}`);
    // A human-friendly branch names its slice only by a trailed commit of its own, never one inherited from its base.
    git(repo, 'commit', '--allow-empty', '-m', 'Landed earlier', '-m', 'Slice: 99999999-0000-4000-8000-000000000000');
    git(repo, 'worktree', 'add', '-b', 'quick/fix-the-header', join(root, 'friendly'));
    git(repo, 'worktree', 'add', '-b', 'M42/ENG-1/fresh', join(root, 'unbuilt'));
    git(join(root, 'friendly'), 'commit', '--allow-empty', '-m', 'Fix the header', '-m', `Slice: ${sliceId}`);

    const targets = await gitWorktrees(repo);
    expect(targets.find((each) => each.path === join(root, 'fresh'))).toEqual({ branch: `relay/${sliceId}/run1`, path: join(root, 'fresh'), sliceId: '1f5d86d6-0c3a-4b7e-8d2f-9a1b2c3d4e5f' });
    expect(targets.find((each) => each.path === join(root, 'built'))).toEqual({ branch: `relay/slice-1f5d86d6`, path: join(root, 'built'), sliceId, label: 'Add the thing' });
    expect(targets.find((each) => each.path === join(root, 'friendly'))).toEqual({ branch: 'quick/fix-the-header', path: join(root, 'friendly'), sliceId, label: 'Fix the header' });
    expect(targets.find((each) => each.path === join(root, 'unbuilt'))).toEqual({ branch: 'M42/ENG-1/fresh', path: join(root, 'unbuilt') });
    expect(targets[0]).toEqual({ branch: 'main', path: repo });
  });
});
