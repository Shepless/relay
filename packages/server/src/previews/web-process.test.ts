import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, test } from 'vitest';
import { previewHost, visit } from './fixture';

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
  manager.saveRecipe('p-a', APP);

  // p-b keeps the default Web/Compose adapter
  await manager.control('p-b', { action: 'start' });

  await manager.control('p-a', { action: 'start', adapter: 'web-process', target: feat });
  expect(await manager.status('p-a')).toEqual({
    state: 'running',
    url: 'https://p-a.preview.example.test/',
    pinned: false,
    services: [{ name: 'web', state: 'running' }],
    adapter: 'web-process',
    target: feat,
    targets: [main, feat, fix],
    recipe: APP,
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
  // a folder outside the project's worktrees, or a worktree Web/Compose cannot run, is refused before the preview is touched
  await expect(manager.control('p-a', { action: 'restart', target: { branch: null, path: '/etc' } })).rejects.toMatchObject({ code: 'notFound' });
  await expect(manager.control('p-a', { action: 'restart', adapter: 'web-compose', target: feat })).rejects.toMatchObject({ code: 'invalid' });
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
  const { manager, worktrees, url } = host;
  const feat = { branch: 'feat', path: folder() };
  worktrees.set('/projects/a', [{ branch: 'main', path: '/projects/a' }, feat]);
  manager.saveRecipe('p-a', APP);
  await manager.control('p-a', { action: 'start', adapter: 'web-process', target: feat });

  await manager.control('p-a', { action: 'start', adapter: 'web-compose' });
  expect(await manager.status('p-a')).toMatchObject({ state: 'running', adapter: 'web-compose', target: null });
  expect(await visit(url, '/', 'p-a.preview.example.test')).toMatch(/^A \//);
  // a later plain start keeps Web/Compose on the own checkout
  await manager.control('p-a', { action: 'restart' });
  expect(await manager.status('p-a')).toMatchObject({ state: 'running', adapter: 'web-compose', target: null });
});

test('a process that exits of itself is failed with its last output; one stopped while it starts is not', async () => {
  host = await previewHost();
  const { manager, store, worktrees, url } = host;
  const feat = { branch: 'feat', path: folder() };
  worktrees.set('/projects/a', [{ branch: 'main', path: '/projects/a' }, feat]);
  manager.saveRecipe('p-a', APP);
  await manager.control('p-a', { action: 'start', adapter: 'web-process', target: feat });

  // the direct child crashing is seen as a failure
  await visit(url, '/crash', 'p-a.preview.example.test');
  await expect.poll(async () => (await manager.status('p-a')).state).toBe('failed');
  expect(store.previews.get('p-a')).toMatchObject({ state: 'failed' });

  // a recipe that exits at once fails its start, with its last line even when it has no newline after it
  manager.saveRecipe('p-a', 'printf "no such app"; exit 4');
  await expect(manager.control('p-a', { action: 'start' })).rejects.toMatchObject({ code: 'failed', message: expect.stringMatching(/exited with 4: no such app$/) });
  expect(store.previews.get('p-a')).toMatchObject({ state: 'failed' });

  // stopped while it waits to answer: the start ends quietly and the preview is stopped, not failed
  manager.saveRecipe('p-a', SILENT);
  const starting = manager.control('p-a', { action: 'start' });
  await expect.poll(() => store.previews.get('p-a')?.state).toBe('starting');
  await manager.control('p-a', { action: 'stop' });
  await expect(starting).resolves.toBeUndefined();
  expect(await manager.status('p-a')).toMatchObject({ state: 'stopped' });
  expect(store.previews.get('p-a')).toMatchObject({ state: 'stopped' });
});
