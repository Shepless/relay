import { previewSlotKey, type SessionId } from '@relay-v3/contract';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer, request } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, onTestFinished, test, vi, afterEach, describe } from 'vitest';
import { controlStore } from '../control/fixture';
import type { RunCommand } from '../../src/updater/commands';
import { scriptedDocker } from '../updater/fixture';
import { APP, IDLE_MS, TOKEN, previewHost, saveRecipe, visit } from './fixture';
import { LocalComposeBackend } from '../../src/previews/local-compose';
import { PreviewManager } from '../../src/previews/manager';
import { WebComposeAdapter } from '../../src/previews/web-compose';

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

test.each(['running', 'failed'] as const)('a preview still starting after its start answered is read until it is %s', async (settled) => {
  const { store, read, changed } = await comingUp();
  await vi.advanceTimersByTimeAsync(2_000);
  expect(store.previews.get('p-1')?.state).toBe('starting');
  expect(changed).toEqual([]);
  read.state = settled;
  await vi.advanceTimersByTimeAsync(2_000);
  expect(store.previews.get('p-1')?.state).toBe(settled);
  expect(changed).toEqual(['p-1']);
  expect(vi.getTimerCount()).toBe(0);
});

test('the readiness poll ends on stop, on shutdown and at its ceiling; the health check still reads a starting preview', async () => {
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

test('workspace annotations see their own running page even when main is stopped, and never borrow main', async () => {
  const { manager, project, start, stop, upstream, container } = composeWorkspaceHost();
  await start(workspace);
  expect((await manager.status(project)).state).toBe('stopped');
  expect(await upstream(workspace)).toMatchObject({ answer: { output: { upstream: `http://127.0.0.1:${container(workspace)!.port}`, surface: 'web' } } });
  await stop(workspace);
  await start();
  expect(await upstream(workspace)).toMatchObject({ answer: { output: { upstream: null, url: null } } });
});

test('workspace cleanup leaves main and a sibling running, including when the requested slot never started', async () => {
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

test('workspace host, mount and engine tools reach only the workspace, even with ambiguous short IDs', async () => {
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
});

test('workspace HTTP and WebSocket requests preserve the path and strip sign-in headers on both routes', async () => {
  const { manager, sidecar, close, url: http } = await previewHost();
  const app = createServer((req, res) => res.end(JSON.stringify([req.url, req.headers.cookie, req.headers['cf-access-jwt-assertion']])));
  const relay = createServer();
  const seen: string[] = [];
  app.on('upgrade', (req, socket) => {
    seen.push([req.url, req.headers.cookie, req.headers['cf-access-jwt-assertion']].join('|'));
    socket.end('HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n');
  });
  relay.on('upgrade', (req, socket, head) => void manager.upgrades.handle(req, socket, head));
  onTestFinished(async () => {
    app.close();
    relay.close();
    await close();
  });
  const listen = async (server: typeof app) => {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    return 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
  };
  sidecar.upstreams.set(workspaceKey, await listen(app));
  sidecar.upstreams.set('p-a', sidecar.upstreams.get(workspaceKey)!);
  await manager.control('p-a', { action: 'start' });
  const url = await listen(relay);
  await manager.control('p-a', { action: 'start', sessionId });
  for (const [host, prefix, path] of [
    [workspaceHost, '', '/page'],
    ['relay.example.test', mount, '/page'],
    ['relay.example.test', '/preview/p-a', '/w/settings?q=/page'],
  ] as const) {
    const headers = { host, cookie: 'relay_session=x; theme=dark', 'cf-access-jwt-assertion': 'secret' };
    const page = await new Promise<string>((resolve, reject) => {
      request(http + prefix + path, { headers }, (res) => {
        let body = '';
        res.on('data', (chunk) => { body += chunk; });
        res.on('end', () => resolve(body));
      }).on('error', reject).end();
    });
    expect(JSON.parse(page)).toEqual([path, 'theme=dark', null]);
    await new Promise<void>((resolve, reject) => {
      const req = request(url + prefix + path, { headers: { ...headers, connection: 'Upgrade', upgrade: 'websocket' } });
      req.on('upgrade', (_, socket) => { socket.destroy(); resolve(); });
      req.on('response', (res) => { res.resume(); reject(new Error(String(res.statusCode))); });
      req.on('error', reject);
      req.end();
    });
  }
  expect(seen).toEqual(['/page|theme=dark|', '/page|theme=dark|', '/w/settings?q=/page|theme=dark|']);
});

test('standalone annotations use the workspace in the route even if the body names another session', async () => {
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
});

test('local Compose uses the registered checkout and distinct bounded names for workspace containers', async () => {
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
});


test('shutdown removes detached workspace stacks while the main stack survives a restart', async () => {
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
});

test('Compose keeps the fixed main port and publishes the same container port independently for a workspace', async () => {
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
});

describe('exec', () => {
  let host: Awaited<ReturnType<typeof previewHost>>;
  afterEach(() => host.close());

  const exec = (service: string, callId: number) =>
    host.manager.answer('p-a', { type: 'preview.command', callId, command: { tool: 'exec', input: { service, command: 'ls' } } });

  test("preview exec runs only in the calling project's own preview container, through the authenticated sidecar", async () => {
    host = await previewHost();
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
});

describe('idle', () => {
  let host: Awaited<ReturnType<typeof previewHost>>;
  afterEach(() => host.close());

  test('an unvisited preview stops after the idle window, a visited or pinned one keeps running', async () => {
    host = await previewHost();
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
  });

  test('overlapping idle sweeps stop each preview once, and one restarted after its idle window is not swept', async () => {
    host = await previewHost();
    const { manager, store, clock, sidecar } = host;
    await manager.control('p-a', { action: 'start' });
    await manager.control('p-b', { action: 'start' });

    clock.now += IDLE_MS + 1;
    await manager.control('p-b', { action: 'restart' });
    expect(await Promise.all([manager.stopIdle(), manager.stopIdle()])).toEqual([['p-a'], ['p-a']]);
    expect(sidecar.calls.filter(({ path }) => path === '/previews/p-a/stop')).toHaveLength(1);
    expect(store.previews.get('p-b')).toMatchObject({ state: 'running' });
  });
});
