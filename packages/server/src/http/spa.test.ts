import { chmodSync, mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer, request, type IncomingHttpHeaders } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { brotliDecompressSync, gunzipSync, inflateSync } from 'node:zlib';
import { afterEach, expect, test } from 'vitest';
import { scratch } from './fixture';
import { router } from './router';
import { spaFallback, spaRoutes } from './spa';

const servers: ReturnType<typeof createServer>[] = [];
afterEach(() => {
  for (const server of servers.splice(0)) server.close();
});

const SMALL_JS = 'export const answer = 42;\n'.repeat(200);
/** Over the in-memory limit, so it is compressed as it streams. */
const HUGE_JS = 'export const answer = 42;\n'.repeat(100_000);

/** A built web folder (shell, hashed assets, the manifest) with a secret beside it, served behind the router. */
async function serveBuild(): Promise<{ base: string; web: string }> {
  const outside = scratch();
  const web = join(outside, 'web');
  mkdirSync(join(web, 'assets'), { recursive: true });
  writeFileSync(join(web, 'index.html'), '<!doctype html><div id="root"></div>');
  for (const name of ['app-1a2b.js', 'app-1a2b.css', 'logo-3c4d.svg', 'inter-5e6f.woff2']) writeFileSync(join(web, 'assets', name), name);
  writeFileSync(join(web, 'assets', 'vendor-7a8b.js'), SMALL_JS);
  writeFileSync(join(web, 'assets', 'huge-9c0d.js'), HUGE_JS);
  writeFileSync(join(web, 'manifest.json'), '{}');
  writeFileSync(join(web, 'sw.js'), 'self.skipWaiting();');
  writeFileSync(join(web, 'favicon.ico'), 'ico');
  writeFileSync(join(web, 'favicon.svg'), '<svg/>');
  mkdirSync(join(web, 'icons'));
  writeFileSync(join(web, 'icons', 'icon-192.png'), 'png');
  writeFileSync(join(outside, 'secret'), 'do not serve');
  symlinkSync(join(outside, 'secret'), join(web, 'assets', 'leak.js'));
  const server = createServer(router(spaRoutes(web), spaFallback(web)));
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { base: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, web };
}

test('built files are served with their type and caching, and paths that leave the web folder are refused', async () => {
  const { base } = await serveBuild();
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
  expect([manifest.headers.get('content-type'), manifest.headers.get('cache-control')]).toEqual(['application/manifest+json', 'no-cache']);
  const worker = await fetch(`${base}/sw.js`);
  expect([worker.status, worker.headers.get('content-type'), worker.headers.get('cache-control'), worker.headers.get('service-worker-allowed')]).toEqual([
    200,
    'text/javascript; charset=utf-8',
    'no-cache',
    '/',
  ]);
  for (const [path, type, body] of [
    ['/favicon.ico', 'image/x-icon', 'ico'],
    ['/favicon.svg', 'image/svg+xml', '<svg/>'],
    ['/icons/icon-192.png', 'image/png', 'png'],
  ] as const) {
    const res = await fetch(`${base}${path}`);
    expect([path, res.status, res.headers.get('content-type'), await res.text()]).toEqual([path, 200, type, body]);
  }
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
    expect([escape, (await raw(base, escape)).status]).toEqual([escape, 400]);
  }
  // a link inside the web folder that leads out of it is not served
  expect((await fetch(`${base}/assets/leak.js`)).status).toBe(404);
});

test('a monogram path is answered with a cached 192x192 PNG; any other monogram path is a 404, never the shell', async () => {
  const { base } = await serveBuild();
  const res = await fetch(`${base}/icons/monogram/r-0.png?v=1`);
  expect([res.status, res.headers.get('content-type'), res.headers.get('cache-control')]).toEqual([200, 'image/png', 'public, max-age=31536000, immutable']);
  const png = Buffer.from(await res.arrayBuffer());
  expect(res.headers.get('content-length')).toBe(String(png.length));
  // signature, then IHDR: width, height, 8-bit RGBA
  expect(png.subarray(0, 8)).toEqual(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
  expect([png.readUInt32BE(16), png.readUInt32BE(20), png[24], png[25]]).toEqual([192, 192, 8, 6]);
  const pixels = inflateSync(png.subarray(41, 41 + png.readUInt32BE(33)));
  const pixel = (x: number, y: number) => [...pixels.subarray(y * 769 + 1 + x * 4, y * 769 + 5 + x * 4)];
  expect(pixel(0, 0)[3]).toBe(0); // outside the disc
  expect(pixel(12, 96)).toEqual([0x25, 0x63, 0xeb, 255]); // the tone
  expect(pixel(66, 96)).toEqual([255, 255, 255, 255]); // the R's stem

  const head = await fetch(`${base}/icons/monogram/r-0.png`, { method: 'HEAD' });
  expect([head.status, head.headers.get('content-length'), await head.text()]).toEqual([200, String(png.length), '']);
  // every initial has a glyph
  for (const char of 'abcdefghijklmnopqrstuvwxyz0123456789') expect([char, (await fetch(`${base}/icons/monogram/${char}-7.png`)).status]).toEqual([char, 200]);
  for (const path of ['/icons/monogram/r-8.png', '/icons/monogram/rr-0.png', '/icons/monogram/R-0.png', '/icons/monogram/', '/icons/monogram/r-0.svg']) {
    expect([path, (await fetch(`${base}${path}`)).status]).toEqual([path, 404]);
  }
});

/** A GET for `path` exactly as written, unnormalised and undecoded. */
function raw(base: string, path: string, headers: Record<string, string> = {}): Promise<{ status: number | undefined; headers: IncomingHttpHeaders; body: Buffer }> {
  return new Promise((resolve, reject) => {
    const req = request(`${base}/`, { path, headers }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (chunk: Buffer) => chunks.push(chunk));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
    });
    req.on('error', reject).end();
  });
}

test('page routes get the shell uncached, while unknown /api and /preview paths and other methods stay JSON 404s', async () => {
  const { base } = await serveBuild();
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

test('the shell is answered 304 while its ETag still matches', async () => {
  const { base } = await serveBuild();
  const first = await raw(base, '/workflows');
  const etag = first.headers['etag'] as string;
  expect([first.status, etag]).toEqual([200, expect.stringMatching(/^W\/".+"$/)]);
  const again = await raw(base, '/', { 'if-none-match': `"other", ${etag}` });
  expect([again.status, again.body.length, again.headers['cache-control']]).toEqual([304, 0, 'no-cache']);
  expect((await raw(base, '/', { 'if-none-match': '"other"' })).status).toBe(200);
});

test('text assets are sent brotli or gzip compressed as the browser accepts, and plain otherwise', async () => {
  const { base } = await serveBuild();
  const decode = { br: brotliDecompressSync, gzip: gunzipSync };
  for (const [path, text] of [['/assets/vendor-7a8b.js', SMALL_JS], ['/assets/huge-9c0d.js', HUGE_JS]] as const) {
    for (const [accept, encoding] of [['gzip, deflate, br', 'br'], ['gzip, br;q=0', 'gzip']] as const) {
      for (let i = 0; i < 2; i++) {
        const res = await raw(base, path, { 'accept-encoding': accept });
        expect([path, accept, res.headers['content-encoding'], res.headers['vary'], res.headers['cache-control']]).toEqual([path, accept, encoding, 'Accept-Encoding', 'public, max-age=31536000, immutable']);
        expect(decode[encoding](res.body).toString()).toBe(text);
      }
    }
    const plain = await raw(base, path, { 'accept-encoding': 'identity' });
    expect([plain.headers['content-encoding'], plain.body.toString() === text]).toEqual([undefined, true]);
  }
  // small files and already-compressed types are sent as they are
  expect((await raw(base, '/assets/app-1a2b.js', { 'accept-encoding': 'br' })).headers['content-encoding']).toBeUndefined();
});

test('unreadable static and streamed files answer JSON 500 before sending 200 headers', async () => {
  if (process.getuid?.() === 0) return;
  const { base, web } = await serveBuild();
  const favicon = join(web, 'favicon.svg');
  const huge = join(web, 'assets', 'huge-9c0d.js');
  const first = await raw(base, '/favicon.svg');
  expect((await raw(base, '/favicon.svg', { 'if-none-match': first.headers['etag'] as string })).status).toBe(304);

  chmodSync(favicon, 0o000);
  chmodSync(huge, 0o000);
  try {
    for (const [path, headers] of [
      ['/favicon.svg', {}],
      ['/assets/huge-9c0d.js', { 'accept-encoding': 'gzip' }],
    ] as const) {
      const res = await raw(base, path, headers);
      expect([path, res.status, res.headers['content-type']]).toEqual([path, 500, 'application/json']);
      expect(JSON.parse(res.body.toString('utf8'))).toMatchObject({ error: expect.stringContaining('EACCES') });
    }
  } finally {
    chmodSync(favicon, 0o644);
    chmodSync(huge, 0o644);
  }
});
