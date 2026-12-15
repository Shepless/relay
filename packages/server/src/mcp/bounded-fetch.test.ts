import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { guardedFetch } from './bounded-fetch.js';

const resolveTo = (address: string, family = 4) => async () => [{ address, family }];

describe('guardedFetch', () => {
  let server: Server | undefined;
  afterEach(() => new Promise<void>((done) => (server ? server.close(() => done()) : done())));

  async function listen(): Promise<number> {
    server = createServer((req, res) => {
      if (req.url === '/redirect') return void res.writeHead(302, { location: 'http://169.254.169.254/' }).end();
      if (req.url === '/empty') return void res.writeHead(204).end();
      res.writeHead(200, { 'content-type': 'text/plain', 'x-method': req.method ?? '' });
      req.pipe(res);
    });
    await new Promise<void>((ready) => server!.listen(0, '127.0.0.1', ready));
    return (server.address() as AddressInfo).port;
  }

  it.each([
    ['link-local IMDS', '169.254.169.254', 4],
    ['AWS IPv6 IMDS', 'fd00:ec2::254', 6],
    ['unspecified', '0.0.0.0', 4],
    ['IPv4-mapped link-local', '::ffff:169.254.169.254', 6],
  ] as const)('refuses a hostname that resolves to %s before connecting', async (_label, address, family) => {
    const guarded = guardedFetch({ allowLoopback: true, resolve: resolveTo(address, family) });
    await expect(guarded('http://rebind.example.test/')).rejects.toThrow('Connection refused');
  });

  it('refuses when any one of several resolved addresses is blocked, and when none resolve', async () => {
    const mixed = guardedFetch({ allowLoopback: false, resolve: async () => [{ address: '93.184.216.34', family: 4 }, { address: '169.254.169.254', family: 4 }] });
    await expect(mixed('https://mixed.example.test/')).rejects.toThrow('link-local');
    const none = guardedFetch({ allowLoopback: false, resolve: async () => [] });
    await expect(none('https://none.example.test/')).rejects.toThrow('did not resolve');
  });

  it('checks literal IP hosts, which skip name resolution', async () => {
    const guarded = guardedFetch({ allowLoopback: false, resolve: async () => { throw new Error('unreachable'); } });
    for (const url of ['http://169.254.169.254/', 'http://[fd00:ec2::254]/', 'http://127.0.0.1:9/', 'http://[::]/']) {
      await expect(guarded(url), url).rejects.toThrow('Connection refused');
    }
  });

  it('refuses a hostname resolving to loopback unless loopback is allowed', async () => {
    const port = await listen();
    await expect(guardedFetch({ allowLoopback: false, resolve: resolveTo('127.0.0.1') })(`http://local.example.test:${port}/`)).rejects.toThrow('loopback');
    const allowed = guardedFetch({ allowLoopback: true, resolve: resolveTo('127.0.0.1') });
    const response = await allowed(`http://local.example.test:${port}/`, { method: 'POST', body: 'hello', headers: { 'x-a': 'b' } });
    expect(response.status).toBe(200);
    expect(response.headers.get('x-method')).toBe('POST');
    expect(await response.text()).toBe('hello');
  });

  it('connects to a literal loopback address when allowed, returns bodyless statuses and rejects redirects', async () => {
    const port = await listen();
    const guarded = guardedFetch({ allowLoopback: true });
    expect((await guarded(`http://127.0.0.1:${port}/empty`)).status).toBe(204);
    await expect(guarded(`http://127.0.0.1:${port}/redirect`, { redirect: 'error' })).rejects.toMatchObject({ name: 'TypeError', status: 302, location: 'http://169.254.169.254/' });
  });
});
