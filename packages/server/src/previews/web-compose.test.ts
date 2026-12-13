import { createServer, type IncomingHttpHeaders, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { PreviewError } from './errors';
import { WebComposeAdapter } from './web-compose';

const opened: Server[] = [];

afterEach(async () => {
  await Promise.all(opened.splice(0).map((server) => new Promise((resolve) => server.close(resolve))));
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
});
