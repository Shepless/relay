import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, onTestFinished, test } from 'vitest';
import { controlStore } from '../control/fixture';
import { PreviewManager } from './manager';

type Adapter = ConstructorParameters<typeof PreviewManager>[0]['adapters'][number];
type Read = Awaited<ReturnType<Adapter['status']>>;

const running: Read = { state: 'running', services: [] };
const flush = () => new Promise((resolve) => setImmediate(resolve));

test('a health check reads four previews at once, so a stalled one holds up no other, and never overlaps itself', async () => {
  const store = controlStore({ now: 1 });
  /** The status reads not yet answered, by project. */
  const reads = new Map<string, (read: Read) => void>();
  const asked: string[] = [];
  const adapter = {
    kind: 'console',
    surface: 'console',
    capabilities: { httpProxy: false, worktrees: false },
    start: async () => running,
    status: (projectId: string) => {
      asked.push(projectId);
      return new Promise<Read>((resolve) => reads.set(projectId, resolve));
    },
  } as unknown as Adapter;
  const manager = new PreviewManager({ store, adapters: [adapter], targets: async () => [], headCommit: async () => null, domain: null, idleMs: 60_000, now: () => 1 });
  const ids = [1, 2, 3, 4, 5, 6].map((n) => `p-${n}`);
  for (const [position, id] of ids.entries()) {
    store.projects.add({ id, name: id, path: `/projects/${id}`, position: position + 10 });
    manager.configure(id, { kind: 'console', name: 'job', command: 'node' });
    await manager.control(id, { action: 'start' });
  }
  const answer = async (id: string, read: Read = running) => {
    reads.get(id)!(read);
    reads.delete(id);
    await flush();
  };

  const check = manager.checkActive();
  expect(manager.checkActive()).toBe(check);
  await flush();
  expect(asked).toEqual(ids.slice(0, 4));

  // p-1 stays stalled while every other project is read and recorded
  await answer('p-2', { state: 'failed', services: [] });
  for (const id of ids.slice(2)) await answer(id);
  expect(asked).toEqual(ids);
  expect(store.previews.get('p-2')?.state).toBe('failed');

  await answer('p-1');
  await check;
});

test('a target spelled through a symlink starts the listed worktree; an unlisted, missing or relative path is refused', async () => {
  const root = mkdtempSync(join(tmpdir(), 'relay-alias-'));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  for (const dir of ['real/checkout', 'real/worktree', 'real/outside']) mkdirSync(join(root, dir), { recursive: true });
  symlinkSync(join(root, 'real'), join(root, 'alias'));
  const listed = [{ branch: 'main', path: join(root, 'real/checkout') }, { branch: 'x', path: join(root, 'real/worktree') }];
  const store = controlStore({ now: 1 });
  const folders: string[] = [];
  const adapter = {
    kind: 'console',
    surface: 'console',
    capabilities: { httpProxy: false, worktrees: true },
    start: async (_: string, request: { folder: string }) => (folders.push(request.folder), running),
    stop: async (): Promise<Read> => ({ state: 'stopped', services: [] }),
  } as unknown as Adapter;
  const manager = new PreviewManager({ store, adapters: [adapter], targets: async () => listed, headCommit: async () => null, domain: null, idleMs: 60_000, now: () => 1 });
  store.projects.add({ id: 'p-1', name: 'p', path: listed[0]!.path, position: 10 });
  manager.configure('p-1', { kind: 'console', name: 'job', command: 'node' });
  const start = (path: string) => manager.control('p-1', { action: 'start', target: { branch: null, path } });

  await start(join(root, 'alias/worktree'));
  for (const path of [join(root, 'alias/outside'), join(root, 'alias/missing'), 'real/worktree']) {
    await expect(start(path)).rejects.toThrow('is not a worktree of this project');
  }
  expect(folders).toEqual([listed[1]!.path]);
});

test('a targeted stop ends only the preview showing that worktree, and a start falls back to the main checkout once its worktree is gone', async () => {
  const main = { branch: 'main', path: '/repo' };
  const work = { branch: 'pair/x', path: '/repo-work' };
  let listed = [main, work];
  const store = controlStore({ now: 1 });
  const folders: string[] = [];
  let stops = 0;
  const adapter = {
    kind: 'console',
    surface: 'console',
    capabilities: { httpProxy: false, worktrees: true },
    start: async (_: string, request: { folder: string }) => (folders.push(request.folder), running),
    stop: async (): Promise<Read> => (stops++, { state: 'stopped', services: [] }),
  } as unknown as Adapter;
  const manager = new PreviewManager({ store, adapters: [adapter], targets: async () => listed, headCommit: async () => null, domain: null, idleMs: 60_000, now: () => 1 });
  store.projects.add({ id: 'p-1', name: 'p', path: main.path, position: 10 });
  manager.configure('p-1', { kind: 'console', name: 'job', command: 'node' });

  await manager.control('p-1', { action: 'start', target: work });
  await manager.control('p-1', { action: 'stop', onlyOn: '/elsewhere' });
  expect(stops).toBe(0);
  await manager.control('p-1', { action: 'stop', onlyOn: work.path });
  expect(stops).toBe(1);

  await manager.control('p-1', { action: 'start' });
  listed = [main];
  await manager.control('p-1', { action: 'restart' });
  expect(folders).toEqual([work.path, work.path, main.path]);
});
