import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, test } from 'vitest';
import { ADAPTER_CAPABILITIES, legacyRecipeToConfig } from '@relay-v3/contract';
import { previewHost, saveRecipe, visit } from './fixture';

let host: Awaited<ReturnType<typeof previewHost>>;
let folders: string[] = [];
afterEach(async () => {
  await host.close();
  for (const folder of folders) rmSync(folder, { recursive: true, force: true });
  folders = [];
});

const NODE = `"${process.execPath}" -e`;
/** A plain web app (no Docker) answering with the folder it runs in and its PID, on the `$PORT` it is given; `/crash` ends it. */
const APP = `${NODE} "console.log('listening on ' + process.env.PORT); require('http').createServer((q, s) => q.url === '/crash' ? s.end('bye', () => process.exit(3)) : s.end('cwd ' + process.cwd() + ' pid ' + process.pid)).listen(process.env.PORT, '127.0.0.1')"`;
/** A process that never answers on its port. */
const SILENT = `${NODE} "setInterval(() => {}, 1000)"`;

const folder = (): string => {
  const made = realpathSync(mkdtempSync(join(tmpdir(), 'relay-preview-worktree-')));
  folders.push(made);
  return made;
};

test('a web-process preview runs the chosen worktree by its own child process, switches branch, pins and stops, beside a Web/Compose one', async () => {
  host = await previewHost();
  const { manager, sidecar, worktrees, store, url } = host;
  const main = { branch: 'main', path: '/projects/a' };
  const feat = { branch: 'feat', path: folder() };
  const fix = { branch: 'fix', path: folder() };
  worktrees.set('/projects/a', [main, feat, fix]);
  saveRecipe(manager, 'p-a', APP);

  // p-b keeps the default Web/Compose adapter
  await manager.control('p-b', { action: 'start' });

  await manager.control('p-a', { action: 'start', target: feat });
  expect(await manager.status('p-a')).toEqual({
    state: 'running',
    surface: 'web',
    capabilities: ADAPTER_CAPABILITIES['web-process'].capabilities,
    config: legacyRecipeToConfig(APP),
    url: 'https://p-a.preview.example.test/',
    pinned: false,
    services: [{ name: 'web', state: 'running' }],
    adapter: 'web-process',
    target: feat,
    targets: [main, feat, fix],
  });
  const first = await visit(url, '/', 'p-a.preview.example.test');
  expect(first).toMatch(new RegExp(`^cwd ${feat.path} pid \\d+$`));
  expect(await manager.answer('p-a', { type: 'preview.command', callId: 1, command: { tool: 'logs', input: { lines: 1 } } })).toMatchObject({
    answer: { output: { lines: [expect.stringMatching(/^listening on \d+$/)] } },
  });

  // a refresh restarts the same worktree as a new process
  await manager.control('p-a', { action: 'refresh' });
  const refreshed = await visit(url, '/', 'p-a.preview.example.test');
  expect(refreshed).toMatch(new RegExp(`^cwd ${feat.path} pid \\d+$`));
  expect(refreshed).not.toBe(first);

  // a restart keeps the adapter and switches to the worktree it names
  await manager.control('p-a', { action: 'restart', target: fix });
  expect(await visit(url, '/', 'p-a.preview.example.test')).toMatch(`cwd ${fix.path} pid`);
  expect(await manager.status('p-a')).toMatchObject({ adapter: 'web-process', target: fix });
  // a folder outside the project's worktrees, or arguments for a preview that is no console, are refused before the preview is touched
  await expect(manager.control('p-a', { action: 'restart', target: { branch: null, path: '/etc' } })).rejects.toMatchObject({ code: 'notFound' });
  await expect(manager.control('p-a', { action: 'restart', args: ['-v'] })).rejects.toMatchObject({ code: 'invalid' });
  expect(await manager.status('p-a')).toMatchObject({ state: 'running', adapter: 'web-process', target: fix });

  await manager.control('p-a', { action: 'pin', pinned: true });
  expect(store.previews.get('p-a')).toMatchObject({ state: 'running', pinned: true });

  await manager.control('p-a', { action: 'stop' });
  expect(await manager.status('p-a')).toMatchObject({ state: 'stopped', url: null, services: [], adapter: 'web-process' });
  expect(await visit(url, '/', 'p-a.preview.example.test')).toContain('not running');
  // every Web/Compose call went to p-b's preview: the web-process preview never reached the sidecar
  expect(sidecar.calls.every((call) => call.path.startsWith('/previews/p-b'))).toBe(true);
  expect(await manager.status('p-b')).toMatchObject({ state: 'running', adapter: 'web-compose', target: null });
});

test('a preview moved back to Web/Compose starts on its own checkout and leaves no local process behind', async () => {
  host = await previewHost();
  const { manager, sidecar, worktrees, url } = host;
  const feat = { branch: 'feat', path: folder() };
  worktrees.set('/projects/a', [{ branch: 'main', path: '/projects/a' }, feat]);
  saveRecipe(manager, 'p-a', APP);
  await manager.control('p-a', { action: 'start', target: feat });

  // a Compose config moves it there, on the own checkout (no folder sent), and stops the local process
  saveRecipe(manager, 'p-a', 'docker-compose.yml');
  await manager.control('p-a', { action: 'start' });
  expect(await manager.status('p-a')).toMatchObject({ state: 'running', adapter: 'web-compose', target: null });
  expect(await visit(url, '/', 'p-a.preview.example.test')).toMatch(/^A \//);
  // a later plain start keeps Web/Compose on the own checkout
  await manager.control('p-a', { action: 'restart' });
  expect(await manager.status('p-a')).toMatchObject({ state: 'running', adapter: 'web-compose', target: null });
  const starts = () => sidecar.calls.filter((call) => call.path === '/previews/p-a/start').map((call) => call.body);
  expect(starts().every((body) => !('folder' in body))).toBe(true);
  // a worktree is the sidecar's to vet: it is sent the folder
  await manager.control('p-a', { action: 'restart', target: feat });
  expect(starts().at(-1)).toMatchObject({ composeFile: 'docker-compose.yml', folder: feat.path });
});

test('a process that exits of itself is failed with its last output; one stopped while it starts is not', async () => {
  host = await previewHost();
  const { manager, store, worktrees, url } = host;
  const feat = { branch: 'feat', path: folder() };
  worktrees.set('/projects/a', [{ branch: 'main', path: '/projects/a' }, feat]);
  saveRecipe(manager, 'p-a', APP);
  await manager.control('p-a', { action: 'start', target: feat });

  // the direct child crashing is seen as a failure
  await visit(url, '/crash', 'p-a.preview.example.test');
  await expect.poll(async () => (await manager.status('p-a')).state).toBe('failed');
  expect(store.previews.get('p-a')).toMatchObject({ state: 'failed' });

  // a recipe that exits at once fails its start, with its last line even when it has no newline after it
  saveRecipe(manager, 'p-a', 'printf "no such app"; exit 4');
  await expect(manager.control('p-a', { action: 'start' })).rejects.toMatchObject({ code: 'failed', message: expect.stringMatching(/exited with 4: no such app$/) });
  expect(store.previews.get('p-a')).toMatchObject({ state: 'failed' });

  // stopped while it waits to answer: the start ends quietly and the preview is stopped, not failed
  saveRecipe(manager, 'p-a', SILENT);
  const starting = manager.control('p-a', { action: 'start' });
  await expect.poll(() => store.previews.get('p-a')?.state).toBe('starting');
  await manager.control('p-a', { action: 'stop' });
  await expect(starting).resolves.toBeUndefined();
  expect(await manager.status('p-a')).toMatchObject({ state: 'stopped' });
  expect(store.previews.get('p-a')).toMatchObject({ state: 'stopped' });
});

test('a service runs in its own folder under the checkout and with its own environment; a folder that leaves it is refused', async () => {
  host = await previewHost();
  const { manager, worktrees, url } = host;
  const feat = { branch: 'feat', path: folder() };
  mkdirSync(join(feat.path, 'app'));
  worktrees.set('/projects/a', [{ branch: 'main', path: '/projects/a' }, feat]);
  const service = (extra: object) => ({ name: 'web', command: APP.replace("'cwd '", "'env ' + process.env.GREETING + ' cwd '"), ...extra });
  manager.configure('p-a', { kind: 'web-process', services: [service({ cwd: 'app', env: { GREETING: 'hi' } })] });
  await manager.control('p-a', { action: 'start', target: feat });
  expect(await visit(url, '/', 'p-a.preview.example.test')).toMatch(new RegExp(`^env hi cwd ${join(feat.path, 'app')} pid`));

  manager.configure('p-a', { kind: 'web-process', services: [service({ cwd: '../elsewhere' })] });
  await expect(manager.control('p-a', { action: 'start', target: feat })).rejects.toMatchObject({ code: 'invalid', message: expect.stringContaining('outside the project') });
  // refused before the live process is halted, so it still runs
  expect(await manager.status('p-a')).toMatchObject({ state: 'running' });
});
