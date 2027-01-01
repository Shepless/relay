import { previewSlotKey, type SessionId } from '@relay-v3/contract';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, onTestFinished, test } from 'vitest';
import { controlStore } from '../control/fixture';
import type { RunCommand } from '../updater/commands';
import { LocalComposeBackend } from './local-compose';
import { PreviewManager } from './manager';
import { WebComposeAdapter } from './web-compose';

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

const workspace = '0efb884a-2222-4333-8444-555555555555' as SessionId;
const sibling = '0efb884a-2222-4333-8444-555555555556' as SessionId;

/** A Docker that keeps what each `compose up` started, under its Compose project, until that project's `down`. */
function composeHost(worktree: string) {
  const running = new Map<string, { slot: string; file: string; port: number }>();
  let port = 3000;
  const after = (args: readonly string[], flag: string) => args.flatMap((arg, at) => (args[at - 1] === flag ? [arg] : []));
  const answer = (cmd: string, args: readonly string[]): string => {
    if (cmd === 'git') return `worktree ${worktree}\n`;
    if (args[0] === 'ps') {
      const up = running.get(after(args, '--filter')[0]!.replace('label=com.docker.compose.project=', ''));
      return up ? JSON.stringify({ id: 'a'.repeat(12), state: 'running', status: 'Up', ports: `0.0.0.0:${up.port}->80/tcp`, service: 'web', preview: 'true', project: up.slot, primary: '' }) : '';
    }
    const name = after(args, '-p')[0]!;
    if (args.includes('config')) return 'web\n';
    if (args.includes('up')) {
      const [file, override] = after(args, '-f');
      const { services } = JSON.parse(readFileSync(override!, 'utf8')) as { services: { web: { labels: Record<string, string> } } };
      running.set(name, { slot: services.web.labels['relay.preview.project']!, file: file!, port: ++port });
    }
    if (args.includes('down')) running.delete(name);
    return '';
  };
  const run: RunCommand = async (cmd, args) => ({ code: 0, output: answer(cmd, args) });
  return { run, running };
}

/** A manager on the production Compose backend, with only Docker and git scripted. */
function workspaceHost() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'relay-slots-')));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const project = 'p-1';
  const checkout = join(root, 'checkout');
  const worktree = join(root, 'worktrees', project, 'pair');
  for (const dir of [checkout, worktree]) {
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'compose.yml'), 'services: {}\n');
  }
  const { run, running: containers } = composeHost(worktree);
  const store = controlStore({ now: 1 });
  store.projects.add({ id: project, name: 'A', path: checkout, position: 10 });
  const backend = new LocalComposeBackend({
    run,
    projectPath: (id) => store.projects.get(id)?.path ?? null,
    worktreesRoot: (id) => join(root, 'worktrees', id),
    isReady: () => true,
  });
  const target = { branch: 'pair/x', path: worktree };
  const manager = new PreviewManager({
    store, adapters: [new WebComposeAdapter({ mode: 'local', backend })], targets: async () => [{ branch: 'main', path: checkout }, target],
    headCommit: async () => null, domain: null, idleMs: 60_000, now: () => 1,
  });
  manager.configure(project, { kind: 'web-compose', composeFile: 'compose.yml' });
  const upstream = (sessionId: SessionId) => manager.answer(project, {
    type: 'preview.command', callId: 1, command: { tool: 'upstream', input: { sessionId } },
  });
  const stop = async (sessionId: SessionId) => {
    const reply = await manager.answer(project, {
      type: 'preview.command', callId: 2, command: { tool: 'control', input: { action: 'stop', sessionId } },
    });
    expect(reply.type).toBe('preview.answer');
  };
  const start = (sessionId?: SessionId) => manager.control(project, { action: 'start', ...(sessionId && { sessionId, target }) });
  /** What Docker runs for a slot, by the Compose project it must be under. */
  const container = (sessionId?: SessionId) => containers.get(`relay-preview-${project}${sessionId ? `-${sessionId}` : ''}`);
  return { manager, project, checkout, worktree, start, stop, upstream, container };
}

test('workspace annotations see their own running page even when main is stopped, and never borrow main', async () => {
  const { manager, project, start, stop, upstream, container } = workspaceHost();
  await start(workspace);
  expect((await manager.status(project)).state).toBe('stopped');
  expect(await upstream(workspace)).toMatchObject({ answer: { output: { upstream: `http://127.0.0.1:${container(workspace)!.port}`, surface: 'web' } } });
  await stop(workspace);
  await start();
  expect(await upstream(workspace)).toMatchObject({ answer: { output: { upstream: null, url: null } } });
});

test('workspace cleanup leaves main and a sibling running, including when the requested slot never started', async () => {
  const { manager, project, checkout, worktree, start, stop, upstream, container } = workspaceHost();
  await start();
  await start(sibling);
  await stop(workspace);
  expect((await manager.status(project)).state).toBe('running');
  await start(workspace);
  expect(container()).toMatchObject({ slot: project, file: join(checkout, 'compose.yml') });
  expect(container(workspace)).toMatchObject({ slot: previewSlotKey(project, workspace), file: join(worktree, 'compose.yml') });
  await stop(workspace);
  expect(container(workspace)).toBeUndefined();
  expect(await upstream(workspace)).toMatchObject({ answer: { output: { upstream: null } } });
  expect(await upstream(sibling)).toMatchObject({ answer: { output: { upstream: `http://127.0.0.1:${container(sibling)!.port}` } } });
  expect((await manager.status(project)).state).toBe('running');
});
