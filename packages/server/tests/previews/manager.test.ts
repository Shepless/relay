import { previewSlotKey, splitDetails, type PreviewConfig, type SessionId } from '@relay-v3/contract';
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingHttpHeaders } from 'node:http';
import { createServer as createNetServer, type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { expect, onTestFinished, test, vi } from 'vitest';
import { openGlobalStore } from '@relay-v3/storage';
import { controlStore } from '../control/fixture';
import type { RunCommand } from '../../src/updater/commands';
import { scriptedDocker } from '../updater/fixture';
import { APP, CATALOG_WITH_PROVIDER, IDLE_MS, NODE, SILENT, TOKEN, previewHost, saveRecipe, visit } from './fixture';
import { ConsoleAdapter } from '../../src/previews/console';
import { detectProjectStack } from '../../src/previews/detect';
import { PreviewError } from '../../src/previews/errors';
import { ExternalAdapter } from '../../src/previews/external';
import { dockerRunner, LocalComposeBackend } from '../../src/previews/local-compose';
import { freePorts } from '../../src/previews/local-process';
import { PreviewManager } from '../../src/previews/manager';
import { gitWorktrees } from '../../src/previews/targets';
import { WebComposeAdapter } from '../../src/previews/web-compose';
import { WebProcessAdapter } from '../../src/previews/web-process';

type Adapter = ConstructorParameters<typeof PreviewManager>[0]['adapters'][number];
type Read = Awaited<ReturnType<Adapter['status']>>;

const running: Read = { state: 'running', services: [] };
const flush = () => new Promise((resolve) => setImmediate(resolve));

/** A manager over a console adapter whose start is still coming up; `state` is what its next read says. */
async function comingUp() {
  vi.useFakeTimers();
  onTestFinished(() => { vi.useRealTimers(); });
  const store = controlStore({ now: 1 });
  store.projects.add({ id: 'p-1', name: 'A', path: '/projects/coming-up', position: 10 });
  const read = { state: 'starting' as Read['state'] };
  const changed: string[] = [];
  const adapter = {
    kind: 'console', surface: 'console', capabilities: { httpProxy: false, worktrees: false },
    start: async () => ({ state: 'starting', services: [] }),
    status: async () => ({ state: read.state, services: [] }),
    stop: async () => ({ state: 'stopped', services: [] }),
  } as unknown as Adapter;
  const manager = new PreviewManager({
    store, adapters: [adapter], targets: async () => [], headCommit: async () => null, domain: null, idleMs: 60_000, now: () => 1,
    onSourceChanged: (key) => changed.push(key),
  });
  manager.configure('p-1', { kind: 'console', name: 'job', command: 'node' });
  await manager.control('p-1', { action: 'start' });
  return { manager, store, read, changed };
}

/** A temporary folder, removed when the test ends. */
function folder(files: Readonly<Record<string, string>> = {}): string {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'relay-preview-')));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
  return root;
}

/** The standard preview host, closed when the test ends. */
async function hosted(...args: Parameters<typeof previewHost>) {
  const host = await previewHost(...args);
  onTestFinished(async () => {
    await host.manager.closeAll();
    await host.close();
  });
  return host;
}

const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

test('a preview still starting is read until it settles, and the readiness poll ends on stop, shutdown and at its ceiling', async () => {
  {
    const { store, read, changed } = await comingUp();
    await vi.advanceTimersByTimeAsync(2_000);
    expect([store.previews.get('p-1')?.state, changed]).toEqual(['starting', []]);
    read.state = 'running';
    await vi.advanceTimersByTimeAsync(2_000);
    expect([store.previews.get('p-1')?.state, changed]).toEqual(['running', ['p-1']]);
    expect(vi.getTimerCount()).toBe(0);
  }
  {
    const { manager, store, read } = await comingUp();
    await manager.control('p-1', { action: 'stop' });
    expect(vi.getTimerCount()).toBe(0);
    await manager.control('p-1', { action: 'start' });
    await manager.closeAll();
    expect(vi.getTimerCount()).toBe(0);
    await manager.control('p-1', { action: 'start' });
    await vi.advanceTimersByTimeAsync(600_000);
    expect(vi.getTimerCount()).toBe(0);
    read.state = 'running';
    await manager.checkActive();
    expect(store.previews.get('p-1')?.state).toBe('running');
  }
});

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

test('a start takes only a listed worktree, and a targeted stop or a removed worktree affects only its own preview', async () => {
  {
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
  }
  {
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
  }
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
    if (args.includes('--output')) {
      writeFileSync(args.at(-1)!, JSON.stringify({ services: { web: {} } }));
      return '';
    }
    if (args.includes('config')) return 'web\n';
    if (args.includes('up')) {
      const [file, override] = after(args, '-f');
      const source = readFileSync(override!, 'utf8');
      const labels = override!.endsWith('.yml') ? JSON.parse(/labels: (.+)/.exec(source)![1]!) : JSON.parse(source).services.web.labels;
      running.set(name, { slot: labels['relay.preview.project']!, file: file!, port: ++port });
    }
    if (args.includes('down')) running.delete(name);
    return '';
  };
  const run: RunCommand = async (cmd, args) => ({ code: 0, output: answer(cmd, args) });
  return { run, running };
}

/** A manager on the production Compose backend, with only Docker and git scripted. */
function composeWorkspaceHost() {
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

test('each workspace runs its own Compose stack, and stopping one never touches or borrows main or a sibling', async () => {
  {
    const { manager, project, start, stop, upstream, container } = composeWorkspaceHost();
    await start(workspace);
    expect((await manager.status(project)).state).toBe('stopped');
    expect(await upstream(workspace)).toMatchObject({ answer: { output: { upstream: `http://127.0.0.1:${container(workspace)!.port}`, surface: 'web' } } });
    await stop(workspace);
    await start();
    expect(await upstream(workspace)).toMatchObject({ answer: { output: { upstream: null, url: null } } });
  }
  {
    const { manager, project, checkout, worktree, start, stop, upstream, container } = composeWorkspaceHost();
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
  }
  {
    const docker = scriptedDocker();
    const project = 'p-long-project-id';
    const backend = new LocalComposeBackend({
      projectPath: (id) => id === project ? '/repo' : null,
      worktreesRoot: () => '/worktrees',
      run: docker.run,
      isReady: () => true,
    });
    for (const key of [project, previewSlotKey(project, sessionId), previewSlotKey(project, sibling)]) await backend.stop(key);
    const names = docker.calls.flatMap((cmd) => cmd.endsWith(' down') ? [cmd.split(' ')[3]!] : []);
    expect(new Set(names).size).toBe(3);
    for (const name of names) expect(name).toMatch(/^[a-z0-9-]{1,63}$/);
  }
  {
    const root = mkdtempSync(join(tmpdir(), 'relay-compose-'));
    onTestFinished(() => rmSync(root, { recursive: true, force: true }));
    const listen = async (body: string) => {
      const app = createServer((_, res) => res.end(body));
      onTestFinished(() => { app.close(); });
      app.listen(0, '127.0.0.1');
      await once(app, 'listening');
      return (app.address() as AddressInfo).port;
    };
    const fixed = await listen('main');
    const dynamic = await listen('workspace');
    const composeFile = 'compose.yml';
    writeFileSync(join(root, composeFile), `services:\n  web:\n    image: nginx\n    ports: ["${fixed}:80"]\n`);
    const ports = new Map<string, number>();
    const docker = scriptedDocker((args) => {
      const name = args[2]!;
      if (args.includes('--services')) return 'web';
      if (args.includes('--output')) {
        // Normalized short mapping from docker compose config --format json.
        const port = { mode: 'ingress', target: 80, published: String(fixed), protocol: 'tcp' };
        writeFileSync(args.at(-1)!, JSON.stringify({ services: { web: { ports: [port] } } }));
      }
      if (args.includes('up')) {
        const override = readFileSync(args[args.lastIndexOf('-f') + 1]!, 'utf8');
        const replacement = /ports: !override (.+)/.exec(override);
        const port = replacement ? JSON.parse(replacement[1]!)[0] : { target: 80, published: fixed };
        expect(port.target).toBe(80);
        const published = Number(port.published ?? dynamic);
        if ([...ports.values()].includes(published)) return { code: 1, output: 'port is already allocated' };
        ports.set(name, published);
      }
      if (args[0] === 'ps') {
        const published = ports.get(args[3]!.split('=').at(-1)!);
        return JSON.stringify({ service: 'web', state: 'running', ports: `0.0.0.0:${published}->80/tcp` });
      }
      return '';
    });
    const backend = new LocalComposeBackend({
      projectPath: (id) => id === 'p-a' ? root : null, worktreesRoot: () => root, run: docker.run, isReady: () => true,
    });
    const main = await backend.start('p-a', { composeFile });
    const work = await backend.start(workspaceKey, { composeFile });
    expect(await (await fetch(work.upstream!)).text()).toBe('workspace');
    expect(await (await fetch(main.upstream!)).text()).toBe('main');
  }
});

const sessionId = workspace;
const workspaceKey = previewSlotKey('p-a', sessionId);
const workspaceHost = 'preview-a-0efb884a.example.test';
const mount = `/preview/p-a/w/${sessionId}`;

test('refresh, stop and idle cleanup release only the workspace child and loopback listener', async () => {
  const { manager, worktrees, clock, store, close } = await previewHost();
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'relay-slots-')));
  onTestFinished(async () => {
    await manager.closeAll();
    await close();
    rmSync(root, { recursive: true, force: true });
  });
  const main = { branch: 'main-copy', path: join(root, 'main') };
  const work = { branch: 'feature', path: join(root, 'work') };
  for (const target of [main, work]) mkdirSync(target.path);
  worktrees.set('/projects/a', [{ branch: 'main', path: '/projects/a' }, main, work]);
  saveRecipe(manager, 'p-a', APP);
  await manager.setNetwork({ listenMode: 'local', previewDomain: null, relayPort: 4170 });
  await manager.control('p-a', { action: 'start', target: main });
  await manager.control('p-a', { action: 'pin', pinned: true });
  const original = store.previews.get('p-a')!;
  const page = await (await fetch(original.url!)).text();
  expect(page).toContain('cwd ' + main.path);
  const start = () => manager.control('p-a', { action: 'start', sessionId, target: work });
  await start();
  const slot = await manager.status('p-a', sessionId);
  expect(slot).toMatchObject({ state: 'running', target: work, pinned: false });
  expect(slot.url).not.toBe(original.url);
  expect(await (await fetch(slot.url!)).text()).toContain('cwd ' + work.path);
  await manager.control('p-a', { action: 'refresh', sessionId });
  await manager.control('p-a', { action: 'stop', sessionId });
  await expect(fetch(slot.url!)).rejects.toThrow();
  await start();
  const active = await manager.status('p-a', sessionId);
  clock.now += IDLE_MS + 1;
  expect(await manager.stopIdle()).toEqual([workspaceKey]);
  await expect(fetch(active.url!)).rejects.toThrow();
  await expect(fetch('http://127.0.0.1:' + active.services[0]!.port)).rejects.toThrow();
  expect(store.previews.get('p-a')).toEqual(original);
  expect(await (await fetch(original.url!)).text()).toBe(page);
});

test('workspace host, mount, tools and annotations reach only the workspace, and shutdown removes only its stack', async () => {
  {
    const { manager, sidecar, url, close } = await previewHost();
    onTestFinished(close);
    sidecar.upstreams.set(workspaceKey, sidecar.upstreams.get('p-b')!);
    await manager.control('p-a', { action: 'start' });
    await manager.control('p-a', { action: 'start', sessionId });
    expect(await visit(url, '/page', 'preview-a.example.test')).toMatch(/^A /);
    expect(await visit(url, '/page', workspaceHost)).toMatch(/^B \/page /);
    expect(await visit(url, mount + '/page?q=1', 'relay.example.test')).toMatch(/^B \/page\?q=1 /);
    expect(await manager.answer('p-a', { type: 'preview.command', callId: 1, command: { tool: 'snapshot', input: { sessionId } } }))
      .toMatchObject({ answer: { output: { url: 'https://' + workspaceHost + '/', snapshot: expect.stringMatching(/^B /) } } });
    expect(await manager.answer('p-a', { type: 'preview.command', callId: 2, command: { tool: 'upstream', input: { sessionId } } }))
      .toMatchObject({ answer: { output: { upstream: sidecar.upstreams.get(workspaceKey) } } });
    await manager.control('p-a', { action: 'start', sessionId: (sessionId.slice(0, -1) + '6') as SessionId });
    expect(await visit(url, '/', workspaceHost)).toContain('not running');
    expect((await manager.status('p-a', sessionId)).url).toBe(mount + '/');
    expect(await visit(url, mount + '/', 'relay.example.test')).toMatch(/^B /);
  }
  {
    const notes: string[] = [];
    const { manager, sidecar, url, close } = await previewHost(undefined, undefined, async (projectId, input) => {
      notes.push(previewSlotKey(projectId, input.sessionId));
      return { sessionId, screenshotPath: null, messageSent: true };
    });
    onTestFinished(close);
    sidecar.upstreams.set(workspaceKey, sidecar.upstreams.get('p-b')!);
    manager.configure('p-a', { kind: 'web-compose', composeFile: 'compose.yml', devBridge: true });
    await manager.control('p-a', { action: 'start', sessionId });
    const result = await fetch(url + mount + '/__relay_dev_bridge/annotate', {
      method: 'POST',
      headers: { origin: url, 'x-relay-bridge': '1', 'content-type': 'application/json' },
      body: JSON.stringify({ kind: 'web', sessionId: sessionId.slice(0, -1) + '6', route: '/', viewport: { width: 800, height: 600 }, pins: [] }),
    });
    expect(result.status).toBe(200);
    expect(notes).toEqual([workspaceKey]);
  }
  {
    const { manager, store, sidecar, close } = await previewHost();
    onTestFinished(close);
    await manager.control('p-a', { action: 'start' });
    await manager.control('p-a', { action: 'start', sessionId });
    await manager.closeAll();

    const restarted = new PreviewManager({
      store, adapters: [new WebComposeAdapter({ baseUrl: sidecar.url, token: TOKEN })],
      targets: async () => [], headCommit: async () => null, domain: 'example.test', idleMs: IDLE_MS, now: () => 1,
    });
    expect((await restarted.status('p-a')).state).toBe('running');
    expect((await restarted.status('p-a', sessionId)).state).toBe('stopped');
  }
});

test('preview exec runs only in the calling project’s own preview container, through the authenticated sidecar', async () => {
  const host = await previewHost();
  onTestFinished(host.close);
  const exec = (service: string, callId: number) =>
    host.manager.answer('p-a', { type: 'preview.command', callId, command: { tool: 'exec', input: { service, command: 'ls' } } });
  const { manager, sidecar } = host;
  sidecar.containers.set('p-a', [
    { id: 'aaaaaaaaaaaa', service: 'web', project: 'p-a', preview: true, state: 'running' },
    { id: 'bbbbbbbbbbbb', service: 'db', project: 'p-b', preview: true, state: 'running' },
    { id: 'cccccccccccc', service: 'relay', project: 'p-a', preview: false, state: 'running' },
  ]);
  await manager.control('p-a', { action: 'start' });

  expect(await exec('web', 1)).toEqual({
    type: 'preview.answer',
    callId: 1,
    answer: { tool: 'exec', output: { exitCode: 0, output: 'ran ls in aaaaaaaaaaaa' } },
  });
  expect(await exec('db', 2)).toMatchObject({ type: 'preview.error', callId: 2, error: { code: 'invalid' } });
  expect(await exec('relay', 3)).toMatchObject({ type: 'preview.error', callId: 3, error: { code: 'invalid' } });

  const execs = sidecar.calls.filter((call) => call.path.endsWith('/exec'));
  expect(execs).toEqual([{ method: 'POST', path: '/previews/p-a/exec', token: TOKEN, body: { containerId: 'aaaaaaaaaaaa', command: 'ls' } }]);
  // the other project's and the non-preview containers are not shown as this preview's services either
  expect((await manager.status('p-a')).services).toEqual([{ name: 'web', state: 'running' }]);
});

test('an unvisited preview stops after the idle window, once; a visited, pinned or restarted one keeps running', async () => {
  {
    const host = await previewHost();
    onTestFinished(host.close);
    const { manager, store, clock, url } = host;
    await manager.control('p-a', { action: 'start' });
    await manager.control('p-b', { action: 'start' });
    await manager.control('p-b', { action: 'pin', pinned: true });

    clock.now += IDLE_MS - 1;
    expect(await manager.stopIdle()).toEqual([]);
    await visit(url, '/', 'preview-p-a.example.test');

    clock.now += IDLE_MS - 1;
    expect(await manager.stopIdle()).toEqual([]);

    clock.now += 2;
    expect(await manager.stopIdle()).toEqual(['p-a']);
    expect(store.previews.get('p-a')).toMatchObject({ state: 'stopped', url: null });
    expect(store.previews.get('p-b')).toMatchObject({ state: 'running', pinned: true });
    expect(await manager.status('p-b')).toMatchObject({ state: 'running', pinned: true });
  }
  {
    const host = await previewHost();
    onTestFinished(host.close);
    const { manager, store, clock, sidecar } = host;
    await manager.control('p-a', { action: 'start' });
    await manager.control('p-b', { action: 'start' });

    clock.now += IDLE_MS + 1;
    await manager.control('p-b', { action: 'restart' });
    expect(await Promise.all([manager.stopIdle(), manager.stopIdle()])).toEqual([['p-a'], ['p-a']]);
    expect(sidecar.calls.filter(({ path }) => path === '/previews/p-a/stop')).toHaveLength(1);
    expect(store.previews.get('p-b')).toMatchObject({ state: 'running' });
  }
});

test('a stop or newer start is never overwritten, and no local process outlives a failed or switched preview', async () => {
  {
    {
      const host = await hosted();
      const { manager, store, worktrees } = host;
      const feat = { branch: 'feat', path: folder() };
      worktrees.set('/projects/a', [{ branch: 'main', path: '/projects/a' }, feat]);
      saveRecipe(manager, 'p-a', SILENT);
      const first = manager.control('p-a', { action: 'start', target: feat });
      await expect.poll(() => store.previews.get('p-a')?.state).toBe('starting');

      // stopped while starting: it stays stopped, however a status read lands while the start winds down
      await manager.control('p-a', { action: 'stop' });
      await first;
      expect(await manager.status('p-a')).toMatchObject({ state: 'stopped' });
      expect(store.previews.get('p-a')).toMatchObject({ state: 'stopped' });

      // a newer start replaces an older one that is still starting
      const older = manager.control('p-a', { action: 'start', target: feat });
      await expect.poll(() => store.previews.get('p-a')?.state).toBe('starting');
      saveRecipe(manager, 'p-a', APP);
      await manager.control('p-a', { action: 'restart' });
      await older;
      expect(store.previews.get('p-a')).toMatchObject({ state: 'running' });
      expect(await manager.status('p-a')).toMatchObject({ state: 'running', target: feat });
    }
    {
      const host = await hosted();
      const { manager, store, worktrees, url } = host;
      const feat = { branch: 'feat', path: folder() };
      worktrees.set('/projects/a', [{ branch: 'main', path: '/projects/a' }, feat]);
      manager.configure('p-a', { kind: 'web-process', services: [{ name: 'web', command: APP, entry: true }, { name: 'worker', command: SILENT }] });
      await manager.control('p-a', { action: 'start', target: feat });
      await manager.control('p-a', { action: 'stop' });
      saveRecipe(manager, 'p-a', 'docker-compose.yml');
      expect(await manager.status('p-a')).toMatchObject({ adapter: 'web-compose', target: null });

      // the entry crashes while its worker runs on; a Compose config saved meanwhile does not hide the processes
      manager.configure('p-a', { kind: 'web-process', services: [{ name: 'web', command: APP, entry: true }, { name: 'worker', command: SILENT }] });
      await manager.control('p-a', { action: 'start', target: feat });
      const worker = (await manager.status('p-a')).services.find((service) => service.name === 'worker')?.pid ?? 0;
      await visit(url, '/crash', 'preview-p-a.example.test');
      await expect.poll(async () => (await manager.status('p-a')).state).toBe('failed');
      saveRecipe(manager, 'p-a', 'docker-compose.yml');
      expect(await manager.status('p-a')).toMatchObject({ state: 'failed', adapter: 'web-process' });

      await manager.control('p-a', { action: 'stop' });
      expect(store.previews.get('p-a')).toMatchObject({ state: 'stopped' });
      expect(() => process.kill(worker, 0)).toThrow();
    }
  }
  {
    const { manager, sidecar, worktrees, url } = await hosted();
    const feat = { branch: 'feat', path: folder() };
    worktrees.set('/projects/a', [{ branch: 'main', path: '/projects/a' }, feat]);
    saveRecipe(manager, 'p-a', APP);
    await manager.control('p-a', { action: 'start', target: feat });
    const pid = Number((await visit(url, '/', 'preview-p-a.example.test')).split(' pid ')[1]);
    saveRecipe(manager, 'p-a', 'docker-compose.yml');
    await manager.control('p-a', { action: 'start' });
    expect(await manager.status('p-a')).toMatchObject({ state: 'running', adapter: 'web-compose', target: null });
    expect(alive(pid)).toBe(false);
    expect(await visit(url, '/', 'preview-p-a.example.test')).toMatch(/^A \//);
    // a worktree is the sidecar's to vet: it is sent the folder
    await manager.control('p-a', { action: 'restart', target: feat });
    expect(sidecar.calls.filter((call) => call.path === '/previews/p-a/start').at(-1)?.body).toMatchObject({ folder: feat.path });
  }
});

test('a crashed refresh is recorded durably, and a late refresh or stop records nothing over a newer start', async () => {
  const database = join(folder(), 'global.db');
  const host = await hosted(undefined, undefined, undefined, undefined, database);
  const { manager, store } = host;
  const refresh = vi.spyOn(WebComposeAdapter.prototype, 'refresh');
  const stop = vi.spyOn(WebComposeAdapter.prototype, 'stop');
  await manager.control('p-a', { action: 'start' });

  // a refresh that restarted the preview and crashed leaves nothing running: recorded failed and reported, once
  refresh.mockRejectedValueOnce(new PreviewError('failed', 'The web service exited with 1'));
  await expect(manager.control('p-a', { action: 'refresh' })).rejects.toMatchObject({ code: 'failed' });
  expect(store.previews.get('p-a')).toMatchObject({ state: 'failed', url: null });
  const first = store.previews.failed()[0]!;
  expect(first.failureOccurrence).toBeGreaterThan(0);
  expect(store.pendingHandoffs.claimPreviews()?.failures).toEqual([
    { sequence: first.failureOccurrence, occurredAt: host.clock.now, detail: 'The web service exited with 1' },
  ]);
  expect(store.pendingHandoffs.acknowledgePreviews('p-a', first.failureOccurrence)).toBe(true);

  // a slow refresh answers after a stop and a new start: the new start's state stands
  await manager.control('p-a', { action: 'start' });
  let release = (): void => undefined;
  const gate = new Promise<void>((resolve) => (release = resolve));
  refresh.mockImplementationOnce(async () => {
    await gate;
    return { state: 'failed', services: [] };
  });
  const refreshing = manager.control('p-a', { action: 'refresh' });
  await manager.control('p-a', { action: 'stop' });
  await manager.control('p-a', { action: 'start' });
  release();
  await refreshing;
  expect(store.previews.get('p-a')).toMatchObject({ state: 'running' });

  // a stop whose answer comes after a new start has begun leaves that start's state alone
  const original = stop.getMockImplementation() ?? WebComposeAdapter.prototype.stop;
  let answer = (): void => undefined;
  const late = new Promise<void>((resolve) => (answer = resolve));
  stop.mockImplementationOnce(async function (this: WebComposeAdapter, projectId: string) {
    const stopped = await original.call(this, projectId);
    await late;
    return stopped;
  });
  const stops = host.sidecar.calls.filter((call) => call.path === '/previews/p-a/stop').length;
  const stopping = manager.control('p-a', { action: 'stop' });
  await expect.poll(() => host.sidecar.calls.filter((call) => call.path === '/previews/p-a/stop').length).toBe(stops + 1);
  await manager.control('p-a', { action: 'start' });
  answer();
  await stopping;
  expect(store.previews.get('p-a')).toMatchObject({ state: 'running' });
  expect(await manager.status('p-a')).toMatchObject({ state: 'running', adapter: 'web-compose' });
  expect(store.pendingHandoffs.claimPreviews()).toBeUndefined();

  // Even at the same clock tick and with the queue empty, a new crash has a new identity.
  refresh.mockRejectedValueOnce(new PreviewError('failed', '🔥'.repeat(600)));
  await expect(manager.control('p-a', { action: 'refresh' })).rejects.toMatchObject({ code: 'failed' });
  const second = store.previews.failed()[0]!;
  expect(second.failureOccurrence).toBeGreaterThan(first.failureOccurrence);
  await host.close();
  const recovered = openGlobalStore(database, () => host.clock.now);
  try {
    const { previews, pendingHandoffs } = recovered.store;
    previews.save({ ...previews.get('p-a')!, pinned: true, lastActiveAt: host.clock.now + 1 });
    expect(previews.failed()).toEqual([second]);
    expect(pendingHandoffs.claimPreviews()?.failures).toEqual([
      { sequence: second.failureOccurrence, occurredAt: host.clock.now, detail: '🔥'.repeat(512) },
    ]);
    expect(pendingHandoffs.acknowledgePreviews('p-a', second.failureOccurrence)).toBe(true);
    previews.save(previews.get('p-a')!);
    expect(previews.failed()).toEqual([second]);

    const failed = previews.get('p-a')!;
    previews.save({ ...failed, state: 'running' });
    recovered.conn.db.exec(`CREATE TEMP TRIGGER reject_failure BEFORE UPDATE ON previews
    WHEN NEW.state = 'failed' BEGIN SELECT RAISE(ABORT, 'save rejected'); END`);
    expect(() => previews.save(failed, { occurredAt: host.clock.now, detail: 'rollback' })).toThrow('save rejected');
    expect(previews.get('p-a')?.state).toBe('running');
    expect(pendingHandoffs.claimPreviews()).toBeUndefined();
  } finally {
    recovered.conn.db.close();
  }
});

const services = (...list: object[]): PreviewConfig => ({ kind: 'web-process', services: list as never });
const run = (config: PreviewConfig, dir = folder()) => ({ config, folder: dir, target: null });
const answer = async (url: string | null) => (await fetch(url ?? 'http://unreachable.invalid')).json() as Promise<{ host: string; port: string; secret: string | null; updater: string | null; docker: string | null; nodeEnv: string | null; pid: number }>;
/** A web adapter whose processes are ended when the test ends. */
function webAdapter(graceMs?: number): WebProcessAdapter {
  const adapter = new WebProcessAdapter(graceMs);
  onTestFinished(async () => { await adapter.stopAll(); });
  return adapter;
}
/** Starts a child of its own that outlives it, in the same process group, and tells its PID. */
const SPAWNER = `${NODE} "const c = require('child_process').spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' }); c.unref(); console.log('grandchild ' + c.pid)"`;

const ENV_APP = `${NODE} "console.log('up ' + process.env.PORT); require('http').createServer((q, s) => s.end(JSON.stringify({ host: process.env.HOST, port: process.env.PORT, secret: process.env.RELAY_TEST_SECRET ?? null, updater: process.env.UPDATER_TOKEN ?? null, docker: process.env.RELAY_DOCKER_TOKEN ?? null, nodeEnv: process.env.NODE_ENV ?? null, pid: process.pid }))).listen(process.env.PORT, '127.0.0.1')"`;

test('services run side by side on their own ports, without the server’s secrets, and keep bounded logs', async () => {
  onTestFinished(() => { vi.unstubAllEnvs(); });
  const adapter = webAdapter();
  {
    vi.stubEnv('RELAY_TEST_SECRET', 'leaked');
    const [named = 0] = await freePorts(1, new Set());
    const status = await adapter.start('p', run(services({ name: 'api', command: ENV_APP }, { name: 'web', command: ENV_APP, entry: true }, { name: 'queue', command: ENV_APP, port: named })));

    expect(status.state).toBe('running');
    expect(status.services?.map(({ name, state, entry }) => [name, state, entry])).toEqual([['api', 'running', false], ['web', 'running', true], ['queue', 'running', false]]);
    const ports = status.services?.map((service) => service.port) ?? [];
    expect(new Set(ports).size).toBe(3);
    expect(ports[2]).toBe(named);
    expect(status.steps?.map(({ label, state }) => [label, state])).toEqual([['Worktree ready', 'done'], ['api listening', 'done'], ['web listening', 'done'], ['queue listening', 'done']]);

    // the page is the entry's, which was handed HOST and PORT and not the server's own settings
    expect(await answer(await adapter.upstream('p'))).toMatchObject({ host: '127.0.0.1', port: String(ports[1]), secret: null });

    // output: each service's own lines, and all of them merged and tagged
    await expect.poll(async () => (await adapter.logs('p', { service: 'api' })).lines).toEqual([`up ${ports[0]}`]);
    await expect.poll(async () => (await adapter.logs('p', {})).lines).toEqual(expect.arrayContaining([`[api] up ${ports[0]}`, `[web] up ${ports[1]}`, `[queue] up ${named}`]));
    await expect(adapter.logs('p', { service: 'nope' })).rejects.toMatchObject({ code: 'notFound' });
    await adapter.clearLogs('p');
    expect((await adapter.logs('p', {})).lines).toEqual([]);
    expect((await adapter.logs('p', { service: 'web' })).lines).toEqual([]);
    expect(await adapter.logs('other', { service: 'web' })).toEqual({ lines: [] });
  }
  {
    vi.stubEnv('UPDATER_TOKEN', 'leaked');
    vi.stubEnv('RELAY_DOCKER_TOKEN', 'leaked');
    vi.stubEnv('NODE_ENV', 'production');
    const status = await adapter.start('p', run(services({ name: 'plain', command: ENV_APP, entry: true }, { name: 'explicit', command: ENV_APP, env: { NODE_ENV: 'development' } })));
    const [plain, explicit] = status.services ?? [];

    expect(await answer(await adapter.upstream('p'))).toMatchObject({ updater: null, docker: null, nodeEnv: null });
    // start() only waits for the entry service, so the side service may still be binding its port
    await expect.poll(() => answer(`http://127.0.0.1:${explicit?.port}/`).catch(() => null)).toMatchObject({ updater: null, docker: null, nodeEnv: 'development' });
    expect(plain?.port).not.toBe(explicit?.port);
  }
  await adapter.stopAll();
  {
    const noisy = `${NODE} "for (let i = 1; i <= 1500; i++) console.log('line ' + i); require('http').createServer((q, s) => s.end('ok')).listen(process.env.PORT, '127.0.0.1')"`;
    await adapter.start('p', run(services({ name: 'web', command: noisy })));
    await expect.poll(async () => (await adapter.logs('p', {})).lines.at(-1)).toBe('[web] line 1500');
    const own = (await adapter.logs('p', { service: 'web' })).lines;
    expect([own.length, own[0]]).toEqual([1000, 'line 501']);
    expect((await adapter.logs('p', {})).lines).toHaveLength(1000);
  }
});

test('a service that exits fails the start with why, and stopping ends everything the services started', async () => {
  const adapter = webAdapter();
  {
    await expect(adapter.start('p', run(services({ name: 'web', command: 'exit 5' })))).rejects.toMatchObject({ code: 'failed', problem: { reason: 'preview_service_crashed', detail: 'The web service exited with 5' } });

    const failing = adapter.start('p', run(services({ name: 'web', command: ENV_APP, entry: true }, { name: 'job', command: 'echo boom >&2; exit 2' })));
    await expect(failing).rejects.toMatchObject({ code: 'failed', message: 'The preview stopped. “job” stopped, so the preview isn’t running. Open the logs to see what it printed.', problem: { detail: 'The job service exited with 2: boom' } });
    const status = await adapter.status('p');
    expect(status.state).toBe('failed');
    expect(splitDetails(status.lastError ?? '')).toEqual({ sentence: expect.stringContaining('“job” stopped'), details: 'The job service exited with 2: boom' });
    expect(status.services?.map(({ name, state }) => [name, state])).toEqual([['web', 'stopped'], ['job', 'failed']]);
    expect(alive(status.services?.[0]?.pid ?? 0)).toBe(false);
    expect((await adapter.logs('p', {})).lines).toContain('[job] boom');
    // a failed start is acted on only by starting again or stopping
    await expect(adapter.restartService('p', 'web')).rejects.toMatchObject({ code: 'conflict' });
    await expect(adapter.refresh('p')).rejects.toMatchObject({ code: 'conflict' });
    await adapter.stop('p');
    expect(await adapter.status('p')).toEqual({ state: 'stopped', services: [] });
  }
  {
    await adapter.start('p', run(services({ name: 'web', command: ENV_APP, entry: true }, { name: 'setup', command: SPAWNER })));
    await expect.poll(async () => (await adapter.logs('p', { service: 'setup' })).lines[0]).toMatch(/^grandchild \d+$/);
    const grandchild = Number((await adapter.logs('p', { service: 'setup' })).lines[0]?.split(' ')[1]);
    const web = (await adapter.status('p')).services?.find((service) => service.name === 'web')?.pid ?? 0;
    // the service itself is done, and what it started is not
    await expect.poll(async () => (await adapter.status('p')).services?.[1]?.state).toBe('stopped');
    expect([alive(grandchild), alive(web)]).toEqual([true, true]);

    await adapter.stop('p');
    expect([alive(grandchild), alive(web)]).toEqual([false, false]);
  }
});

test('a config that cannot run, or whose folder leaves the checkout, is refused before the running preview is touched', async () => {
  const adapter = webAdapter();
  const dir = folder();
  mkdirSync(join(dir, 'app'));
  writeFileSync(join(dir, 'afile'), '');
  symlinkSync(folder(), join(dir, 'link'));
  const web = { name: 'web', command: ENV_APP };
  const live = await adapter.start('p', run(services(web), dir));
  const pid = live.services?.[0]?.pid;

  const refused: [string, PreviewConfig, string][] = [
    ['a name with a space', services({ ...web, name: 'my web' }), 'not a service name'],
    ['two services of one name', services(web, web), 'Two services are named web'],
    ['a blank command', services({ ...web, command: '  ' }), 'has no command'],
    ['a port out of range', services({ ...web, port: 70_000 }), 'is not a port'],
    ['one port twice', services({ ...web, name: 'a', port: 4100 }, { ...web, name: 'b', port: 4100 }), 'Port 4100 is already used by a — use $PORT or another port.'],
    ['two entries', services({ ...web, name: 'a', entry: true }, { ...web, name: 'b', entry: true }), 'At most one service'],
    ['no service', services(), '1 to 8 services'],
    ['nine services', services(...Array.from({ length: 9 }, (_, index) => ({ ...web, name: `s${index}` }))), '1 to 8 services'],
    ['a folder above the checkout', services({ ...web, cwd: '../elsewhere' }), 'outside the project'],
    ['a symlink out of the checkout', services({ ...web, cwd: 'link' }), 'outside the project'],
    ['a file as the folder', services({ ...web, cwd: 'afile' }), 'not a directory'],
    ['a folder that is not there', services({ ...web, cwd: 'missing' }), 'cannot be used'],
    ['another kind of config', { kind: 'console', name: 'job', command: 'true' }, 'cannot run a console config'],
  ];
  for (const [why, config, message] of refused) {
    await expect(adapter.start('p', run(config, dir)), why).rejects.toMatchObject({ code: 'invalid', message: expect.stringContaining(message) });
  }
  const status = await adapter.status('p');
  expect([status.state, status.services?.[0]?.pid]).toEqual(['running', pid]);
  // a service in a folder of the checkout runs there
  expect((await adapter.start('p', run(services({ ...web, cwd: 'app' }), dir))).state).toBe('running');
  const consoles = new ConsoleAdapter();
  onTestFinished(async () => { await consoles.stopAll(); });
  const root = folder();
  symlinkSync(folder(), join(root, 'link'));
  for (const cwd of ['../elsewhere', 'link']) {
    await expect(consoles.start('c', run({ kind: 'console', name: 'job', command: 'true', cwd }, root))).rejects.toMatchObject({ code: 'invalid', message: expect.stringContaining('outside the project') });
  }
});

/** Answers on `host` at `$PORT`. */
const serving = (host: string) => `${NODE} "require('http').createServer((q, s) => s.end('ok')).listen(process.env.PORT, '${host}')"`;

test('a service only on IPv6 loopback fails the start, and another program there is not taken for it', async () => {
  {
    const noGrace = new WebProcessAdapter(0);
    const failure = (name: string) => ({ code: 'failed', message: expect.stringMatching(new RegExp(`“${name}” listens only on IPv6 loopback.*127\\.0\\.0\\.1`)) });
    await expect(noGrace.start('p', run(services({ name: 'web', command: serving('::1') })))).rejects.toMatchObject(failure('web'));
    expect((await noGrace.status('p')).services?.[0]?.state).toBe('failed');

    const [port] = await freePorts(1, new Set());
    await expect(noGrace.start('p', run(services({ name: 'web', command: serving('127.0.0.1') }, { name: 'api', command: serving('::1'), port })))).rejects.toMatchObject(failure('api'));
    await noGrace.stopAll();
  }
  {
    const noGrace = new WebProcessAdapter(0);
    const [port = 0] = await freePorts(1, new Set());
    const other = createNetServer().listen(port, '::1');
    await once(other, 'listening');
    try {
      // the service binds only once it has been probed, so `::1` alone answers at first
      const probed = join(folder(), 'probed');
      const late = `${NODE} "const wait = setInterval(() => { if (!require('fs').existsSync('${probed}')) return; clearInterval(wait); require('http').createServer((q, s) => s.end('ok')).listen(process.env.PORT, '127.0.0.1') }, 20)"`;
      const started = noGrace.start('p', run(services({ name: 'web', command: late, port })));
      await expect.poll(async () => (await noGrace.status('p')).services?.[0]?.state).toBe('starting');
      writeFileSync(probed, '');
      await expect(started).resolves.toMatchObject({ state: 'running' });
    } finally {
      await noGrace.stopAll();
      other.close();
    }
  }
});

const job = (extra: Partial<Extract<PreviewConfig, { kind: 'console' }>> = {}): PreviewConfig => ({ kind: 'console', name: 'job', command: SILENT, ...extra });
const consoleRun = (config: PreviewConfig, extra: { folder?: string; args?: string[] } = {}) => ({ config, folder: extra.folder ?? folder(), target: null, ...(extra.args ? { args: extra.args } : {}) });

test('console input is bounded, its output is capped, and stopping all ends what it started', async () => {
  const adapter = new ConsoleAdapter();
  const lines = async (service?: string) => (await adapter.logs('p', service === undefined ? {} : { service })).lines;
  onTestFinished(async () => { await adapter.stopAll(); });
  {
    const echo = `${NODE} "process.stdin.on('data', (data) => process.stdout.write('got ' + data))"`;
    await expect(adapter.writeStdin('p', 'early')).rejects.toMatchObject({ code: 'conflict' });
    await adapter.start('p', consoleRun(job({ command: echo })));

    await adapter.writeStdin('p', 'hello');
    await expect.poll(() => lines()).toEqual(['got hello']);
    // the bound is bytes, not characters
    await expect(adapter.writeStdin('p', 'x'.repeat(4_097))).rejects.toMatchObject({ code: 'invalid' });
    await expect(adapter.writeStdin('p', '€'.repeat(1_400))).rejects.toMatchObject({ code: 'invalid' });

    await adapter.stop('p');
    await expect(adapter.writeStdin('p', 'late')).rejects.toMatchObject({ code: 'conflict' });
    expect(await lines('job')).toEqual([]);
  }
  await adapter.clearLogs('p');
  {
    const noisy = `${NODE} "for (let i = 1; i <= 2500; i++) console.log(i); process.stdout.write('y'.repeat(100000)); setInterval(() => {}, 1000)"`;
    await adapter.start('p', consoleRun(job({ command: noisy })));
    await expect
      .poll(async () => {
        const kept = await lines();
        return [kept.length, kept.filter((line) => line.length === 32_768).length, Math.max(...kept.map((line) => line.length))];
      }, { timeout: 4_000 })
      .toEqual([2_000, 3, 32_768]);

    await adapter.clearLogs('p');
    expect(await lines()).toEqual([]);
  }
  {
    await adapter.start('p', consoleRun(job({ command: SPAWNER })));
    await expect.poll(async () => (await lines())[0]).toMatch(/^grandchild \d+$/);
    const grandchild = Number((await lines())[0]?.split(' ')[1]);
    await expect.poll(async () => (await adapter.status('p')).state).toBe('stopped');
    expect(alive(grandchild)).toBe(true);

    await adapter.stopAll();
    expect(alive(grandchild)).toBe(false);
  }
});

const connection = { id: 'c1', integrationKey: 'docker-registry', label: 'Staging', config: {} } as const;

const externalSetup = () => {
  const store = controlStore({ now: 1 });
  return { store, adapter: new ExternalAdapter(store, CATALOG_WITH_PROVIDER) };
};
const external = (extra: Partial<Extract<PreviewConfig, { kind: 'external' }>> = {}): PreviewConfig => ({ kind: 'external', integrationKey: 'docker-registry', ...extra });
const start = (adapter: ExternalAdapter, config: PreviewConfig) => adapter.start('p-a', { config, folder: '/projects/a', target: null });

test('an external preview shows only an http(s) address without a sign-in, from a connected integration of its own', async () => {
  {
    const { adapter } = externalSetup();
    expect(await start(adapter, external({ url: 'https://staging.example.com/app?x=1' }))).toEqual({
      state: 'running',
      url: 'https://staging.example.com/app?x=1',
      services: [{ name: 'docker-registry', state: 'running' }],
    });
    expect(await adapter.upstream()).toBeNull();
    expect(await adapter.refresh('p-a')).toMatchObject({ state: 'running' });
    expect(await adapter.stop('p-a')).toEqual({ state: 'stopped', services: [] });
    await expect(adapter.refresh('p-a')).rejects.toMatchObject({ code: 'conflict' });

    for (const url of ['javascript:alert(1)', 'data:text/html,<b>x</b>', 'file:///etc/passwd', 'ftp://example.com', 'https://user:secret@example.com/', 'not a url']) {
      await expect(start(adapter, external({ url })), url).rejects.toMatchObject({ code: 'invalid' });
    }
    // shown with no address at all, for a provider whose page the browser finds itself
    expect(await start(adapter, external())).toMatchObject({ state: 'running', url: null });
  }
  {
    const { store, adapter } = externalSetup();
    for (const integrationKey of ['relay', 'local-docker', 'nothing']) {
      await expect(start(adapter, { kind: 'external', integrationKey })).rejects.toMatchObject({ code: 'invalid' });
    }
    await expect(start(adapter, external({ connectionId: 'c1' }))).rejects.toMatchObject({ code: 'invalid', message: expect.stringContaining('No docker-registry connection') });

    store.integrations.save(connection);
    await expect(start(adapter, external({ connectionId: 'c1' }))).rejects.toMatchObject({ code: 'invalid', message: expect.stringContaining('untested') });
    store.integrations.recordTest('c1', { status: 'connected', error: null });
    expect((await start(adapter, external({ connectionId: 'c1' }))).state).toBe('running');
    // an adapter registered for another project's config kind is refused
    await expect(start(adapter, { kind: 'web-compose', composeFile: 'compose.yaml' })).rejects.toMatchObject({ code: 'invalid' });
  }
});

/** One `docker ps` row as Docker reports it for a preview container. */
const row = (id: string, project: string, preview = 'true') =>
  JSON.stringify({ id, state: 'running', status: 'Up', ports: '0.0.0.0:3000->3000/tcp', service: 'web', preview, project, primary: '' });

function composeSetup(rows: string[], isReady = true, checkout = '/work/p-a') {
  const docker = scriptedDocker((args) => {
    if (args[0] === 'ps') return rows.join('\n');
    if (args.includes('config')) return 'web';
    if (args[0] === 'inspect') return JSON.stringify({ 'relay.preview': 'true', 'relay.preview.project': 'p-a' });
    if (args[0] === 'exec') return 'done';
    return '';
  });
  const backend = new LocalComposeBackend({ run: docker.run, projectPath: () => checkout, worktreesRoot: () => '/relay/worktrees', isReady: () => isReady });
  return { docker, backend, adapter: new WebComposeAdapter({ mode: 'local', backend }) };
}

/** A loopback sidecar that records each request's headers and answers every one with `status` and `body`. */
async function sidecar(status: number, body: string): Promise<{ url: string; headers: IncomingHttpHeaders[] }> {
  const headers: IncomingHttpHeaders[] = [];
  const server = createServer((req, res) => {
    headers.push(req.headers);
    res.writeHead(status, { 'content-type': 'application/json' }).end(body);
  });
  onTestFinished(() => {
      server.closeAllConnections();
      server.close();
    });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, headers };
}

const adapter = (baseUrl: string) => new WebComposeAdapter({ baseUrl, token: 'docker-secret' });

async function expectRefusal(baseUrl: string, reason: string, detail: RegExp): Promise<void> {
  const error = await adapter(baseUrl).refresh('p-a').catch((caught: unknown) => caught);
  expect(error).toBeInstanceOf(PreviewError);
  expect((error as PreviewError).problem).toMatchObject({ reason, detail: expect.stringMatching(detail) });
  expect((error as PreviewError).message).not.toMatch(/relay-docker|[{}]/);
}

test('Compose, local or through the sidecar, acts only on this project’s containers and words its failures for the owner', async () => {
  {
    {
      const { docker, backend } = composeSetup([], false);
      const error = await backend.start('p-a', { composeFile: 'compose.yml' }).catch((caught: unknown) => caught);
      expect(error).toBeInstanceOf(PreviewError);
      expect((error as PreviewError).message).toMatch(/Check Docker is installed and running/);
      expect(docker.calls).toEqual([]);
    }
    {
      const run = dockerRunner({ PATH: process.env.PATH, HOME: '/home/x', DOCKER_HOST: 'unix:///d.sock', DOCKER_CONTEXT: 'desktop-linux', RELAY_TOOL_TOKEN: 'secret', OTHER: '1' });
      const { output } = await run('env', [], 5_000);
      expect(output.split('\n').filter(Boolean).map((line) => line.split('=')[0]).sort()).toEqual(['DOCKER_CONTEXT', 'DOCKER_HOST', 'HOME', 'PATH']);
    }
    {
      const { adapter } = composeSetup([row('a'.repeat(12), 'p-a'), row('b'.repeat(12), 'p-b'), row('c'.repeat(12), 'p-a', 'false')]);
      await expect(adapter.status('p-a')).resolves.toEqual({ state: 'running', services: [{ name: 'web', state: 'running' }] });
      await expect(adapter.upstream('p-a')).resolves.toBe('http://127.0.0.1:3000');
    }
    {
      const { adapter, docker } = composeSetup([row('a'.repeat(12), 'p-a')]);
      await expect(adapter.exec('p-a', { service: 'web', command: 'ls' })).resolves.toEqual({ exitCode: 0, output: 'done' });
      await adapter.restartService('p-a', 'web');
      await adapter.refresh('p-a');
      await adapter.stop('p-a');
      await expect(adapter.logs('p-a', { service: 'web', lines: 5 })).resolves.toMatchObject({ lines: expect.any(Array) });
      expect(docker.calls.some((call) => call.includes('compose -p relay-preview-p-a restart web'))).toBe(true);
      expect(docker.calls.some((call) => call.includes('down'))).toBe(true);
      expect(docker.calls.some((call) => call.includes('--tail 5 web'))).toBe(true);
    }
  }
  {
    {
      const mock = await sidecar(200, JSON.stringify({ state: 'stopped', upstream: null, containers: [] }));
      await expect(adapter(mock.url).refresh('p-a')).resolves.toEqual({ state: 'stopped', services: [] });
      expect(mock.headers[0]?.['x-docker-token']).toBe('docker-secret');
      expect(mock.headers[0]?.['x-updater-token']).toBeUndefined();
    }
    {
      const server = createServer(() => {
        // intentionally never responds to simulate a hung relay-docker / Docker call
      });
      onTestFinished(() => {
        server.closeAllConnections();
        server.close();
      });
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

      const timed = new WebComposeAdapter({ baseUrl: url, token: 'docker-secret', timeouts: { readMs: 25 } });
      const error = await timed.status('p-a').catch((caught: unknown) => caught);
      expect(error).toBeInstanceOf(PreviewError);
      expect((error as PreviewError).code).toBe('failed');
      expect((error as PreviewError).message).toMatch(/^Relay’s Docker helper is not responding\./);
    }
    for (const [status, body, reason, detail] of [
      [401, '{"error":"Bad token"}', 'docker_helper_not_set_up', /^relay-docker refused: 401 /],
      [500, '{"ok":false,"message":"docker compose -p failed (1): no such service"}', 'preview_compose_failed', /no such service/],
      [200, 'not json', 'docker_helper_failed', /answered \/refresh outside its contract$/],
    ] as const) await expectRefusal((await sidecar(status, body)).url, reason, detail);
  }
});

const pkg = (fields: Record<string, unknown>): string => JSON.stringify(fields);
/** The icon, role and command of each item, which is what a screen draws and a preview runs. */
const brief = (items: readonly { stackIcon: string; role: string; command: string }[]) => items.map(({ stackIcon, role, command }) => ({ stackIcon, role, command }));
/** A checkout holding `files`, scanned at a fixed clock. */
const scan = (files: Readonly<Record<string, string>>) => detectProjectStack(folder(files), () => 1234);

test('stack detection stays within its bounds, and worktree targets list each branch and its slice', async () => {
  {
    {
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
    }
    {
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
    }
    {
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
    }
  }
  {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'relay-slice-')));
    onTestFinished(() => rmSync(root, { recursive: true, force: true }));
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
  }
});

const git = (cwd: string, ...args: string[]): void => {
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'init.defaultBranch=main', ...args], { cwd, stdio: 'ignore' });
};
