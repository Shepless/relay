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

async function expectRefusal(baseUrl: string, expected: RegExp): Promise<void> {
  const error = await adapter(baseUrl).refresh('p-a').catch((caught: unknown) => caught);
  expect(error).toBeInstanceOf(PreviewError);
  expect((error as PreviewError).message).toMatch(expected);
}

describe('WebComposeAdapter talking to relay-docker', () => {
  it('authenticates with X-Docker-Token only', async () => {
    const mock = await sidecar(200, JSON.stringify({ state: 'stopped', upstream: null, containers: [] }));
    await expect(adapter(mock.url).refresh('p-a')).resolves.toEqual({ state: 'stopped', services: [] });
    expect(mock.headers[0]?.['x-docker-token']).toBe('docker-secret');
    expect(mock.headers[0]?.['x-updater-token']).toBeUndefined();
  });

  it('names relay-docker when it cannot be reached', async () => {
    const mock = await sidecar(200, '{}');
    await new Promise((resolve) => opened.pop()?.close(resolve));
    await expectRefusal(mock.url, /^relay-docker could not be reached: /);
  });

  it.each([
    [401, '{"error":"Bad token"}', /^relay-docker refused: 401 /],
    [500, '{"error":"boom"}', /^relay-docker refused: 500 /],
    [200, 'not json', /^relay-docker answered \/refresh outside its contract$/],
    [200, '{"state":"bogus"}', /^relay-docker answered status outside its contract$/],
  ])('names relay-docker when it answers %i %s', async (status, body, expected) => {
    await expectRefusal((await sidecar(status, body)).url, expected);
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
    expect((error as PreviewError).message).toMatch(/^relay-docker could not be reached: /);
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
