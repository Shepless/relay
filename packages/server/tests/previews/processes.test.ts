import { once } from 'node:events';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, test, vi, describe } from 'vitest';
import { ADAPTER_CAPABILITIES, legacyRecipeToConfig, splitDetails, type PreviewConfig } from '@relay-v3/contract';
import { problemArgs } from '../../src/ws/project-served';
import { PreviewError } from '../../src/previews/errors';
import { APP, NODE, previewHost, saveRecipe, SILENT, visit, CATALOG_WITH_PROVIDER } from './fixture';
import { freePorts } from '../../src/previews/local-process';
import { previewServices } from '../../src/previews/served';
import { WebComposeAdapter } from '../../src/previews/web-compose';
import { WebProcessAdapter } from '../../src/previews/web-process';
import { ConsoleAdapter } from '../../src/previews/console';
import { controlStore } from '../control/fixture';
import { ExternalAdapter, externalAvailable } from '../../src/previews/external';
import { PreviewManager } from '../../src/previews/manager';

describe('web-process', () => {
  let host: Awaited<ReturnType<typeof previewHost>> | undefined;
  let folders: string[] = [];
  const adapter = new WebProcessAdapter();
  const hosted = async () => (host = await previewHost());
  afterEach(async () => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    await adapter.stopAll();
    await host?.close();
    host = undefined;
    for (const folder of folders) rmSync(folder, { recursive: true, force: true });
    folders = [];
  });

  const folder = (): string => {
    const made = realpathSync(mkdtempSync(join(tmpdir(), 'relay-preview-worktree-')));
    folders.push(made);
    return made;
  };

  test('a web-process preview runs the chosen worktree by its own child process, switches branch, pins and stops, beside a Web/Compose one', async () => {
    const { manager, sidecar, worktrees, store, url } = await hosted();
    const main = { branch: 'main', path: '/projects/a' };
    const feat = { branch: 'feat', path: folder() };
    const fix = { branch: 'fix', path: folder() };
    worktrees.set('/projects/a', [main, feat, fix]);
    saveRecipe(manager, 'p-a', APP);

    // p-b keeps the default Web/Compose adapter
    await manager.control('p-b', { action: 'start' });

    await manager.control('p-a', { action: 'start', target: feat });
    expect(await manager.status('p-a')).toMatchObject({
      state: 'running',
      surface: 'web',
      capabilities: ADAPTER_CAPABILITIES['web-process'].capabilities,
      config: legacyRecipeToConfig(APP),
      url: 'https://preview-a.example.test/',
      pinned: false,
      services: [{ name: 'web', state: 'running', entry: true }],
      adapter: 'web-process',
      target: feat,
      targets: [main, feat, fix],
    });
    const first = await visit(url, '/', 'preview-p-a.example.test');
    expect(first).toMatch(new RegExp(`^cwd ${feat.path} pid \\d+$`));
    expect(await manager.answer('p-a', { type: 'preview.command', callId: 1, command: { tool: 'logs', input: { lines: 1 } } })).toMatchObject({
      answer: { output: { lines: [expect.stringMatching(/^\[web\] listening on \d+$/)] } },
    });

    // a refresh restarts the same worktree as a new process
    await manager.control('p-a', { action: 'refresh' });
    const refreshed = await visit(url, '/', 'preview-p-a.example.test');
    expect(refreshed).toMatch(new RegExp(`^cwd ${feat.path} pid \\d+$`));
    expect(refreshed).not.toBe(first);

    // a restart keeps the adapter and switches to the worktree it names
    await manager.control('p-a', { action: 'restart', target: fix });
    expect(await visit(url, '/', 'preview-p-a.example.test')).toMatch(`cwd ${fix.path} pid`);
    expect(await manager.status('p-a')).toMatchObject({ adapter: 'web-process', target: fix });
    // a folder outside the project's worktrees, or arguments for a preview that is no console, are refused before the preview is touched
    await expect(manager.control('p-a', { action: 'restart', target: { branch: null, path: '/etc' } })).rejects.toMatchObject({ code: 'notFound' });
    await expect(manager.control('p-a', { action: 'restart', args: ['-v'] })).rejects.toMatchObject({ code: 'invalid' });
    expect(await manager.status('p-a')).toMatchObject({ state: 'running', adapter: 'web-process', target: fix });

    await manager.control('p-a', { action: 'pin', pinned: true });
    expect(store.previews.get('p-a')).toMatchObject({ state: 'running', pinned: true });

    await manager.control('p-a', { action: 'stop' });
    expect(await manager.status('p-a')).toMatchObject({ state: 'stopped', url: null, services: [], adapter: 'web-process' });
    expect(await visit(url, '/', 'preview-p-a.example.test')).toContain('not running');
    // every Web/Compose call went to p-b's preview: the web-process preview never reached the sidecar
    expect(sidecar.calls.every((call) => call.path.startsWith('/previews/p-b'))).toBe(true);
    expect(await manager.status('p-b')).toMatchObject({ state: 'running', adapter: 'web-compose', target: null });
  });

  test('a preview moved back to Web/Compose starts on its own checkout and leaves no local process behind', async () => {
    const { manager, sidecar, worktrees, url } = await hosted();
    const feat = { branch: 'feat', path: folder() };
    worktrees.set('/projects/a', [{ branch: 'main', path: '/projects/a' }, feat]);
    saveRecipe(manager, 'p-a', APP);
    await manager.control('p-a', { action: 'start', target: feat });

    // a Compose config moves it there, on the own checkout (no folder sent), and stops the local process
    saveRecipe(manager, 'p-a', 'docker-compose.yml');
    await manager.control('p-a', { action: 'start' });
    expect(await manager.status('p-a')).toMatchObject({ state: 'running', adapter: 'web-compose', target: null });
    expect(await visit(url, '/', 'preview-p-a.example.test')).toMatch(/^A \//);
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
    const { manager, store, worktrees, url } = await hosted();
    const feat = { branch: 'feat', path: folder() };
    worktrees.set('/projects/a', [{ branch: 'main', path: '/projects/a' }, feat]);
    saveRecipe(manager, 'p-a', APP);
    await manager.control('p-a', { action: 'start', target: feat });

    // the direct child crashing is seen as a failure
    await visit(url, '/crash', 'preview-p-a.example.test');
    await expect.poll(async () => (await manager.status('p-a')).state).toBe('failed');
    expect(store.previews.get('p-a')).toMatchObject({ state: 'failed' });

    // a recipe that exits at once fails its start, with its last line even when it has no newline after it
    saveRecipe(manager, 'p-a', 'printf "no such app"; exit 4');
    await expect(manager.control('p-a', { action: 'start' })).rejects.toMatchObject({ code: 'failed', message: expect.stringContaining('“web” stopped'), problem: { detail: expect.stringMatching(/exited with 4: no such app$/) } });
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
    const { manager, worktrees, url } = await hosted();
    const feat = { branch: 'feat', path: folder() };
    mkdirSync(join(feat.path, 'app'));
    worktrees.set('/projects/a', [{ branch: 'main', path: '/projects/a' }, feat]);
    const service = (extra: object) => ({ name: 'web', command: APP.replace("'cwd '", "'env ' + process.env.GREETING + ' cwd '"), ...extra });
    manager.configure('p-a', { kind: 'web-process', services: [service({ cwd: 'app', env: { GREETING: 'hi' } })] });
    await manager.control('p-a', { action: 'start', target: feat });
    expect(await visit(url, '/', 'preview-p-a.example.test')).toMatch(new RegExp(`^env hi cwd ${join(feat.path, 'app')} pid`));

    manager.configure('p-a', { kind: 'web-process', services: [service({ cwd: '../elsewhere' })] });
    await expect(manager.control('p-a', { action: 'start', target: feat })).rejects.toMatchObject({ code: 'invalid', message: expect.stringContaining('outside the project') });
    // refused before the live process is halted, so it still runs
    expect(await manager.status('p-a')).toMatchObject({ state: 'running' });
  });

  /** A web app answering with what the server gave it: the `HOST` and `PORT` it must listen on, a leaked `RELAY_*` or `UPDATER_*`, its `NODE_ENV` and its PID. */
  const ENV_APP = `${NODE} "console.log('up ' + process.env.PORT); require('http').createServer((q, s) => s.end(JSON.stringify({ host: process.env.HOST, port: process.env.PORT, secret: process.env.RELAY_TEST_SECRET ?? null, updater: process.env.UPDATER_TOKEN ?? null, docker: process.env.RELAY_DOCKER_TOKEN ?? null, nodeEnv: process.env.NODE_ENV ?? null, pid: process.pid }))).listen(process.env.PORT, '127.0.0.1')"`;
  /** A process that starts a child of its own which outlives it, in the same process group, and tells its PID. */
  const SPAWNER = `${NODE} "const c = require('child_process').spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' }); c.unref(); console.log('grandchild ' + c.pid)"`;

  const services = (...list: object[]): PreviewConfig => ({ kind: 'web-process', services: list as never });
  const run = (config: PreviewConfig, dir = folder()) => ({ config, folder: dir, target: null });
  const alive = (pid: number): boolean => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };
  const answer = async (url: string | null) => (await fetch(url ?? 'http://unreachable.invalid')).json() as Promise<{ host: string; port: string; secret: string | null; updater: string | null; docker: string | null; nodeEnv: string | null; pid: number }>;

  test('up to eight services run side by side on their own ports, the entry is shown, and none sees the server\'s RELAY_ settings', async () => {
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
  });

  test('a service never sees the updater\'s secrets or the container\'s NODE_ENV=production, unless its own config sets NODE_ENV', async () => {
    vi.stubEnv('UPDATER_TOKEN', 'leaked');
    vi.stubEnv('RELAY_DOCKER_TOKEN', 'leaked');
    vi.stubEnv('NODE_ENV', 'production');
    const status = await adapter.start('p', run(services({ name: 'plain', command: ENV_APP, entry: true }, { name: 'explicit', command: ENV_APP, env: { NODE_ENV: 'development' } })));
    const [plain, explicit] = status.services ?? [];

    expect(await answer(await adapter.upstream('p'))).toMatchObject({ updater: null, docker: null, nodeEnv: null });
    // start() only waits for the entry service, so the side service may still be binding its port
    await expect.poll(() => answer(`http://127.0.0.1:${explicit?.port}/`).catch(() => null)).toMatchObject({ updater: null, docker: null, nodeEnv: 'development' });
    expect(plain?.port).not.toBe(explicit?.port);
  });

  test('restarting a service replaces only that service, on the same port', async () => {
    const before = await adapter.start('p', run(services({ name: 'api', command: ENV_APP }, { name: 'web', command: ENV_APP, entry: true })));
    const [api, web] = before.services ?? [];

    const after = await adapter.restartService('p', 'api');
    const [apiAfter, webAfter] = after.services ?? [];
    expect(apiAfter?.pid).not.toBe(api?.pid);
    expect(apiAfter?.port).toBe(api?.port);
    expect(webAfter?.pid).toBe(web?.pid);
    expect(alive(api?.pid ?? 0)).toBe(false);
    await expect(adapter.restartService('p', 'nope')).rejects.toMatchObject({ code: 'notFound' });
  });

  test('each service keeps its last 1,000 lines, and so do all of them merged', async () => {
    const noisy = `${NODE} "for (let i = 1; i <= 1500; i++) console.log('line ' + i); require('http').createServer((q, s) => s.end('ok')).listen(process.env.PORT, '127.0.0.1')"`;
    await adapter.start('p', run(services({ name: 'web', command: noisy })));
    await expect.poll(async () => (await adapter.logs('p', {})).lines.at(-1)).toBe('[web] line 1500');
    const own = (await adapter.logs('p', { service: 'web' })).lines;
    expect([own.length, own[0]]).toEqual([1000, 'line 501']);
    expect((await adapter.logs('p', {})).lines).toHaveLength(1000);
  });

  test('a config that cannot run is refused before the running preview is touched', async () => {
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
  });

  test('a service that exits ends the start with how and why, the others are ended, and what it printed stays readable', async () => {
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
  });

  test.each([
    ['a signal from outside', 'kill -KILL $$', 'preview_service_killed', /was ended by SIGKILL|exited with 137/],
    ['a script that may not be executed', 'touch job.sh && ./job.sh', 'preview_command_missing', /exited with 126/],
    ['a command that is not there', 'relay-no-such-command', 'preview_command_missing', /exited with 127/],
  ])('%s is worded for the owner, the exit kept as detail', async (_why, command, reason, detail) => {
    const adapter = new WebProcessAdapter();
    await expect(adapter.start('p', run(services({ name: 'web', command })))).rejects.toMatchObject({ problem: { reason, detail: expect.stringMatching(detail) } });
    await adapter.stop('p');
  });

  test('stopping ends what a service started even when the service itself had exited, and leaves no process behind', async () => {
    await adapter.start('p', run(services({ name: 'web', command: ENV_APP, entry: true }, { name: 'setup', command: SPAWNER })));
    await expect.poll(async () => (await adapter.logs('p', { service: 'setup' })).lines[0]).toMatch(/^grandchild \d+$/);
    const grandchild = Number((await adapter.logs('p', { service: 'setup' })).lines[0]?.split(' ')[1]);
    const web = (await adapter.status('p')).services?.find((service) => service.name === 'web')?.pid ?? 0;
    // the service itself is done, and what it started is not
    await expect.poll(async () => (await adapter.status('p')).services?.[1]?.state).toBe('stopped');
    expect([alive(grandchild), alive(web)]).toEqual([true, true]);

    await adapter.stop('p');
    expect([alive(grandchild), alive(web)]).toEqual([false, false]);
  });

  /** Answers on `host` at `$PORT`. */
  const serving = (host: string) => `${NODE} "require('http').createServer((q, s) => s.end('ok')).listen(process.env.PORT, '${host}')"`;

  test('an entry or named-port service that listens only on IPv6 loopback fails the start saying how to fix it', async () => {
    const noGrace = new WebProcessAdapter(0);
    const failure = (name: string) => ({ code: 'failed', message: expect.stringMatching(new RegExp(`“${name}” listens only on IPv6 loopback.*127\\.0\\.0\\.1`)) });
    await expect(noGrace.start('p', run(services({ name: 'web', command: serving('::1') })))).rejects.toMatchObject(failure('web'));
    expect((await noGrace.status('p')).services?.[0]?.state).toBe('failed');

    const [port] = await freePorts(1, new Set());
    await expect(noGrace.start('p', run(services({ name: 'web', command: serving('127.0.0.1') }, { name: 'api', command: serving('::1'), port })))).rejects.toMatchObject(failure('api'));
    await noGrace.stopAll();
  });

  test('another program already on the port\'s IPv6 loopback is not taken for the service', async () => {
    const noGrace = new WebProcessAdapter(0);
    const [port = 0] = await freePorts(1, new Set());
    const other = createServer().listen(port, '::1');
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
  });

  test('saving a config whose restart fails answers that it was saved, with the cause in plain words', async () => {
    const { manager, store, worktrees } = await hosted();
    const feat = { branch: 'feat', path: folder() };
    worktrees.set('/projects/a', [{ branch: 'main', path: '/projects/a' }, feat]);
    saveRecipe(manager, 'p-a', APP);
    await manager.control('p-a', { action: 'start', target: feat });
    const { rpcs } = previewServices(manager, () => () => undefined);
    const config: PreviewConfig = { kind: 'web-process', services: [{ name: 'web', command: 'exit 4', entry: true }] };
    await expect(rpcs['preview.configure']!('p-a', { config, startNew: true })).rejects.toMatchObject({
      code: 'failed',
      message: 'Saved, but the preview couldn’t restart. “web” stopped, so the preview isn’t running. Open the logs to see what it printed.',
      problem: { reason: 'preview_restart_failed', detail: 'The web service exited with 4' },
    });
    expect(store.previews.get('p-a')?.config).toEqual(config);
    // an agent's start keeps the cause, apart from the sentence
    expect(await manager.answer('p-a', { type: 'preview.command', callId: 1, command: { tool: 'control', input: { action: 'start', target: feat } } })).toMatchObject({
      type: 'preview.error', error: { code: 'failed', reason: 'preview_service_crashed', detail: 'The web service exited with 4' },
    });
  });

  test('a preview whose address cannot be read is explained without the raw text behind it', async () => {
    const { manager, url } = await hosted();
    await manager.control('p-b', { action: 'start' });
    vi.spyOn(WebComposeAdapter.prototype, 'upstream').mockRejectedValue(new PreviewError('failed', ...problemArgs('preview_compose_failed', undefined, 'relay-docker refused: 500')));
    const page = await visit(url, '/', 'preview-p-b.example.test');
    expect(page).toContain('Docker couldn’t start this preview');
    expect(page).not.toMatch(/Technical details|relay-docker/);
  });

  test('a service that came up stays running when its page stops answering, and its startup steps agree', async () => {
    const stalls = `${NODE} "let n = 0; require('http').createServer((q, s) => { if (n++ === 0) s.end('up'); }).listen(process.env.PORT, '127.0.0.1')"`;
    await adapter.start('stalls', run(services({ name: 'web', command: stalls })));
    expect(await adapter.status('stalls')).toMatchObject({ state: 'running', services: [{ state: 'running' }], steps: [{ state: 'done' }, { label: 'web listening', state: 'done' }] });
  });
});

describe('console', () => {
  const adapter = new ConsoleAdapter();
  let folders: string[] = [];
  afterEach(async () => {
    await adapter.stopAll();
    for (const folder of folders) rmSync(folder, { recursive: true, force: true });
    folders = [];
  });

  const folder = (): string => {
    const made = realpathSync(mkdtempSync(join(tmpdir(), 'relay-console-')));
    folders.push(made);
    return made;
  };
  /** Prints a coloured line, the colour setting it was given and its arguments, then keeps running. */
  const REPORT = `${NODE} "console.log('\\x1b[31mred\\x1b[0m FORCE=' + process.env.FORCE_COLOR + ' ' + process.argv.slice(1).join('|')); setInterval(() => {}, 1000)"`;
  /** Starts a child of its own that outlives it, in the same process group, and tells its PID. */
  const SPAWNER = `${NODE} "const c = require('child_process').spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' }); c.unref(); console.log('grandchild ' + c.pid)"`;

  const job = (extra: Partial<Extract<PreviewConfig, { kind: 'console' }>> = {}): PreviewConfig => ({ kind: 'console', name: 'job', command: SILENT, ...extra });
  const run = (config: PreviewConfig, extra: { folder?: string; args?: string[] } = {}) => ({ config, folder: extra.folder ?? folder(), target: null, ...(extra.args ? { args: extra.args } : {}) });
  const lines = async (service?: string) => (await adapter.logs('p', service === undefined ? {} : { service })).lines;
  const alive = (pid: number): boolean => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };

  test('colour codes are printed as they are, and the arguments given for one run, else the config, reach the command quoted', async () => {
    await adapter.start('p', run(job({ command: REPORT, args: ["it's", 'two words'] })));
    await expect.poll(() => lines()).toEqual(['\x1b[31mred\x1b[0m FORCE=1 it\'s|two words']);

    // arguments for this run replace the config's, and are never read by the shell
    await adapter.start('p', run(job({ command: REPORT, args: ['unused'] }), { args: ['$HOME', '; echo pwned'] }));
    await expect.poll(() => lines()).toEqual(['\x1b[31mred\x1b[0m FORCE=1 $HOME|; echo pwned']);
  });

  test('input is written to a running program, bounded to 4 KB, and refused once it is stopped', async () => {
    const echo = `${NODE} "process.stdin.on('data', (data) => process.stdout.write('got ' + data))"`;
    await expect(adapter.writeStdin('p', 'early')).rejects.toMatchObject({ code: 'conflict' });
    await adapter.start('p', run(job({ command: echo })));

    await adapter.writeStdin('p', 'hello');
    await expect.poll(() => lines()).toEqual(['got hello']);
    // the bound is bytes, not characters
    await expect(adapter.writeStdin('p', 'x'.repeat(4_097))).rejects.toMatchObject({ code: 'invalid' });
    await expect(adapter.writeStdin('p', '€'.repeat(1_400))).rejects.toMatchObject({ code: 'invalid' });

    await adapter.stop('p');
    await expect(adapter.writeStdin('p', 'late')).rejects.toMatchObject({ code: 'conflict' });
    expect(await lines('job')).toEqual([]);
  });

  test('a program that exits non-zero is failed with its code and what it said; exiting 0 or being stopped is not, and the last code is kept', async () => {
    await adapter.start('p', run(job({ command: 'echo oops >&2; exit 3' })));
    await expect.poll(async () => (await adapter.status('p')).state).toBe('failed');
    expect(await adapter.status('p')).toMatchObject({ lastExitCode: 3, lastError: 'The command exited with 3: oops', services: [{ name: 'job', state: 'failed', exitCode: 3 }] });
    // clearing the output clears what said why
    await adapter.clearLogs('p');
    expect((await adapter.status('p')).lastError).toBe('The command exited with 3');

    await adapter.start('p', run(job({ command: 'exit 4' })));
    await expect.poll(async () => (await adapter.status('p')).lastError).toBe('The command exited with 4');

    await adapter.start('p', run(job({ command: 'exit 0' })));
    await expect.poll(async () => (await adapter.status('p')).state).toBe('stopped');
    expect(await adapter.status('p')).toMatchObject({ lastExitCode: 0, lastError: null });

    // a run stopped on purpose, and one starting again, leave the last code as it was
    await adapter.start('p', run(job()));
    expect(await adapter.status('p')).toMatchObject({ state: 'running', lastExitCode: 0 });
    expect(await adapter.stop('p')).toMatchObject({ state: 'stopped', services: [], lastExitCode: 0 });
  });

  test('the output keeps its last 2,000 lines, cuts a line without end at 32 KB, and clears', async () => {
    const noisy = `${NODE} "for (let i = 1; i <= 2500; i++) console.log(i); process.stdout.write('y'.repeat(100000)); setInterval(() => {}, 1000)"`;
    await adapter.start('p', run(job({ command: noisy })));
    await expect
      .poll(async () => {
        const kept = await lines();
        return [kept.length, kept.filter((line) => line.length === 32_768).length, Math.max(...kept.map((line) => line.length))];
      }, { timeout: 4_000 })
      .toEqual([2_000, 3, 32_768]);

    await adapter.clearLogs('p');
    expect(await lines()).toEqual([]);
  });

  test('a program runs in the folder it is asked in, and one that cannot run is refused before the running program is touched', async () => {
    const dir = folder();
    mkdirSync(join(dir, 'tools'));
    writeFileSync(join(dir, 'afile'), '');
    symlinkSync(folder(), join(dir, 'link'));
    const where = `${NODE} "console.log(process.cwd()); setInterval(() => {}, 1000)"`;
    await adapter.start('p', run(job({ command: where, cwd: 'tools' }), { folder: dir }));
    await expect.poll(() => lines()).toEqual([join(dir, 'tools')]);
    const pid = (await adapter.status('p')).services?.[0]?.pid;

    const refused: [PreviewConfig, string][] = [
      [job({ cwd: '../elsewhere' }), 'outside the project'],
      [job({ cwd: 'link' }), 'outside the project'],
      [job({ cwd: 'afile' }), 'not a directory'],
      [job({ name: ' ' }), 'no name'],
      [job({ command: ' ' }), 'no command'],
      [job({ args: ['a\0b'] }), 'NUL'],
      [{ kind: 'web-process', services: [{ name: 'web', command: 'true' }] }, 'cannot run a web-process config'],
    ];
    for (const [config, message] of refused) {
      await expect(adapter.start('p', run(config, { folder: dir }))).rejects.toMatchObject({ code: 'invalid', message: expect.stringContaining(message) });
    }
    expect((await adapter.status('p')).services?.[0]?.pid).toBe(pid);
  });

  test('stopping all ends what a program started even when the program had exited, so nothing outlives the server', async () => {
    await adapter.start('p', run(job({ command: SPAWNER })));
    await expect.poll(async () => (await lines())[0]).toMatch(/^grandchild \d+$/);
    const grandchild = Number((await lines())[0]?.split(' ')[1]);
    await expect.poll(async () => (await adapter.status('p')).state).toBe('stopped');
    expect(alive(grandchild)).toBe(true);

    await adapter.stopAll();
    expect(alive(grandchild)).toBe(false);
  });
});

describe('external', () => {
  const connection = { id: 'c1', integrationKey: 'docker-registry', label: 'Staging', config: {} } as const;

  const setup = () => {
    const store = controlStore({ now: 1 });
    return { store, adapter: new ExternalAdapter(store, CATALOG_WITH_PROVIDER) };
  };
  const external = (extra: Partial<Extract<PreviewConfig, { kind: 'external' }>> = {}): PreviewConfig => ({ kind: 'external', integrationKey: 'docker-registry', ...extra });
  const start = (adapter: ExternalAdapter, config: PreviewConfig) => adapter.start('p-a', { config, folder: '/projects/a', target: null });

  test('only an http(s) address without a sign-in is shown, and it is never reached through the server', async () => {
    const { adapter } = setup();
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
  });

  test('the integration must provide an external preview, and a connection named must be its own and connected', async () => {
    const { store, adapter } = setup();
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
  });

  test('an external preview is available once a provider has a connected connection', () => {
    const { store } = setup();
    expect(externalAvailable(store, CATALOG_WITH_PROVIDER)).toBe(false);
    store.integrations.save(connection);
    expect(externalAvailable(store, CATALOG_WITH_PROVIDER)).toBe(false);
    store.integrations.recordTest('c1', { status: 'connected', error: null });
    expect(externalAvailable(store, CATALOG_WITH_PROVIDER)).toBe(true);
    // the real catalog has no external provider, whatever is connected
    expect(externalAvailable(store)).toBe(false);
  });

  test('saving an external preview no real provider offers is refused, and nothing is kept', () => {
    const store = controlStore({ now: 1 });
    const manager = new PreviewManager({ store, adapters: [new ExternalAdapter(store)], targets: async () => [], headCommit: async () => null, domain: null, idleMs: 1_000, now: () => 1 });
    expect(() => manager.configure('p-a', { kind: 'external', integrationKey: 'external', url: 'https://staging.example.com' }))
      .toThrow('not an integration that provides an external preview');
    expect(store.previews.get('p-a')?.config ?? null).toBeNull();
  });
});
