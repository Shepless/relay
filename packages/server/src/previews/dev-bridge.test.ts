import { createServer, request, type IncomingHttpHeaders, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createContext, runInContext } from 'node:vm';
import { gzipSync } from 'node:zlib';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { previewHost } from './fixture';

let host: Awaited<ReturnType<typeof previewHost>>;
let app: Server;
/** The `accept-encoding` the app saw on each request, by path. */
const encodings = new Map<string, string | undefined>();

const PAGE = '<html><head><title>T</title></head><body><h1>Hi</h1></body></html>';
const BIG = `<html><head></head><body>${'x'.repeat(5 * 1024 * 1024)}</body></html>`;
const POLICY = "default-src 'self'; script-src https://cdn.example; frame-ancestors 'none'";

/** A stand-in app: pages in several shapes, and assets that must never be touched. */
beforeEach(async () => {
  encodings.clear();
  app = createServer((req, res) => {
    encodings.set(req.url ?? '', req.headers['accept-encoding'] as string | undefined);
    switch (req.url) {
      case '/gz': {
        const body = gzipSync(PAGE);
        return void res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'content-encoding': 'gzip', etag: '"v1"', 'content-length': body.length }).end(body);
      }
      case '/big':
        return void res.writeHead(200, { 'content-type': 'text/html' }).end(BIG);
      case '/bodyonly':
        return void res.writeHead(200, { 'content-type': 'text/html' }).end('<body>just body</body>');
      case '/framed':
        return void res.writeHead(200, { 'content-type': 'text/html', 'x-frame-options': 'DENY', 'content-security-policy': POLICY }).end(PAGE);
      case '/download':
        return void res.writeHead(200, { 'content-type': 'text/html', 'content-disposition': 'attachment; filename=a.html' }).end(PAGE);
      case '/app.js':
        return void res.writeHead(200, { 'content-type': 'text/javascript' }).end('</head>');
      case '/data.json':
        return void res.writeHead(200, { 'content-type': 'application/json' }).end('{"html":"</head>"}');
      default:
        return void res.writeHead(200, { 'content-type': 'text/html' }).end(PAGE);
    }
  });
  await new Promise<void>((resolve) => app.listen(0, '127.0.0.1', resolve));
  host = await previewHost();
  const upstream = `http://127.0.0.1:${(app.address() as AddressInfo).port}`;
  for (const id of ['p-a', 'p-b']) host.sidecar.upstreams.set(id, upstream);
  host.manager.configure('p-a', { kind: 'web-compose', composeFile: 'docker-compose.yml', devBridge: true });
  await host.manager.control('p-a', { action: 'start' });
  await host.manager.control('p-b', { action: 'start' });
});
afterEach(async () => {
  await new Promise((resolve) => app.close(resolve));
  await host.close();
});

interface Page {
  status: number;
  headers: IncomingHttpHeaders;
  body: string;
}

/** GETs `path` from the Relay server as the preview of `id`, as a browser asking for `accept` would. */
function get(path: string, { id = 'p-a', accept = 'text/html' }: { id?: string; accept?: string } = {}, extra: Record<string, string> = {}): Promise<Page> {
  return new Promise((resolve, reject) => {
    const headers = { host: `preview-${id}.example.test`, accept, 'accept-encoding': 'gzip', ...extra };
    request(host.url + path, { headers }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (chunk: Buffer) => chunks.push(chunk));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') }));
    })
      .on('error', reject)
      .end();
  });
}

const TAG = '<script src="/__relay_dev_bridge.js" data-relay-origin="https://relay.example.test" defer></script>';

test('a bridged preview’s pages, plain or gzipped, get the script before </head> with their own length; nothing else is touched', async () => {
  const referer = { referer: 'https://relay.example.test/projects/p-a/preview' };
  const plain = await get('/', {}, referer);
  expect(plain.body).toBe(PAGE.replace('</head>', `${TAG}</head>`));
  expect(plain.headers['content-length']).toBe(String(Buffer.byteLength(plain.body)));
  // the browser's `accept-encoding` is not forwarded for a page, so a dev server answers it plain
  expect(encodings.get('/')).toBeUndefined();

  const gzipped = await get('/gz', {}, referer);
  expect(gzipped.body).toBe(PAGE.replace('</head>', `${TAG}</head>`));
  expect(gzipped.headers).toMatchObject({ 'content-length': String(Buffer.byteLength(gzipped.body)) });
  expect(gzipped.headers['content-encoding']).toBeUndefined();
  expect(gzipped.headers.etag).toBeUndefined();

  expect((await get('/bodyonly', {}, referer)).body).toBe(`<body>just body${TAG}</body>`);
  // no parent page named, or only the preview's own page (a reload inside the frame): the script names no origin
  expect((await get('/')).body).toContain('<script src="/__relay_dev_bridge.js" defer></script>');
  expect((await get('/', {}, { referer: 'https://preview-p-a.example.test/about' })).body).toContain('<script src="/__relay_dev_bridge.js" defer></script>');

  const script = await get('/app.js', { accept: '*/*' });
  const json = await get('/data.json', { accept: 'application/json' });
  expect([script.body, json.body]).toEqual(['</head>', '{"html":"</head>"}']);
  expect(encodings.get('/app.js')).toBe('gzip');
  expect((await get('/download')).body).toBe(PAGE);
});

test('on the /preview/<id>/ fallback the script is served and named under that path, and Relay’s own page is the parent', async () => {
  const relay = { host: 'relay.example.test', referer: 'https://relay.example.test/projects/p-a/preview' };
  const page = await get('/preview/p-a/', {}, relay);
  expect(page.body).toContain('<script src="/preview/p-a/__relay_dev_bridge.js" data-relay-origin="https://relay.example.test" defer></script>');
  const script = await get('/preview/p-a/__relay_dev_bridge.js', { accept: '*/*' }, { host: 'relay.example.test' });
  expect(script.headers['cache-control']).toBe('no-store');
});

test('a page over 4 MB, a preview without the bridge, and the bridge’s path on a preview without it are passed through as the app sent them', async () => {
  const big = await get('/big');
  expect([big.body.length, big.body.includes('__relay_dev_bridge')]).toEqual([BIG.length, false]);

  const off = await get('/', { id: 'p-b' });
  expect(off.body).toBe(PAGE);
  expect(encodings.get('/')).toBe('gzip');
  // without the bridge its script path is the app's own
  expect((await get('/__relay_dev_bridge.js', { id: 'p-b' })).body).toBe(PAGE);
});

test('a preview is let into Relay’s iframe: no x-frame-options, no frame-ancestors, and the bridge’s own script allowed', async () => {
  const bridged = await get('/framed');
  expect(bridged.headers['x-frame-options']).toBeUndefined();
  expect(bridged.headers['content-security-policy']).toBe("default-src 'self'; script-src https://cdn.example 'self'");

  const plain = await get('/framed', { id: 'p-b' });
  expect(plain.headers['x-frame-options']).toBeUndefined();
  expect(plain.headers['content-security-policy']).toBe("default-src 'self'; script-src https://cdn.example");
});

/** What the bridge does in a page framed by `https://relay.example.test`, with every `postMessage` it makes and the handlers it registers. */
async function framedBridge(imageLoads = true) {
  const { body, headers } = await get('/__relay_dev_bridge.js', { accept: '*/*' });
  const posted: { message: Record<string, unknown>; origin: string }[] = [];
  const handlers: Record<string, ((event: unknown) => void)[]> = {};
  const documentHandlers: Record<string, ((event: unknown) => void)[]> = {};
  const listeners = (into: typeof handlers) => ({ addEventListener: (type: string, fn: (event: unknown) => void) => void (into[type] ??= []).push(fn), removeEventListener: () => undefined });
  const parent = { postMessage: (message: Record<string, unknown>, origin: string) => void posted.push({ message, origin }) };
  const errors: unknown[][] = [];
  const drawn: string[] = [];
  const pageClone = { querySelectorAll: () => [], querySelector: () => null, appendChild: () => undefined, setAttribute: () => undefined };
  const ctx = new Proxy({}, { get: (_t, name: string) => (...args: unknown[]) => void drawn.push(`${name}${args.length > 0 && name === 'fillText' ? `:${String(args[0])}` : ''}`), set: () => true });
  const canvas = { getContext: () => ctx, toDataURL: () => 'data:image/png;base64,iVBORw0KGgo=' };
  const sandbox: Record<string, unknown> = {
    parent, innerWidth: 800, innerHeight: 600, scrollY: 12, history: { pushState: () => undefined, replaceState: () => undefined },
    location: { pathname: '/p', search: '?x=1', hash: '#h' }, requestAnimationFrame: (fn: () => void) => fn(), setTimeout,
    console: { error: (...args: unknown[]) => void errors.push(args), warn: () => undefined }, performance: { getEntriesByType: () => [] },
    document: {
      title: 'T', currentScript: { getAttribute: () => 'https://relay.example.test' }, styleSheets: [],
      documentElement: { appendChild: () => undefined, querySelectorAll: () => [], cloneNode: () => pageClone },
      createElement: (tag: string) => (tag === 'canvas' ? canvas : { style: {}, remove: () => undefined }), ...listeners(documentHandlers),
    },
    XMLSerializer: class { serializeToString() { return '<html xmlns="http://www.w3.org/1999/xhtml"></html>'; } },
    // an image that loads (or fails) once its source is set, as a browser's does
    Image: class { onload?: () => void; onerror?: () => void; set src(_url: string) { queueMicrotask(() => (imageLoads ? this.onload?.() : this.onerror?.())); } },
    ...listeners(handlers),
  };
  sandbox['window'] = sandbox;
  runInContext(body, createContext(sandbox));
  const send = (origin: string, data: unknown) => handlers['message']?.forEach((fn) => fn({ origin, source: parent, data }));
  return { headers, posted, documentHandlers, errors, drawn, send, console: sandbox['console'] as { error: (...args: unknown[]) => void } };
}

test('the bridge script is served uncached, talks only to its parent’s origin, and obeys only that origin', async () => {
  const bridge = await framedBridge();
  expect(bridge.headers).toMatchObject({ 'content-type': 'application/javascript; charset=utf-8', 'cache-control': 'no-store' });
  expect(bridge.posted[0]).toEqual({
    origin: 'https://relay.example.test',
    message: { __relayDevBridge: 1, type: 'ready', route: '/p?x=1#h', title: 'T', scrollY: 12, viewport: { width: 800, height: 600 } },
  });

  bridge.console.error('boom', { a: 1 });
  expect(bridge.posted[1]?.message).toMatchObject({ type: 'console', level: 'error', message: 'boom {"a":1}' });
  expect(bridge.errors).toEqual([['boom', { a: 1 }]]);

  // another origin cannot switch the picker on; the parent can, and a click then reports the element instead of reaching the page
  bridge.send('https://evil.example', { __relayDevBridge: 1, type: 'picker', enabled: true });
  expect(bridge.documentHandlers['click']).toBeUndefined();
  bridge.send('https://relay.example.test', { __relayDevBridge: 1, type: 'picker', enabled: true });
  const target = { nodeType: 1, tagName: 'BUTTON', id: 'save', textContent: ' Save ', parentElement: null, previousElementSibling: null, getBoundingClientRect: () => ({ x: 1, y: 2, width: 3, height: 4 }) };
  let prevented = false;
  bridge.documentHandlers['click']?.forEach((fn) => fn({ target, preventDefault: () => void (prevented = true), stopPropagation: () => undefined }));
  expect(prevented).toBe(true);
  expect(bridge.posted.at(-1)?.message).toMatchObject({ type: 'pick', selector: '#save', text: 'Save', rect: { x: 1, y: 2, width: 3, height: 4 }, route: '/p?x=1#h' });
  expect(bridge.posted.map(({ origin }) => origin)).not.toContain('*');
});

test('a capture request from the parent draws the page with the callouts on and answers its data URL, or null when the page cannot be drawn', async () => {
  const pins = [{ n: 2, rect: { x: 5, y: 6, width: 30, height: 40 } }];
  const bridge = await framedBridge();
  bridge.send('https://evil.example', { __relayDevBridge: 1, type: 'capture', id: 'x', pins });
  await Promise.resolve();
  expect(bridge.posted.some(({ message }) => message['type'] === 'captured')).toBe(false);

  bridge.send('https://relay.example.test', { __relayDevBridge: 1, type: 'capture', id: 'c1', pins });
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(bridge.posted.at(-1)).toEqual({ origin: 'https://relay.example.test', message: { __relayDevBridge: 1, type: 'captured', id: 'c1', dataUrl: 'data:image/png;base64,iVBORw0KGgo=' } });
  expect(bridge.drawn).toEqual(expect.arrayContaining(['drawImage', 'strokeRect', 'fillText:2']));

  const broken = await framedBridge(false);
  broken.send('https://relay.example.test', { __relayDevBridge: 1, type: 'capture', id: 'c2', pins });
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(broken.posted.at(-1)?.message).toMatchObject({ type: 'captured', id: 'c2', dataUrl: null });
});
