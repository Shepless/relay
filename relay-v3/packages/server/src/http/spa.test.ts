import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer, request } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { afterEach, expect, test } from 'vitest';
import { scratch } from './fixture';
import { router } from './router';
import { spaFallback, spaRoutes } from './spa';

const servers: ReturnType<typeof createServer>[] = [];
afterEach(() => {
  for (const server of servers.splice(0)) server.close();
});

/** A built web folder (shell, hashed assets, the manifest) with a secret beside it, served behind the router. */
async function serveBuild(): Promise<string> {
  const outside = scratch();
  const web = join(outside, 'web');
  mkdirSync(join(web, 'assets'), { recursive: true });
  writeFileSync(join(web, 'index.html'), '<!doctype html><div id="root"></div>');
  for (const name of ['app-1a2b.js', 'app-1a2b.css', 'logo-3c4d.svg', 'inter-5e6f.woff2']) writeFileSync(join(web, 'assets', name), name);
  writeFileSync(join(web, 'manifest.json'), '{}');
  writeFileSync(join(outside, 'secret'), 'do not serve');
  symlinkSync(join(outside, 'secret'), join(web, 'assets', 'leak.js'));
  const server = createServer(router(spaRoutes(web), spaFallback(web)));
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

test('built files are served with their type and caching, and paths that leave the web folder are refused', async () => {
  const base = await serveBuild();
  const types = {
    '/assets/app-1a2b.js': 'text/javascript; charset=utf-8',
    '/assets/app-1a2b.css': 'text/css; charset=utf-8',
    '/assets/logo-3c4d.svg': 'image/svg+xml',
    '/assets/inter-5e6f.woff2': 'font/woff2',
  };
  for (const [path, type] of Object.entries(types)) {
    const res = await fetch(`${base}${path}`);
    expect([res.status, res.headers.get('content-type'), res.headers.get('cache-control')]).toEqual([200, type, 'public, max-age=31536000, immutable']);
    expect(await res.text()).toBe(path.slice('/assets/'.length));
  }
  const manifest = await fetch(`${base}/manifest.json`);
  expect([manifest.headers.get('content-type'), manifest.headers.get('cache-control')]).toEqual(['application/json', 'no-cache']);
  for (const path of ['/assets/app-1a2b.js', '/manifest.json']) {
    const head = await fetch(`${base}${path}`, { method: 'HEAD' });
    expect([path, head.status, head.headers.get('content-length'), await head.text()]).toEqual([path, 200, String(path === '/manifest.json' ? 2 : 'app-1a2b.js'.length), '']);
  }

  // a hashed asset a stale page asks for is a 404, never the shell parsed as script
  expect((await fetch(`${base}/assets/app-old.js`)).status).toBe(404);
  for (const escape of ['/assets/..%2F..%2Fsecret', '/assets%2F..%2F..%2Fsecret', '/..%5Csecret', '/index.html%00']) {
    const res = await fetch(`${base}${escape}`);
    expect([escape, res.status]).toEqual([escape, 400]);
  }
  // `fetch` folds `..` parts before sending, so these go out raw, as an attacker's client would send them
  for (const escape of ['/assets/../../secret', '/assets/%2e%2e/%2e%2e/secret', '/assets/.%2e/manifest.json', '/%2e./secret']) {
    expect([escape, await rawStatus(base, escape)]).toEqual([escape, 400]);
  }
  // a link inside the web folder that leads out of it is not served
  expect((await fetch(`${base}/assets/leak.js`)).status).toBe(404);
});

/** The status of a GET for `path` exactly as written, unnormalised. */
function rawStatus(base: string, path: string): Promise<number | undefined> {
  return new Promise((resolve, reject) => {
    const req = request(`${base}/`, { path }, (res) => {
      res.resume();
      resolve(res.statusCode);
    });
    req.on('error', reject).end();
  });
}

test('page routes get the shell uncached, while unknown /api and /preview paths and other methods stay JSON 404s', async () => {
  const base = await serveBuild();
  for (const page of ['/', '/workflows', '/projects/demo/lead']) {
    const res = await fetch(`${base}${page}`);
    expect([page, res.status, res.headers.get('content-type'), res.headers.get('cache-control')]).toEqual([page, 200, 'text/html; charset=utf-8', 'no-cache']);
    expect(await res.text()).toContain('id="root"');
  }
  const head = await fetch(`${base}/workflows`, { method: 'HEAD' });
  expect([head.status, head.headers.get('content-type'), await head.text()]).toEqual([200, 'text/html; charset=utf-8', '']);
  for (const path of ['/api/nothing', '/api', '/preview', '/preview/']) {
    const res = await fetch(`${base}${path}`);
    expect([path, res.status, res.headers.get('content-type')]).toEqual([path, 404, 'application/json']);
  }
  expect((await fetch(`${base}/workflows`, { method: 'POST' })).status).toBe(404);
});
