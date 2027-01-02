import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer, type IncomingHttpHeaders, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { describe, expect, it, afterEach, vi } from 'vitest';
import { scriptedDocker } from '../updater/fixture';
import { PreviewError } from '../../src/previews/errors';
import { dockerRunner, LocalComposeBackend } from '../../src/previews/local-compose';
import { WebComposeAdapter } from '../../src/previews/web-compose';

describe('local-compose', () => {
  /** One `docker ps` row as Docker reports it for a preview container. */
  const row = (id: string, project: string, preview = 'true') =>
    JSON.stringify({ id, state: 'running', status: 'Up', ports: '0.0.0.0:3000->3000/tcp', service: 'web', preview, project, primary: '' });

  function setup(rows: string[], isReady = true, checkout = '/work/p-a') {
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

  describe('LocalComposeBackend', () => {
    it('refuses to start with an actionable error when Docker is not ready, without running anything', async () => {
      const { docker, backend } = setup([], false);
      const error = await backend.start('p-a', { composeFile: 'compose.yml' }).catch((caught: unknown) => caught);
      expect(error).toBeInstanceOf(PreviewError);
      expect((error as PreviewError).message).toMatch(/Check Docker is installed and running/);
      expect(docker.calls).toEqual([]);
    });

    it('maps Refusal to PreviewError codes and Docker failures to failed', async () => {
      const { backend } = setup([row('a'.repeat(12), 'p-a')]);
      await expect(backend.exec('p-a', 'not an id', 'ls')).rejects.toMatchObject({ code: 'invalid' });
      await expect(backend.restartService('p-a', 'db')).rejects.toMatchObject({ code: 'notFound' });
      const broken = new LocalComposeBackend({ run: async () => ({ code: 1, output: 'daemon down' }), projectPath: () => '/work/p-a', worktreesRoot: () => '/w', isReady: () => true });
      await expect(broken.status('p-a')).rejects.toMatchObject({ code: 'failed', message: expect.stringMatching(/^Docker couldn’t start this preview\./), problem: { reason: 'preview_compose_failed', detail: expect.stringContaining('daemon down') } });
    });

    it('passes only the minimal Docker environment', async () => {
      const run = dockerRunner({ PATH: process.env.PATH, HOME: '/home/x', DOCKER_HOST: 'unix:///d.sock', DOCKER_CONTEXT: 'desktop-linux', RELAY_TOOL_TOKEN: 'secret', OTHER: '1' });
      const { output } = await run('env', [], 5_000);
      expect(output.split('\n').filter(Boolean).map((line) => line.split('=')[0]).sort()).toEqual(['DOCKER_CONTEXT', 'DOCKER_HOST', 'HOME', 'PATH']);
    });
  });

  describe('WebComposeAdapter in local mode', () => {
    it('shows only this project\'s preview containers and reaches the running upstream', async () => {
      const { adapter } = setup([row('a'.repeat(12), 'p-a'), row('b'.repeat(12), 'p-b'), row('c'.repeat(12), 'p-a', 'false')]);
      await expect(adapter.status('p-a')).resolves.toEqual({ state: 'running', services: [{ name: 'web', state: 'running' }] });
      await expect(adapter.upstream('p-a')).resolves.toBe('http://127.0.0.1:3000');
    });

    it('runs exec, restart, refresh and stop through Docker after the container is proved', async () => {
      const { adapter, docker } = setup([row('a'.repeat(12), 'p-a')]);
      await expect(adapter.exec('p-a', { service: 'web', command: 'ls' })).resolves.toEqual({ exitCode: 0, output: 'done' });
      await adapter.restartService('p-a', 'web');
      await adapter.refresh('p-a');
      await adapter.stop('p-a');
      await expect(adapter.logs('p-a', { service: 'web', lines: 5 })).resolves.toMatchObject({ lines: expect.any(Array) });
      expect(docker.calls.some((call) => call.includes('compose -p relay-preview-p-a restart web'))).toBe(true);
      expect(docker.calls.some((call) => call.includes('down'))).toBe(true);
      expect(docker.calls.some((call) => call.includes('--tail 5 web'))).toBe(true);
    });

    it('starts the checkout\'s Compose file through Docker and remembers the running upstream', async () => {
      const checkout = mkdtempSync(join(tmpdir(), 'relay-local-compose-'));
      try {
        writeFileSync(join(checkout, 'compose.yml'), 'services:\n  web:\n    image: nginx\n');
        const { adapter, docker } = setup([row('a'.repeat(12), 'p-a')], true, checkout);
        await expect(adapter.start('p-a', { config: { kind: 'web-compose', composeFile: 'compose.yml', primaryService: 'web' }, folder: checkout, target: null, rebuild: false }))
          .resolves.toEqual({ state: 'running', services: [{ name: 'web', state: 'running' }] });
        expect(docker.calls.some((call) => call.includes('config --services'))).toBe(true);
        expect(docker.calls.some((call) => call.includes('up -d --build'))).toBe(true);
        await expect(adapter.upstream('p-a')).resolves.toBe('http://127.0.0.1:3000');
      } finally {
        rmSync(checkout, { recursive: true, force: true });
      }
    });

    it('rejects a config that is not web-compose without running Docker', async () => {
      const { adapter, docker } = setup([row('a'.repeat(12), 'p-a')]);
      await expect(adapter.start('p-a', { config: { kind: 'web-process', services: [{ name: 'web', command: 'npm start', port: 'auto', entry: true }], devBridge: false }, folder: '/work/p-a', target: null, rebuild: false })).rejects.toMatchObject({ code: 'invalid' });
      expect(docker.calls).toEqual([]);
    });
  });
});

describe('web-compose', () => {
  const opened: Server[] = [];

  afterEach(async () => {
    vi.restoreAllMocks();
    await Promise.all(
      opened.splice(0).map((server) => {
        server.closeAllConnections();
        return new Promise((resolve) => server.close(resolve));
      }),
    );
  });

  /** A loopback sidecar that records each request's headers and answers every one with `status` and `body`. */
  async function sidecar(status: number, body: string): Promise<{ url: string; headers: IncomingHttpHeaders[] }> {
    const headers: IncomingHttpHeaders[] = [];
    const server = createServer((req, res) => {
      headers.push(req.headers);
      res.writeHead(status, { 'content-type': 'application/json' }).end(body);
    });
    opened.push(server);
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

  describe('WebComposeAdapter talking to relay-docker', () => {
    it('authenticates with X-Docker-Token only', async () => {
      const mock = await sidecar(200, JSON.stringify({ state: 'stopped', upstream: null, containers: [] }));
      await expect(adapter(mock.url).refresh('p-a')).resolves.toEqual({ state: 'stopped', services: [] });
      expect(mock.headers[0]?.['x-docker-token']).toBe('docker-secret');
      expect(mock.headers[0]?.['x-updater-token']).toBeUndefined();
    });

    it('says the helper is not responding when it cannot be reached', async () => {
      const mock = await sidecar(200, '{}');
      await new Promise((resolve) => opened.pop()?.close(resolve));
      await expectRefusal(mock.url, 'docker_helper_unresponsive', /./);
    });

    it.each([
      [401, '{"error":"Bad token"}', 'docker_helper_not_set_up', /^relay-docker refused: 401 /],
      [500, '{"ok":false,"message":"docker compose -p failed (1): no such service"}', 'preview_compose_failed', /no such service/],
      [500, '{"ok":false,"message":"docker compose -p failed (1): docker took more than 5 minutes, so Relay stopped waiting"}', 'docker_timed_out', /compose/],
      [500, '{"ok":false,"message":"Cannot connect to the Docker daemon at unix:///var/run/docker.sock. Is the docker daemon running?"}', 'docker_not_running', /docker\.sock/],
      [200, 'not json', 'docker_helper_failed', /answered \/refresh outside its contract$/],
      [200, '{"state":"bogus"}', 'docker_helper_failed', /answered status outside its contract$/],
    ])('words a sidecar answer of %i %s', async (status, body, reason, detail) => {
      await expectRefusal((await sidecar(status, body)).url, reason, detail);
    });

    it.each([
      [400, 'The recipe has no service web', 'invalid'],
      [404, 'The preview has no service x', 'notFound'],
    ])('keeps the sidecar’s own words for a deliberate %i refusal', async (status, said, code) => {
      const mock = await sidecar(status, JSON.stringify({ ok: false, message: said }));
      await expect(adapter(mock.url).refresh('p-a')).rejects.toMatchObject({ code, message: said, problem: undefined });
    });

    it('aborts a stalled sidecar request with PreviewError(failed)', async () => {
      const server = createServer(() => {
        // intentionally never responds to simulate a hung relay-docker / Docker call
      });
      opened.push(server);
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

      const timed = new WebComposeAdapter({ baseUrl: url, token: 'docker-secret', timeouts: { readMs: 25 } });
      const error = await timed.status('p-a').catch((caught: unknown) => caught);
      expect(error).toBeInstanceOf(PreviewError);
      expect((error as PreviewError).code).toBe('failed');
      expect((error as PreviewError).message).toMatch(/^Relay’s Docker helper is not responding\./);
    });

    it('selects distinct per-operation timeouts for read, exec, and lifecycle calls', async () => {
      const running = {
        state: 'running',
        upstream: 'http://127.0.0.1:9999',
        containers: [{ id: 'a'.repeat(12), service: 'web', project: 'p-a', preview: true, state: 'running' }],
      };
      const server = createServer((req, res) => {
        const body = req.url?.includes('/logs')
          ? { lines: ['ok'] }
          : req.url?.endsWith('/exec')
            ? { exitCode: 0, output: 'ok' }
            : running;
        res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(body));
      });
      opened.push(server);
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

      const spy = vi.spyOn(AbortSignal, 'timeout');
      const client = new WebComposeAdapter({ baseUrl: url, token: 'docker-secret' });

      await client.status('p-a');
      await client.logs('p-a', { lines: 10 });
      await client.exec('p-a', { service: 'web', command: 'echo ok' });
      await client.refresh('p-a');
      await client.stop('p-a');
      await client.restartService('p-a', 'web');
      await client.start('p-a', { config: { kind: 'web-compose', composeFile: 'compose.yml', primaryService: 'web' }, folder: '/repo', target: null, rebuild: false });

      const seen = spy.mock.calls.map(([ms]) => ms);
      const [statusMs, logsMs, execContainerMs, execMs, refreshMs, stopMs, restartContainerMs, restartMs, startMs] = seen;
      // status, logs, and container lookups share the read timeout (> 30s CMD_MS)
      expect(statusMs).toBeGreaterThan(30_000);
      expect([logsMs, execContainerMs, restartContainerMs]).toEqual([statusMs, statusMs, statusMs]);
      // exec uses its own tier (> 120s EXEC_MS)
      expect(execMs).toBeGreaterThan(120_000);
      // start, stop, refresh, restart-service share the lifecycle tier (> 300s UP_MS)
      expect(startMs).toBeGreaterThan(300_000);
      expect([refreshMs, stopMs, restartMs]).toEqual([startMs, startMs, startMs]);
    });
  });
});
