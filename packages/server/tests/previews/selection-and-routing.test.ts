import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer, request } from 'node:http';
import type { AddressInfo } from 'node:net';
import { openGlobalStore } from '@relay-v3/storage';
import { afterEach, expect, test, vi, describe } from 'vitest';
import { controlStore } from '../control/fixture';
import { ExternalAdapter, PreviewManager, WebComposeAdapter } from '../../src/index';
import { PreviewError } from '../../src/previews/errors';
import { APP, CATALOG_WITH_PROVIDER, IDLE_MS, NODE, previewHost, saveRecipe, SILENT, visit, TOKEN } from './fixture';

describe('selection', () => {
  let host: Awaited<ReturnType<typeof previewHost>>;
  let folders: string[] = [];
  afterEach(async () => {
    vi.restoreAllMocks();
    await host.close();
    for (const folder of folders) rmSync(folder, { recursive: true, force: true });
    folders = [];
  });

  const folder = (): string => {
    const made = realpathSync(mkdtempSync(join(tmpdir(), 'relay-selection-')));
    folders.push(made);
    return made;
  };

  test('a preview runs on the adapter its recipe needs, and one with no Compose preview is stopped without a sidecar 404', async () => {
    host = await previewHost();
    const { manager, sidecar, store } = host;
    store.projects.add({ id: 'p-c', name: 'C', path: '/projects/c', position: 2 });
    saveRecipe(manager, 'p-a', 'docker compose -f compose.yaml up');
    saveRecipe(manager, 'p-b', 'npm run dev');

    // a Compose recipe asks the sidecar; a plain local recipe, or none saved yet, never does
    expect(await manager.status('p-a')).toMatchObject({ state: 'stopped', adapter: 'web-compose' });
    const sidecarCalls = sidecar.calls.length;
    expect(await manager.status('p-b')).toMatchObject({ state: 'stopped', services: [], adapter: 'web-process' });
    expect(await manager.status('p-c')).toMatchObject({ state: 'stopped', url: null, services: [], adapter: 'web-process' });
    expect(sidecar.calls.length).toBe(sidecarCalls);

    // a sidecar without preview routes (v2's) answers 404: the Compose preview is stopped, not an error
    sidecar.serves = false;
    expect(await manager.status('p-a')).toMatchObject({ state: 'stopped', services: [], adapter: 'web-compose' });
  });

  test('a recipe saved after a run picks its adapter afresh: Compose to a local command and back', async () => {
    host = await previewHost();
    const { manager, sidecar } = host;
    const sidecarCalls = (action: string) => sidecar.calls.filter((call) => call.path === `/previews/p-a/${action}`).length;
    await manager.control('p-a', { action: 'start' });
    expect(await manager.status('p-a')).toMatchObject({ state: 'running', adapter: 'web-compose' });

    // a running preview stays on its adapter until it is started again, which stops it there and moves it
    saveRecipe(manager, 'p-a', 'npm run dev');
    expect(await manager.status('p-a')).toMatchObject({ state: 'running', adapter: 'web-compose' });
    // (the fixture's folder does not exist, so the local adapter refuses it: it was asked, not the sidecar)
    await expect(manager.control('p-a', { action: 'start' })).rejects.toMatchObject({ code: 'invalid', message: expect.stringContaining('cannot be used') });
    expect(sidecarCalls('stop')).toBe(1);
    expect((await manager.status('p-a')).adapter).toBe('web-process');

    // stopped, a Compose recipe goes back to the sidecar for status and start alike
    await manager.control('p-a', { action: 'stop' });
    saveRecipe(manager, 'p-a', 'docker compose up');
    expect(await manager.status('p-a')).toMatchObject({ state: 'stopped', adapter: 'web-compose' });
    await manager.control('p-a', { action: 'start' });
    expect(sidecarCalls('start')).toBe(2);
    expect(await manager.status('p-a')).toMatchObject({ state: 'running', adapter: 'web-compose' });
  });

  test('a config needs an adapter registered for its kind, a start needs a config, and what an adapter cannot do is refused', async () => {
    host = await previewHost();
    const { manager, sidecar, store } = host;
    store.projects.add({ id: 'p-c', name: 'C', path: '/projects/c', position: 2 });
    const invalid = { code: 'invalid' };

    await expect(manager.control('p-c', { action: 'start' })).rejects.toMatchObject({ ...invalid, message: expect.stringContaining('Nothing is configured') });
    // without a Preview Browser on the host there is nothing to open, and nothing to close
    await expect(manager.control('p-c', { action: 'openBrowser' })).rejects.toMatchObject({ ...invalid, message: 'Preview Browser is not available on this host' });
    await expect(manager.control('p-c', { action: 'closeBrowser' })).resolves.toBeUndefined();
    const bare = controlStore({ now: 1 });
    const web = new PreviewManager({ store: bare, adapters: [], targets: async () => [], headCommit: async () => null, domain: null, idleMs: 1, now: () => 1 });
    expect(() => web.configure('p-a', { kind: 'console', name: 'job', command: 'node' })).toThrow('No console preview adapter is registered');
    expect(bare.previews.get('p-a')?.config ?? null).toBeNull();

    // the Compose and process adapters take no input; arguments are a console's
    await expect(manager.control('p-a', { action: 'stdin', data: 'y\n' })).rejects.toMatchObject(invalid);
    await expect(manager.control('p-a', { action: 'start', args: ['-v'] })).rejects.toMatchObject(invalid);
    await manager.control('p-a', { action: 'clearLogs' });

    // a rebuild stops what runs and starts it again through the sidecar
    await manager.control('p-a', { action: 'start' });
    await manager.control('p-a', { action: 'rebuild' });
    const calls = (action: string) => sidecar.calls.filter((call) => call.path === `/previews/p-a/${action}`).length;
    expect([calls('stop'), calls('start')]).toEqual([1, 2]);
    // only the rebuild asks the sidecar to build afresh
    expect(sidecar.calls.filter((call) => call.path === '/previews/p-a/start').map((call) => call.body['rebuild'])).toEqual([false, true]);

    // a Compose preview restarts one service at a time, through the sidecar
    await manager.control('p-a', { action: 'restartService', service: 'web' });
    expect(calls('restart-service')).toBe(1);
  });

  test('a console preview runs on its own adapter: arguments, input and cleared logs reach the program, and it is shown without a page', async () => {
    host = await previewHost();
    const { manager, worktrees, store } = host;
    const feat = { branch: 'feat', path: folder() };
    worktrees.set('/projects/a', [{ branch: 'main', path: '/projects/a' }, feat]);
    const echo = `${NODE} "console.log('args ' + process.argv.slice(1).join('|')); process.stdin.on('data', (data) => process.stdout.write('got ' + data))"`;
    manager.configure('p-a', { kind: 'console', name: 'job', command: echo, args: ['one'] });
    const lines = async () => (await manager.logs('p-a', {})).lines;

    await manager.control('p-a', { action: 'start', target: feat });
    expect(await manager.status('p-a')).toMatchObject({
      state: 'running', adapter: 'console', surface: 'console', url: null, target: feat, services: [{ name: 'job', state: 'running', pid: expect.any(Number) }],
    });
    expect(store.previews.get('p-a')).toMatchObject({ state: 'running', url: null });
    await expect.poll(lines).toEqual(['args one']);

    // typing into it is a visit, as it is never proxied: the idle sweep leaves it running
    host.clock.now += IDLE_MS + 1;
    await manager.control('p-a', { action: 'stdin', data: 'hi' });
    await expect.poll(lines).toEqual(['args one', 'got hi']);
    expect(await manager.stopIdle()).toEqual([]);
    await manager.control('p-a', { action: 'clearLogs' });
    expect(await lines()).toEqual([]);

    // a restart runs it with the arguments given, on the worktree it was last on
    await manager.control('p-a', { action: 'restart', args: ['two', 'three'] });
    await expect.poll(lines).toEqual(['args two|three']);
    expect(await manager.status('p-a')).toMatchObject({ target: feat });
    await expect(manager.control('p-a', { action: 'restartService', service: 'job' })).rejects.toMatchObject({ code: 'invalid' });

    // a stopped console takes no input; the console preview is no page, so nothing is proxied
    await manager.control('p-a', { action: 'stop' });
    await expect(manager.control('p-a', { action: 'stdin', data: 'late' })).rejects.toMatchObject({ code: 'conflict' });
  });

  test('a running preview reports sourceUpdated once its checkout HEAD moves, until it is restarted, rebuilt or refreshed', async () => {
    const onSourceChanged = vi.fn();
    host = await previewHost(undefined, onSourceChanged);
    const { manager, heads } = host;
    heads.set('/projects/a', 'aaa1111');
    await manager.control('p-a', { action: 'start' });
    expect((await manager.status('p-a')).sourceUpdated).toBeUndefined();
    heads.set('/projects/a', 'bbb2222');
    expect(await manager.status('p-a')).toMatchObject({ state: 'running', sourceUpdated: true });
    await manager.control('p-a', { action: 'restart' });
    expect((await manager.status('p-a')).sourceUpdated).toBeUndefined();
    heads.set('/projects/a', 'ccc3333');
    await manager.control('p-a', { action: 'rebuild' });
    expect((await manager.status('p-a')).sourceUpdated).toBeUndefined();
    heads.set('/projects/a', 'ddd4444');
    // refresh updates startedCommit before save() triggers open tabs to re-read status
    const origSave = host.store.previews.save.bind(host.store.previews);
    let statusOnSave: ReturnType<typeof manager.status> | undefined;
    vi.spyOn(host.store.previews, 'save').mockImplementationOnce((...args) => {
      const result = origSave(...args);
      statusOnSave = manager.status('p-a');
      return result;
    });
    await manager.control('p-a', { action: 'refresh' });
    expect((await statusOnSave)?.sourceUpdated).toBeUndefined();
    expect((await manager.status('p-a')).sourceUpdated).toBeUndefined();

    // the health check tells open tabs once when HEAD moves, not again while it stays moved,
    // and tells them again when a new commit lands immediately after refresh, restart or stop+start (without an intervening sweep)
    await manager.checkActive();
    expect(onSourceChanged).not.toHaveBeenCalled();
    heads.set('/projects/a', 'eee5555');
    await manager.checkActive();
    await manager.checkActive();
    expect(onSourceChanged).toHaveBeenCalledTimes(1);
    expect(onSourceChanged).toHaveBeenCalledWith('p-a');
    await manager.control('p-a', { action: 'refresh' });
    heads.set('/projects/a', 'fff6666');
    await manager.checkActive();
    expect(onSourceChanged).toHaveBeenCalledTimes(2);
    await manager.control('p-a', { action: 'restart' });
    heads.set('/projects/a', '0007777');
    await manager.checkActive();
    expect(onSourceChanged).toHaveBeenCalledTimes(3);

    await manager.control('p-a', { action: 'stop' });
    heads.set('/projects/a', '1118888');
    expect((await manager.status('p-a')).sourceUpdated).toBeUndefined();
    await manager.control('p-a', { action: 'start' });
    heads.set('/projects/a', '2229999');
    await manager.checkActive();
    expect(onSourceChanged).toHaveBeenCalledTimes(4);
  });

  test('an external preview is shown at its own address and is no page of the server', async () => {
    host = await previewHost();
    const { store } = host;
    let head = 'aaa1111';
    const external = new PreviewManager({
      store, adapters: [new ExternalAdapter(store, CATALOG_WITH_PROVIDER)], targets: async () => [], headCommit: async () => head, domain: 'example.test', idleMs: 1_000, now: () => 1,
    });
    external.configure('p-a', { kind: 'external', integrationKey: 'docker-registry', url: 'https://staging.example.com/' });

    await external.control('p-a', { action: 'start' });
    expect(await external.status('p-a')).toMatchObject({
      state: 'running', adapter: 'external', surface: 'embed', url: 'https://staging.example.com/', target: null, externalAvailable: false,
    });
    expect(store.previews.get('p-a')).toMatchObject({ state: 'running', url: 'https://staging.example.com/' });
    // a hosted page is not the local checkout: a local commit never asks for a restart
    head = 'bbb2222';
    expect((await external.status('p-a')).sourceUpdated).toBeUndefined();
    await external.control('p-a', { action: 'stop' });
    expect(await external.status('p-a')).toMatchObject({ state: 'stopped', url: null });
  });

  test('a start the adapter refuses leaves the running preview, its row and its health report as they were', async () => {
    host = await previewHost();
    const { manager, store, worktrees } = host;
    const feat = { branch: 'feat', path: folder() };
    worktrees.set('/projects/a', [{ branch: 'main', path: '/projects/a' }, feat]);
    saveRecipe(manager, 'p-a', APP);
    await manager.control('p-a', { action: 'start', target: feat });
    const row = store.previews.get('p-a');

    manager.configure('p-a', { kind: 'web-process', services: [{ name: 'web', command: APP, cwd: '../elsewhere' }] });
    await expect(manager.control('p-a', { action: 'start' })).rejects.toMatchObject({ code: 'invalid' });
    expect(store.previews.get('p-a')).toMatchObject({ state: 'running', url: row?.url });
    expect(await manager.status('p-a')).toMatchObject({ state: 'running', adapter: 'web-process', target: feat });
    expect(store.pendingHandoffs.claimPreviews()).toBeUndefined();

    // one that ran and failed is recorded failed, and reported
    saveRecipe(manager, 'p-a', 'exit 4');
    await expect(manager.control('p-a', { action: 'start' })).rejects.toMatchObject({ code: 'failed' });
    expect(store.previews.get('p-a')).toMatchObject({ state: 'failed' });
    expect(store.pendingHandoffs.claimPreviews()?.failures).toHaveLength(1);

    // the failed run is let go of once another kind is saved, so moving back reads stopped rather than that old failure
    manager.configure('p-a', { kind: 'console', name: 'job', command: SILENT });
    await manager.control('p-a', { action: 'start', target: feat });
    await manager.control('p-a', { action: 'stop' });
    saveRecipe(manager, 'p-a', APP);
    expect(await manager.status('p-a')).toMatchObject({ state: 'stopped', adapter: 'web-process' });
    expect(store.previews.get('p-a')).toMatchObject({ state: 'stopped' });
  });

  test('a refresh that crashes is recorded failed, and a refresh or stop that a newer start overtook records nothing over it', async () => {
    const database = join(folder(), 'global.db');
    host = await previewHost(undefined, undefined, undefined, undefined, database);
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

  test('a start overtaken by a stop or a newer start never writes over what overtook it', async () => {
    host = await previewHost();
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
  });

  test('a target belongs to the adapter that ran it, and a failed preview with services still running is stopped by the adapter that runs them', async () => {
    host = await previewHost();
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
  });
});

describe('routing', () => {
  let host: Awaited<ReturnType<typeof previewHost>>;
  afterEach(() => host.close());

  test('two projects run concurrent previews, each on its own wildcard origin with its own previews row', async () => {
    host = await previewHost();
    const { manager, store, url } = host;

    await manager.control('p-a', { action: 'start' });
    await manager.control('p-b', { action: 'start' });

    expect(await manager.status('p-a')).toMatchObject({ state: 'running', url: 'https://preview-a.example.test/' });
    expect(await manager.status('p-b')).toMatchObject({ state: 'running', url: 'https://preview-b.example.test/' });
    expect(store.previews.get('p-a')).toMatchObject({ state: 'running', url: 'https://preview-a.example.test/' });
    expect(store.previews.get('p-b')).toMatchObject({ state: 'running', url: 'https://preview-b.example.test/' });

    expect(await visit(url, '/page?x=1', 'preview-p-a.example.test')).toMatch(/^A \/page\?x=1 127\.0\.0\.1:\d+$/);
    expect(await visit(url, '/page?x=1', 'PREVIEW-P-B.example.test:443')).toMatch(/^B \/page\?x=1 /);
    // with no preview host, the path fallback reaches the project named in the path
    expect(await visit(url, '/preview/p-b/deep/page', 'relay.example.test')).toMatch(/^B \/deep\/page /);
    // a host for no running preview is refused, never sent to another project's
    expect(await visit(url, '/', 'preview-p-c.example.test')).toContain('not running');
    // a path that names another host is refused, never sent there (here: the sidecar)
    const inside = host.sidecar.url.replace(/^http:/, '');
    const sidecarCalls = host.sidecar.calls.length;
    expect(await visit(url, `/${inside}/previews/p-b`, 'preview-p-a.example.test')).toContain('not inside the preview');
    expect(await visit(url, `/preview/p-a/${inside}/previews/p-b`, 'relay.example.test')).toContain('not inside the preview');
    expect(host.sidecar.calls.length).toBe(sidecarCalls);
  });

  test('a project is served on its readable name slug, colliding names are told apart by ID, and the project ID still routes', async () => {
    host = await previewHost();
    const { store, sidecar, manager, url } = host;
    const add = async (id: string, name: string, app: string) => {
      store.projects.add({ id, name, path: `/projects/${id}`, position: 5 });
      manager.configure(id, { kind: 'web-compose', composeFile: 'docker-compose.yml' });
      sidecar.upstreams.set(id, sidecar.upstreams.get(app) ?? '');
      await manager.control(id, { action: 'start' });
    };
    await add('abcd1111', 'TikTok', 'p-a');
    expect(await manager.status('abcd1111')).toMatchObject({ url: 'https://preview-tiktok.example.test/' });
    expect(await visit(url, '/x', 'preview-tiktok.example.test')).toMatch(/^A \/x /);
    expect(await visit(url, '/x', 'preview-abcd1111.example.test')).toMatch(/^A \/x /);

    await add('wxyz2222', '  TikTok! ', 'p-b');
    expect(await manager.status('abcd1111')).toMatchObject({ url: 'https://preview-tiktok-abcd.example.test/' });
    expect(await manager.status('wxyz2222')).toMatchObject({ url: 'https://preview-tiktok-wxyz.example.test/' });
    expect(await visit(url, '/', 'preview-tiktok-abcd.example.test')).toMatch(/^A /);
    expect(await visit(url, '/', 'preview-tiktok-wxyz.example.test')).toMatch(/^B /);
    // the shared slug names neither project
    expect(await visit(url, '/', 'preview-tiktok.example.test')).toContain('not running');

    // a rename moves the address at once, and frees the shared slug for the project left with it
    const rename = (name: string) => manager.renameProject('wxyz2222', () => void store.projects.rename('wxyz2222', name));
    expect(await rename('Vine')).toBe('https://preview-vine.example.test/');
    expect(store.previews.get('abcd1111')?.url).toBe('https://preview-tiktok.example.test/');
    expect(await visit(url, '/', 'preview-vine.example.test')).toMatch(/^B /);
    expect(await visit(url, '/', 'preview-tiktok.example.test')).toMatch(/^A /);
    expect(await rename('TikTok')).toBe('https://preview-tiktok-wxyz.example.test/');
  });

  test('a project whose host label would pass 63 characters, or a host with no domain, is served only at its path', async () => {
    host = await previewHost();
    const { store, sidecar, manager } = host;
    const long = 'a'.repeat(56);
    expect(`preview-${long}`).toHaveLength(64);
    store.projects.add({ id: long, name: '長い', path: '/projects/long', position: 2 });
    manager.configure(long, { kind: 'web-compose', composeFile: 'docker-compose.yml' });
    sidecar.upstreams.set(long, sidecar.upstreams.get('p-a') ?? '');
    await manager.control(long, { action: 'start' });
    expect(await manager.status(long)).toMatchObject({ url: `/preview/${long}/` });

    const bare = new PreviewManager({
      store, adapters: [new WebComposeAdapter({ baseUrl: sidecar.url, token: TOKEN })], targets: async () => [], headCommit: async () => null, domain: null, idleMs: IDLE_MS, now: () => host.clock.now,
    });
    await bare.control('p-a', { action: 'start' });
    expect(await bare.status('p-a')).toMatchObject({ url: '/preview/p-a/' });
    expect(await visit(host.url, '/', 'preview-p-a.example.test')).toMatch(/^A /);
  });

  test('the preview app is never handed Relay’s Cloudflare or session sign-in, header or cookie, but keeps its own cookies', async () => {
    host = await previewHost();
    const app = createServer((req, res) => res.end(JSON.stringify(req.headers)));
    await new Promise<void>((resolve) => app.listen(0, '127.0.0.1', resolve));
    host.sidecar.upstreams.set('p-a', `http://127.0.0.1:${(app.address() as AddressInfo).port}`);
    try {
      await host.manager.control('p-a', { action: 'start' });
      const headers = {
        host: 'preview-p-a.example.test', 'cf-access-jwt-assertion': 'jwt', 'cf-access-authenticated-user-email': 'me@example.test',
        cookie: 'CF_Authorization=secret; relay_session=abc.def; theme=dark',
      };
      const seen = await new Promise<Record<string, string>>((resolve, reject) => {
        request(host.url, { headers }, (res) => {
          let text = '';
          res.on('data', (chunk: Buffer) => (text += chunk.toString('utf8')));
          res.on('end', () => resolve(JSON.parse(text) as Record<string, string>));
        }).on('error', reject).end();
      });
      expect(seen).toMatchObject({ cookie: 'theme=dark', 'x-forwarded-host': 'preview-p-a.example.test' });
      expect(Object.keys(seen).filter((name) => name.startsWith('cf-access-'))).toEqual([]);
    } finally {
      await new Promise((resolve) => app.close(resolve));
    }
  });

  test('a browser at a preview that is not running gets an escaped dark placeholder page, an API caller keeps the JSON error', async () => {
    host = await previewHost();
    const { store, manager, url } = host;
    store.projects.add({ id: 'xss1', name: '<script>alert(1)</script>', path: '/projects/xss1', position: 9 });
    manager.configure('xss1', { kind: 'web-compose', composeFile: 'docker-compose.yml' });
    const get = (path: string, hostName: string, accept?: string) =>
      new Promise<{ status: number; headers: Record<string, unknown>; body: string }>((resolve, reject) => {
        request(`${url}${path}`, { headers: { host: hostName, ...(accept ? { accept } : {}) } }, (res) => {
          let body = '';
          res.on('data', (chunk: Buffer) => (body += chunk.toString('utf8')));
          res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body }));
        }).on('error', reject).end();
      });

    const page = await get('/', 'preview-p-c.example.test', 'text/html,application/xhtml+xml');
    expect(page).toMatchObject({ status: 503, headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' } });
    expect(page.body).toContain('This preview is not running');
    expect(page.body).toContain('Retry');

    await manager.control('xss1', { action: 'start' });
    await manager.control('xss1', { action: 'stop' });
    const stopped = await get('/preview/xss1/', 'relay.example.test', 'text/html');
    expect(stopped.status).toBe(503);
    expect(stopped.body).toContain('&#60;script&#62;alert(1)&#60;/script&#62;');
    expect(stopped.body).not.toContain('<script>alert');

    const api = await get('/', 'preview-p-c.example.test', 'application/json');
    expect(api).toMatchObject({ status: 503, headers: { 'content-type': 'application/json' } });
    expect(JSON.parse(api.body)).toEqual({ error: 'This preview is not running' });

    const row = store.previews.get('xss1');
    if (!row) throw new Error('xss1 has no previews row');
    store.previews.save({ ...row, state: 'starting' });
    const starting = await get('/preview/xss1/', 'relay.example.test', 'text/html');
    expect(starting.status).toBe(503);
    expect(starting.body).toContain('This preview is starting');
    expect(starting.body).toContain('<meta http-equiv="refresh" content="3">');
    expect(starting.body).toContain('reloads automatically');

    store.previews.save({ ...row, state: 'failed' });
    const failed = await get('/preview/xss1/', 'relay.example.test', 'text/html');
    expect(failed.status).toBe(503);
    expect(failed.body).toContain('<span class="badge">failed</span>');
    expect(failed.body).not.toContain('http-equiv="refresh"');

    // a running preview whose upstream has gone away is a 502: the page for a browser, the JSON error for anyone else
    const gone = createServer();
    await new Promise<void>((resolve) => gone.listen(0, '127.0.0.1', resolve));
    host.sidecar.upstreams.set('p-a', `http://127.0.0.1:${(gone.address() as AddressInfo).port}`);
    await new Promise((resolve) => gone.close(resolve));
    await manager.control('p-a', { action: 'start' });
    const down = await get('/', 'preview-p-a.example.test', 'text/html');
    expect(down).toMatchObject({ status: 502, headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' } });
    expect(down.body).toContain('The preview did not answer');
    expect(down.body).toContain('Retry');
    const downApi = await get('/', 'preview-p-a.example.test');
    expect(downApi).toMatchObject({ status: 502, headers: { 'content-type': 'application/json' } });
    expect(JSON.parse(downApi.body)).toMatchObject({ error: expect.stringContaining('The preview did not answer') });
  });

  test('setNetwork moves previews to another domain at once, and a network host with none serves them only at their path', async () => {
    host = await previewHost();
    const { manager, store, url } = host;
    await manager.control('p-a', { action: 'start' });

    await manager.setNetwork({ listenMode: 'network', previewDomain: 'other.test', relayPort: 4170 });
    expect(await visit(url, '/x', 'preview-p-a.other.test')).toMatch(/^A \/x /);
    expect(await visit(url, '/x', 'preview-p-a.example.test')).not.toMatch(/^A /);
    expect((await manager.status('p-a')).url).toBe('https://preview-a.other.test/');
    expect(store.previews.get('p-a')?.url).toBe('https://preview-a.other.test/');

    await manager.setNetwork({ listenMode: 'network', previewDomain: null, relayPort: 4170 });
    expect(await visit(url, '/x', 'preview-p-a.other.test')).not.toMatch(/^A /);
    expect(await visit(url, '/preview/p-a/x', 'relay.other.test')).toMatch(/^A \/x /);
    expect((await manager.status('p-a')).url).toBe('/preview/p-a/');
    expect(store.previews.get('p-a')?.url).toBe('/preview/p-a/');
  });

  test('the public address of a preview is known while stopped, and Relay’s own host under the domain is learned from the pages it serves', async () => {
    host = await previewHost();
    const { manager, url } = host;
    expect(await manager.status('p-a')).toMatchObject({ state: 'stopped', url: null, publicUrl: 'https://preview-a.example.test/' });
    manager.configure('p-b', { kind: 'external', integrationKey: 'docker-registry', url: 'https://staging.example.org/' });
    expect(await manager.status('p-b')).toMatchObject({ publicUrl: 'https://staging.example.org/' });

    expect(manager.hostNames()).toEqual({ previewDomain: 'example.test' });
    // the launcher's own host is not Relay's main one, and no other has been seen yet
    await visit(url, '/', 'preview.example.test');
    expect(manager.hostNames()).toEqual({ previewDomain: 'example.test' });
    // the bare domain counts only once Relay was reached there, and a sibling host is preferred to it
    await visit(url, '/', 'example.test');
    expect(manager.hostNames().relayHost).toBe('example.test');
    await visit(url, '/', 'relay.example.test');
    expect(manager.hostNames().relayHost).toBe('relay.example.test');
    await manager.setNetwork({ previewDomain: null, listenMode: 'network', relayPort: 4170 });
    expect(manager.hostNames()).toEqual({});
  });
});
