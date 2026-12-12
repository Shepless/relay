// Test-only: never imported by a program. A mock `relay-updater` sidecar, stand-in preview web apps, and a manager
// wired to them (and to a real local web-process adapter) over loopback HTTP with a fake clock.
import { createServer, request, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { controlStore } from '../control/fixture';
import { json, router } from '../http/router';
import { legacyRecipeToConfig, type PreviewTarget } from '@relay-v3/contract';
import { PreviewManager, WebComposeAdapter, WebProcessAdapter } from '../index';

export const TOKEN = 'updater-secret';
export const IDLE_MS = 30 * 60_000;

interface Container {
  id: string;
  service: string;
  project: string;
  preview: boolean;
  state: 'stopped' | 'starting' | 'running' | 'failed';
}

interface SidecarCall {
  method: string;
  path: string;
  token: string | undefined;
  body: Record<string, unknown>;
}

/** The mock sidecar: what each project's preview is, the containers each lists, and every call it was given. */
interface Sidecar {
  readonly url: string;
  readonly calls: SidecarCall[];
  /** The containers a project's preview lists once started (by default one `web` container of its own). */
  readonly containers: Map<string, Container[]>;
  /** Where each project's web service answers once started. */
  readonly upstreams: Map<string, string>;
  /** Projects whose preview has crashed: it lists its containers, and itself, as `failed`. */
  readonly failing: Set<string>;
  /** False plays v2's `relay-updater`, which has no preview routes and answers every one 404. */
  serves: boolean;
}

async function listen(server: Server, opened: Server[]): Promise<string> {
  opened.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

async function bodyOf(req: IncomingMessage): Promise<Record<string, unknown>> {
  let text = '';
  for await (const chunk of req as AsyncIterable<Buffer>) text += chunk.toString('utf8');
  return text === '' ? {} : (JSON.parse(text) as Record<string, unknown>);
}

async function mockSidecar(opened: Server[]): Promise<Sidecar> {
  const running = new Set<string>();
  const sidecar: Omit<Sidecar, 'url'> = { calls: [], containers: new Map(), upstreams: new Map(), serves: true, failing: new Set() };
  const preview = (projectId: string) => {
    const up = running.has(projectId);
    const crashed = sidecar.failing.has(projectId);
    const containers = sidecar.containers.get(projectId) ?? [{ id: 'aaaaaaaaaaaa', service: 'web', project: projectId, preview: true, state: crashed ? 'failed' : 'running' }];
    return { state: up ? (crashed ? 'failed' : 'running') : 'stopped', upstream: up ? (sidecar.upstreams.get(projectId) ?? null) : null, containers: up ? containers : [] };
  };
  const server = createServer((req, res) => {
    void (async () => {
      const url = new URL(req.url ?? '/', 'http://sidecar');
      const [, , rawId, action = ''] = url.pathname.split('/');
      const projectId = decodeURIComponent(rawId ?? '');
      const token = req.headers['x-updater-token'] as string | undefined;
      const body = await bodyOf(req);
      sidecar.calls.push({ method: req.method ?? 'GET', path: url.pathname, token, body });
      if (token !== TOKEN) return json(res, 401, { error: 'Bad token' });
      if (!sidecar.serves) return json(res, 404, { error: 'Not found' });
      if (action === 'start') running.add(projectId);
      if (action === 'stop') running.delete(projectId);
      if (action === 'exec') return json(res, 200, { exitCode: 0, output: `ran ${String(body['command'])} in ${String(body['containerId'])}` });
      json(res, 200, preview(projectId));
    })();
  });
  return Object.assign(sidecar, { url: await listen(server, opened) });
}

/** A stand-in preview web app: it answers with its name, the path it was asked for and the host it was asked as. */
function webApp(name: string, opened: Server[]): Promise<string> {
  return listen(
    createServer((req, res) => res.end(`${name} ${req.url} ${req.headers.host}`)),
    opened,
  );
}

/** Saves the config a run `recipe` means as the project's preview config. */
export const saveRecipe = (manager: PreviewManager, projectId: string, recipe: string): void => manager.configure(projectId, legacyRecipeToConfig(recipe));

/**
 * Projects `p-a` and `p-b` with saved recipes and web apps `A` and `B`, a manager on `example.test`, served at `url`.
 * Web/Compose (the sidecar) is the default adapter; `worktrees` holds each project folder's branches/worktrees.
 */
export async function previewHost(onUnhealthy?: (projectId: string, detail: string) => void) {
  const opened: Server[] = [];
  const clock = { now: 1_000_000 };
  const store = controlStore(clock);
  const sidecar = await mockSidecar(opened);
  sidecar.upstreams.set('p-a', await webApp('A', opened));
  sidecar.upstreams.set('p-b', await webApp('B', opened));
  const webProcess = new WebProcessAdapter();
  const worktrees = new Map<string, PreviewTarget[]>();
  const manager = new PreviewManager({
    store,
    adapters: [new WebComposeAdapter({ baseUrl: sidecar.url, token: TOKEN }), webProcess],
    targets: async (folder) => worktrees.get(folder) ?? [],
    domain: 'example.test',
    idleMs: IDLE_MS,
    now: () => clock.now,
    ...(onUnhealthy ? { onUnhealthy } : {}),
  });
  saveRecipe(manager, 'p-a', 'docker-compose.yml');
  saveRecipe(manager, 'p-b', 'docker-compose.yml');
  const routes = router({ '/preview/:id/*': manager.pathRoute }, (_req, res) => json(res, 404, { error: 'Not found' }));
  const url = await listen(createServer(manager.serve(routes)), opened);
  const close = async () => {
    await webProcess.stopAll();
    await Promise.all(opened.map((server) => new Promise((resolve) => server.close(resolve))));
  };
  return { clock, store, sidecar, worktrees, manager, url, close };
}

/** GETs `path` from the Relay server at `url` as `host`. */
export function visit(url: string, path: string, host: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const req = request(`${url}${path}`, { headers: { host } }, (res) => {
      let text = '';
      res.on('data', (chunk: Buffer) => (text += chunk.toString('utf8')));
      res.on('end', () => resolve(text));
    });
    req.on('error', reject);
    req.end();
  });
}
