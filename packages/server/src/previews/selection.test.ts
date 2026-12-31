import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openGlobalStore } from '@relay-v3/storage';
import { afterEach, expect, test, vi } from 'vitest';
import { controlStore } from '../control/fixture';
import { ExternalAdapter, PreviewManager, WebComposeAdapter } from '../index';
import { PreviewError } from './errors';
import { APP, CATALOG_WITH_PROVIDER, IDLE_MS, NODE, previewHost, saveRecipe, SILENT, visit } from './fixture';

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
