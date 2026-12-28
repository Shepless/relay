import { createServer, type IncomingHttpHeaders, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PreviewError } from './errors';
import { WebComposeAdapter } from './web-compose';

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
