import { createServer, request, type IncomingHttpHeaders, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createContext, runInContext } from 'node:vm';
import { gzipSync } from 'node:zlib';
import { RPC_CATALOG, type SessionId } from '@relay-v3/contract';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { CodedError } from '../ws/project-served';
import type { Annotate } from './annotate';
import { PreviewBrowserManager } from './browser';
import type { Capture } from './browser-session';
import { MAX_ANNOTATE_BYTES } from './dev-bridge';
import { previewHost } from './fixture';

let host: Awaited<ReturnType<typeof previewHost>>;
let app: Server;
/** Stands in for the engine's `preview.annotate`: what the preview proxy dispatched, answered as the engine would. */
/** A Preview Browser on a host that cannot show one: its answers are stubbed per test, and it never starts a process. */
const previewBrowser = new PreviewBrowserManager({ profileDirOf: () => '/unused', onChange: () => undefined, deps: { platform: 'win32' } });
const annotate = vi.fn<Annotate>(async () => ({ sessionId: SESSION, screenshotPath: null, messageSent: true }));
/** The `accept-encoding` the app saw on each request, by path. */
const encodings = new Map<string, string | undefined>();

const SESSION = '1f2e3d4c-5b6a-4978-8695-a4b3c2d1e0f9' as SessionId;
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
  annotate.mockClear();
  vi.restoreAllMocks();
  host = await previewHost(undefined, undefined, annotate, previewBrowser);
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

const TAG = '<script src="/__relay_dev_bridge.js" data-relay-origin="http://example.test" defer></script>';
const BARE = '<script src="/__relay_dev_bridge.js" defer></script>';

test('a bridged preview’s pages, plain or gzipped, get the script before </head> with their own length; nothing else is touched', async () => {
  const referer = { referer: 'http://example.test/projects/p-a/preview' };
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
  // no parent page named, the preview's own page (a reload inside the frame), or a site that is not Relay's (another site, another scheme or port, a sibling host): the script names no origin
  for (const referer of [undefined, 'http://preview-p-a.example.test/about', 'https://evil.example/', 'https://example.test/', 'http://example.test:8080/', 'http://relay.example.test/']) {
    expect((await get('/', {}, referer === undefined ? {} : { referer })).body).toContain(BARE);
  }

  const script = await get('/app.js', { accept: '*/*' });
  const json = await get('/data.json', { accept: 'application/json' });
  expect([script.body, json.body]).toEqual(['</head>', '{"html":"</head>"}']);
  expect(encodings.get('/app.js')).toBe('gzip');
  expect((await get('/download')).body).toBe(PAGE);
});

test('on the /preview/<id>/ fallback the script is served and named under that path, and Relay’s own page is the parent', async () => {
  const relay = { host: 'relay.example.test', referer: 'http://relay.example.test/projects/p-a/preview' };
  const page = await get('/preview/p-a/', {}, relay);
  expect(page.body).toContain('<script src="/preview/p-a/__relay_dev_bridge.js" data-relay-origin="http://relay.example.test" defer></script>');
  // behind a TLS-terminating proxy Relay's page is https, and another site's Referer is not the parent
  const tls = await get('/preview/p-a/', {}, { host: 'relay.example.test', 'x-forwarded-proto': 'https', referer: 'https://relay.example.test/x' });
  expect(tls.body).toContain('data-relay-origin="https://relay.example.test"');
  expect((await get('/preview/p-a/', {}, { host: 'relay.example.test', referer: 'https://evil.example/' })).body).toContain('<script src="/preview/p-a/__relay_dev_bridge.js" defer></script>');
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

test('a preview is framable only by itself and Relay: x-frame-options goes, its frame-ancestors is replaced, its other directives stay, and one is added when it sent none', async () => {
  // Relay's own page, once served at a sibling host under the domain, is one of the preview's parents
  await get('/api/anything', {}, { host: 'Relay.example.test' });
  const ancestors = "frame-ancestors 'self' http://example.test http://relay.example.test";
  const bridged = await get('/framed');
  expect(bridged.headers['x-frame-options']).toBeUndefined();
  expect(bridged.headers['content-security-policy']).toBe(`default-src 'self'; script-src https://cdn.example 'self'; ${ancestors}`);

  const plain = await get('/framed', { id: 'p-b' });
  expect(plain.headers['x-frame-options']).toBeUndefined();
  expect(plain.headers['content-security-policy']).toBe(`default-src 'self'; script-src https://cdn.example; ${ancestors}`);

  // on every answer, a page or an asset, with a policy of its own or none
  expect((await get('/app.js', { accept: '*/*' })).headers['content-security-policy']).toBe(ancestors);
  // that sibling's page is the bridge's parent; a preview host, or a sibling Relay was never served at, never is
  expect((await get('/', {}, { referer: 'http://relay.example.test/projects/p-a/preview' })).body).toContain('data-relay-origin="http://relay.example.test"');
  await get('/', {}, { host: 'preview-p-b.example.test' });
  for (const referer of ['http://preview-p-b.example.test/', 'http://other.example.test/']) expect((await get('/', {}, { referer })).body).toContain(BARE);
  // in path mode Relay's page is this very host, in the protocol the browser used; a host with delimiters names none
  const path = await get('/preview/p-b/', {}, { host: 'relay.example.test:8443', 'x-forwarded-proto': 'https' });
  expect(path.headers['content-security-policy']).toBe("frame-ancestors 'self' https://relay.example.test:8443");
  expect((await get('/preview/p-b/', {}, { host: 'evil.example@relay.example.test' })).headers['content-security-policy']).toBe("frame-ancestors 'self'");
});

/** A minimal element tree: just enough DOM (clone, `*`/tag/attribute selectors, serialization) for the bridge's live capture. */
interface FakeNode {
  tagName: string;
  attrs: Record<string, string>;
  children: FakeNode[];
  parent: FakeNode | null;
  style: { cssText?: string; [key: string]: string | undefined };
  textContent: string;
  [key: string]: unknown;
}
function el(tag: string, props: Partial<FakeNode> = {}, children: FakeNode[] = []): FakeNode {
  const node: FakeNode = {
    attrs: {}, style: {}, textContent: '', parent: null, scrollTop: 0, scrollLeft: 0, ...props, tagName: tag.toUpperCase(), children: [],
    get firstChild() { return node.children[0] ?? null; },
    get lastChild() { return node.children.at(-1) ?? null; },
    get parentNode() { return node.parent; },
    getAttribute: (name: string) => node.attrs[name] ?? null,
    replaceChild: (next: FakeNode, prev: FakeNode) => {
      node.children[node.children.indexOf(prev)] = next;
      next.parent = node;
      prev.parent = null;
    },
    setAttribute: (name: string, value: string) => void (node.attrs[name] = value),
    removeAttribute: (name: string) => void delete node.attrs[name],
    appendChild: (child: FakeNode) => {
      if (child.parent) child.parent.children.splice(child.parent.children.indexOf(child), 1);
      child.parent = node;
      node.children.push(child);
    },
    remove: () => void node.parent?.children.splice(node.parent.children.indexOf(node), 1),
    removeChild: (child: FakeNode) => (child['remove'] as () => void)(),
    addEventListener: (type: string, fn: (event: unknown) => void) => void ((node['listeners'] as Record<string, ((event: unknown) => void)[]>)[type] ??= []).push(fn),
    removeEventListener: () => undefined,
    focus: () => undefined,
    attachShadow: () => (node['shadow'] = el('#shadow-root')),
    listeners: {},
    querySelectorAll: (selector: string) => descendants(node).filter((each) => selector.split(',').some((part) => matches(each, part.trim()))),
    querySelector: (selector: string) => descendants(node).find((each) => selector.split(',').some((part) => matches(each, part.trim()))) ?? null,
    cloneNode: () => cloneOf(node),
  };
  children.forEach((child) => (node['appendChild'] as (c: FakeNode) => void)(child));
  return node;
}
function descendants(node: FakeNode): FakeNode[] {
  return node.children.flatMap((child) => [child, ...descendants(child)]);
}
function matches(node: FakeNode, selector: string): boolean {
  if (selector === '*') return true;
  const attribute = /^\[([\w-]+)\]$/.exec(selector);
  if (attribute) return attribute[1]! in node.attrs;
  const rel = /^(\w+)\[rel~="(\w+)"\]$/.exec(selector);
  if (rel) return node.tagName === rel[1]!.toUpperCase() && (node.attrs['rel'] ?? '').split(' ').includes(rel[2]!);
  return node.tagName === selector.toUpperCase();
}
function cloneOf(node: FakeNode): FakeNode {
  return el(node.tagName.toLowerCase(), { attrs: { ...node.attrs }, style: { ...node.style }, textContent: node.textContent }, node.children.map(cloneOf));
}
function serialize(node: FakeNode): string {
  const attrs = { ...node.attrs, ...(node.style.cssText ? { style: node.style.cssText } : {}) };
  const open = [node.tagName.toLowerCase(), ...Object.entries(attrs).map(([k, v]) => `${k}="${v}"`)].join(' ');
  return `<${open}>${node.children.length > 0 ? node.children.map(serialize).join('') : node.textContent}</${node.tagName.toLowerCase()}>`;
}

/** What a browser may add to the page's globals: the origins that frame it, and the storage that kept its first parent. */
const browserSpecifics = (ancestors: string[] | undefined, stored: string | undefined) => ({
  ...(ancestors === undefined ? {} : { location: { pathname: '/p', search: '?x=1', hash: '#h', ancestorOrigins: ancestors } }),
  ...(stored === undefined ? {} : { sessionStorage: { getItem: () => stored, setItem: () => undefined } }),
});
/** A page opened in a tab of its own is its own top window; `fetch` is what it can reach the network with. */
const standalonePage = (fetch: (url: string, init: RequestInit) => Promise<unknown>) => (sandbox: Record<string, unknown>): void => {
  sandbox['parent'] = sandbox;
  sandbox['fetch'] = fetch;
};

/** What the bridge does in a page framed by `https://relay.example.test`, with every `postMessage` it makes and the handlers it registers. */
async function framedBridge({ origin = 'https://relay.example.test' as string | null, ancestors = undefined as string[] | undefined, stored = undefined as string | undefined, imageLoads = true, page = el('html'), styleSheets = [] as unknown[], toDataURL = ((): string => 'data:image/png;base64,iVBORw0KGgo=') as (type?: string) => string, setup = (() => undefined) as (sandbox: Record<string, unknown>) => void } = {}) {
  const { body, headers } = await get('/__relay_dev_bridge.js', { accept: '*/*' });
  const posted: { message: Record<string, unknown>; origin: string }[] = [];
  const handlers: Record<string, ((event: unknown) => void)[]> = {};
  const documentHandlers: Record<string, ((event: unknown) => void)[]> = {};
  const listeners = (into: typeof handlers) => ({ addEventListener: (type: string, fn: (event: unknown) => void) => void (into[type] ??= []).push(fn), removeEventListener: () => undefined });
  const parent = { postMessage: (message: Record<string, unknown>, origin: string) => void posted.push({ message, origin }) };
  const errors: unknown[][] = [];
  const drawn: string[] = [];
  const drawnSvg: string[] = [];
  const ctx = new Proxy({}, { get: (_t, name: string) => (...args: unknown[]) => void drawn.push(`${name}${args.length > 0 && name === 'fillText' ? `:${String(args[0])}` : ''}`), set: () => true });
  const canvas = { getContext: () => ctx, toDataURL };
  const sandbox: Record<string, unknown> = {
    parent, innerWidth: 800, innerHeight: 600, scrollX: 0, scrollY: 12, history: { pushState: () => undefined, replaceState: () => undefined },
    location: { pathname: '/p', search: '?x=1', hash: '#h' }, requestAnimationFrame: (fn: () => void) => fn(), setTimeout,
    console: { error: (...args: unknown[]) => void errors.push(args), warn: () => undefined }, performance: { getEntriesByType: () => [] },
    document: {
      title: 'T', currentScript: { getAttribute: (name: string) => (name === 'src' ? '/preview/p-a/__relay_dev_bridge.js' : origin) }, styleSheets, documentElement: page, body: page['querySelector'] ? (page['querySelector'] as (s: string) => unknown)('body') : null,
      createElement: (tag: string) => (tag === 'canvas' ? canvas : el(tag)), createElementNS: (_ns: string, tag: string) => el(tag), ...listeners(documentHandlers),
    },
    XMLSerializer: class { serializeToString(node: FakeNode) { return serialize(node); } },
    // an image that loads (or fails) once its source is set, as a browser's does
    Image: class {
      onload?: () => void;
      onerror?: () => void;
      set src(url: string) {
        drawnSvg.push(decodeURIComponent(url.replace('data:image/svg+xml;charset=utf-8,', '')));
        queueMicrotask(() => (imageLoads ? this.onload?.() : this.onerror?.()));
      }
    },
    ...listeners(handlers),
    ...browserSpecifics(ancestors, stored),
  };
  sandbox['window'] = sandbox;
  setup(sandbox);
  runInContext(body, createContext(sandbox));
  const send = (origin: string, data: unknown) => handlers['message']?.forEach((fn) => fn({ origin, source: parent, data }));
  return { headers, posted, documentHandlers, handlers, errors, drawn, drawnSvg, send, page, sandbox, console: sandbox['console'] as { error: (...args: unknown[]) => void } };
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
  expect(bridge.posted.at(-1)?.message).not.toHaveProperty('id');
  expect(bridge.posted.map(({ origin }) => origin)).not.toContain('*');
});

test('the bridge takes its parent only from the origin the proxy named, never from the framing page: a browser’s ancestorOrigins can only confirm it', async () => {
  const named = await framedBridge({ ancestors: ['https://relay.example.test'] });
  expect(named.posted[0]?.origin).toBe('https://relay.example.test');
  // no origin on the tag and none kept: whoever frames the preview gets nothing, and its commands are not heard
  const unnamed = await framedBridge({ origin: null, ancestors: ['https://evil.example'] });
  expect(unnamed.posted).toEqual([]);
  unnamed.send('https://evil.example', { __relayDevBridge: 1, type: 'picker', enabled: true });
  expect(unnamed.documentHandlers['click']).toBeUndefined();
  // a framing page that is not the named one switches it off
  expect((await framedBridge({ ancestors: ['https://evil.example'] })).posted).toEqual([]);
  // a reload inside the frame names nothing on its tag: the origin kept from the first page is used
  expect((await framedBridge({ origin: null, stored: 'https://relay.example.test' })).posted[0]?.origin).toBe('https://relay.example.test');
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

  const broken = await framedBridge({ imageLoads: false });
  broken.send('https://relay.example.test', { __relayDevBridge: 1, type: 'capture', id: 'c2', pins });
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(broken.posted.at(-1)?.message).toMatchObject({ type: 'captured', id: 'c2', dataUrl: null });
});

test('a live capture draws the page as the owner sees it: typed values, inlined styles, scrolled boxes, and no scripts or picker highlight', async () => {
  const sheets = [{ cssRules: [{ cssText: 'h1 { color: red; }' }] }, { get cssRules(): never { throw new Error('cross-origin'); } }];
  const body = el('body', {}, [
    el('h1', { textContent: 'Hi' }),
    el('input', { type: 'text', value: 'typed' }),
    el('input', { type: 'checkbox', checked: true }),
    el('input', { type: 'PassWord', value: 'hunter2', attrs: { type: 'PassWord', value: 'hunter2' } }),
    el('textarea', { value: 'line one\nline two', scrollTop: 30 }, []),
    el('div', { scrollTop: 50 }, [el('p', { textContent: 'list' })]),
    el('script', { textContent: 'evil()' }),
    el('link', { attrs: { rel: 'stylesheet', href: '/a.css' } }),
  ]);
  const page = el('html', {}, [el('head'), body]);
  const bridge = await framedBridge({ page, styleSheets: sheets });
  // the owner hovers in Pick mode, leaving the highlight box mounted on the page
  bridge.send('https://relay.example.test', { __relayDevBridge: 1, type: 'picker', enabled: true });
  bridge.documentHandlers['mouseover']?.forEach((fn) => fn({ target: { getBoundingClientRect: () => ({ left: 1, top: 2, width: 3, height: 4 }) } }));
  expect(page.children.some((child) => 'data-relay-bridge-ui' in child.attrs)).toBe(true);

  bridge.send('https://relay.example.test', { __relayDevBridge: 1, type: 'capture', id: 'c3', pins: [] });
  await new Promise((resolve) => setTimeout(resolve, 0));
  const svg = bridge.drawnSvg[0]!;
  expect(svg).toContain('<input value="typed"></input>');
  expect(svg).toContain('<input checked=""></input>');
  expect(svg).not.toContain('hunter2');
  expect(svg).toContain('<input type="PassWord"></input>');
  expect(svg).toContain('<textarea>line one\nline two</textarea>');
  expect(svg).toContain('<div><div style="transform:translate(0px,-50px)"><p>list</p></div></div>');
  expect(svg).toContain('<style>h1 { color: red; }\n</style>');
  expect(svg).not.toMatch(/<script|<link|data-relay-bridge-ui|8b7cf6/);
  expect(bridge.posted.at(-1)?.message).toMatchObject({ type: 'captured', id: 'c3', dataUrl: 'data:image/png;base64,iVBORw0KGgo=' });
});

test('a capture too large as PNG is answered as JPEG, and a tainted canvas answers null', async () => {
  const big = await framedBridge({ toDataURL: (type?: string) => (type === 'image/png' ? `data:image/png;base64,${'A'.repeat(3_500_000)}` : 'data:image/jpeg;base64,/9j/') });
  big.send('https://relay.example.test', { __relayDevBridge: 1, type: 'capture', id: 'c4', pins: [] });
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(big.posted.at(-1)?.message).toMatchObject({ type: 'captured', id: 'c4', dataUrl: 'data:image/jpeg;base64,/9j/' });

  const tainted = await framedBridge({ toDataURL: () => { throw new Error('SecurityError: tainted canvas'); } });
  tainted.send('https://relay.example.test', { __relayDevBridge: 1, type: 'capture', id: 'c5', pins: [] });
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(tainted.posted.at(-1)?.message).toMatchObject({ type: 'captured', id: 'c5', dataUrl: null });
});

/** A POST to the Relay server as the preview of `id` (on its own host, or under `/preview/<id>` when `path` says so), by default as its own page's script would send it. */
function post(path: string, body: unknown, { id = 'p-a', headers = {} as Record<string, string | undefined> } = {}): Promise<Page> {
  const text = typeof body === 'string' ? body : JSON.stringify(body);
  const sent = { host: `preview-${id}.example.test`, origin: `http://preview-${id}.example.test`, 'content-type': 'application/json', 'x-relay-bridge': '1', ...headers };
  return new Promise((resolve, reject) => {
    const req = request(host.url + path, { method: 'POST', headers: Object.fromEntries(Object.entries(sent).filter(([, value]) => value !== undefined)) }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (chunk: Buffer) => chunks.push(chunk));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') }));
    });
    // a body the proxy refuses early may close the socket under the sender
    req.on('error', reject);
    req.end(text);
  });
}

const ANNOTATION = {
  kind: 'web', route: '/p?x=1', viewport: { width: 800, height: 600 }, scrollY: 12, consoleErrors: ['error: boom'], networkErrors: ['GET /api/x -> 500'],
  pins: [{ n: 1, mode: 'element', category: 'bug', note: 'Too tight', selector: '#save', text: 'Save', rect: { x: 1, y: 2, width: 3, height: 4 } }],
};
const ANNOTATE = '/__relay_dev_bridge/annotate';
const CONSOLE_NOTE = { kind: 'console', fromLine: 1, toLine: 2, lines: ['a'], tag: 'bug', note: 'n' };

test('an annotation posted from the preview’s own origin reaches its project’s engine, on its host and under /preview/<id>/ alike, and never the app', async () => {
  const own = await post(ANNOTATE, ANNOTATION);
  expect(own).toMatchObject({ status: 200 });
  expect(JSON.parse(own.body)).toEqual({ sessionId: SESSION, screenshotPath: null, messageSent: true });
  const relay = { host: 'relay.example.test', origin: 'http://relay.example.test' };
  expect((await post(`/preview/p-a${ANNOTATE}?x=1`, ANNOTATION, { headers: relay })).status).toBe(200);
  expect(annotate.mock.calls).toEqual([['p-a', ANNOTATION], ['p-a', ANNOTATION]]);
  expect(encodings.has(ANNOTATE)).toBe(false);
});

test('an annotation is refused unless it names the bridge, comes from the preview’s own origin, is JSON within the contract and 4 MB, and the preview has the bridge on', async () => {
  const refusals: [string, Page][] = [
    ['no bridge header', await post(ANNOTATE, ANNOTATION, { headers: { 'x-relay-bridge': undefined } })],
    ['another site', await post(ANNOTATE, ANNOTATION, { headers: { origin: 'https://evil.example' } })],
    ['no origin', await post(ANNOTATE, ANNOTATION, { headers: { origin: undefined } })],
    ['a form', await post(ANNOTATE, 'a=b', { headers: { 'content-type': 'application/x-www-form-urlencoded' } })],
    ['not JSON', await post(ANNOTATE, '{')],
    ['outside the contract', await post(ANNOTATE, { ...ANNOTATION, pins: 'none' })],
    ['too large', await post(ANNOTATE, { ...ANNOTATION, note: 'x'.repeat(MAX_ANNOTATE_BYTES) })],
    ['no bridge on the preview', await post(ANNOTATE, ANNOTATION, { id: 'p-b' })],
    ['a console note, which only the owner’s own Relay page sends', await post(ANNOTATE, CONSOLE_NOTE)],
  ];
  expect(refusals.map(([, answer]) => answer.status)).toEqual([403, 403, 403, 400, 400, 400, 413, 404, 400]);
  expect(annotate).not.toHaveBeenCalled();
  expect(RPC_CATALOG['preview.annotate'].input.parse(ANNOTATION)).toEqual(ANNOTATION);
  // another method reaches the app as ever
  expect((await get(ANNOTATE)).body).toBe(PAGE.replace('</head>', `${BARE}</head>`));
});

test('annotations are limited to 12 a minute per project, counted on a sliding window', async () => {
  const statuses = async (n: number): Promise<number[]> => {
    const out: number[] = [];
    for (let i = 0; i < n; i += 1) out.push((await post(ANNOTATE, ANNOTATION)).status);
    return out;
  };
  expect(await statuses(13)).toEqual([...Array<number>(12).fill(200), 429]);
  expect(annotate).toHaveBeenCalledTimes(12);
  host.clock.now += 60_001;
  expect(await statuses(1)).toEqual([200]);
});

test('an annotation the engine refuses answers the sender’s fault as 400, and any other failure as 502', async () => {
  annotate.mockRejectedValueOnce(new CodedError('invalid', 'Pin at least one element'));
  expect(await post(ANNOTATE, ANNOTATION)).toMatchObject({ status: 400, body: JSON.stringify({ error: 'Pin at least one element' }) });
  vi.spyOn(console, 'error').mockImplementationOnce(() => undefined);
  annotate.mockRejectedValueOnce(new Error('The project engine stopped'));
  expect(await post(ANNOTATE, ANNOTATION)).toMatchObject({ status: 502, body: JSON.stringify({ error: 'The project engine stopped' }) });
});

const NONCE = 'a1b2c3d4e5f60718a1b2c3d4e5f60718';
const SHOT = 'data:image/png;base64,iVBORw0KGgo=';
const captured = (over: Partial<Capture> = {}): Capture => ({ screenshotDataUrl: SHOT, consoleErrors: [], networkErrors: [], ...over });

test('an annotation sent with a capture nonce gains the Preview Browser tab’s screenshot and errors, merged without repeats and never over a screenshot the page sent', async () => {
  const capture = vi.spyOn(previewBrowser, 'captureForAnnotation').mockResolvedValue(captured({ consoleErrors: ['error: boom', '[iframe] console: x'], networkErrors: ['GET /api/x -> 500', '[iframe] GET /f -> 404'] }));
  const sent = { headers: { 'x-relay-capture-nonce': NONCE } };
  expect(await post(ANNOTATE, ANNOTATION, sent)).toMatchObject({ status: 200 });
  expect(capture).toHaveBeenCalledWith('p-a', NONCE);
  expect(annotate.mock.calls[0]?.[1]).toEqual({
    ...ANNOTATION, consoleErrors: ['error: boom', '[iframe] console: x'], networkErrors: ['GET /api/x -> 500', '[iframe] GET /f -> 404'], screenshotDataUrl: SHOT,
  });
  const theirs = 'data:image/jpeg;base64,/9j/';
  await post(ANNOTATE, { ...ANNOTATION, screenshotDataUrl: theirs }, sent);
  expect(annotate.mock.calls[1]?.[1]).toMatchObject({ screenshotDataUrl: theirs });
});

test('an annotation reaches Lead as sent when no nonce came with it, or the browser knows no such tab', async () => {
  const capture = vi.spyOn(previewBrowser, 'captureForAnnotation').mockResolvedValueOnce(null);
  await post(ANNOTATE, ANNOTATION);
  expect(capture).not.toHaveBeenCalled();
  await post(ANNOTATE, ANNOTATION, { headers: { 'x-relay-capture-nonce': NONCE } });
  expect(capture).toHaveBeenCalledTimes(1);
  expect(annotate.mock.calls.map(([, input]) => input)).toEqual([ANNOTATION, ANNOTATION]);
});

test('the Preview Browser opens on a running preview’s address, closes with its stop, and stays open across its restart', async () => {
  const open = vi.spyOn(previewBrowser, 'open').mockResolvedValue();
  const close = vi.spyOn(previewBrowser, 'close').mockResolvedValue();
  expect((await host.manager.status('p-a')).browser).toEqual({ state: 'unavailable', reason: 'Preview Browser is supported on macOS and Linux desktops' });
  await host.manager.control('p-a', { action: 'openBrowser' });
  expect(open).toHaveBeenCalledWith('p-a', 'https://preview-a.example.test/');
  await host.manager.control('p-a', { action: 'restart' });
  expect(close).not.toHaveBeenCalled();
  await host.manager.control('p-a', { action: 'closeBrowser' });
  expect(close).toHaveBeenCalledTimes(1);
  await host.manager.control('p-a', { action: 'stop' });
  expect(close).toHaveBeenCalledTimes(2);
  await expect(host.manager.control('p-a', { action: 'openBrowser' })).rejects.toMatchObject({ code: 'invalid' });
  await host.manager.removeProject('p-a');
  expect(close).toHaveBeenLastCalledWith('p-a');
});

test('under a domain, a preview whose project has no host label opens in the Preview Browser at its path on Relay’s loopback address, never at a relative path', async () => {
  host.store.projects.add({ id: 'p_c', name: '!!!', path: '/projects/c', position: 2 });
  host.sidecar.upstreams.set('p_c', host.sidecar.upstreams.get('p-a') ?? '');
  host.manager.configure('p_c', { kind: 'web-compose', composeFile: 'docker-compose.yml', devBridge: true });
  await host.manager.control('p_c', { action: 'start' });
  const open = vi.spyOn(previewBrowser, 'open').mockResolvedValue();
  await host.manager.control('p_c', { action: 'openBrowser' });
  expect(open).toHaveBeenCalledWith('p_c', 'http://127.0.0.1:4170/preview/p_c/');
});

type Listener = (event: unknown) => void;
const fire = (node: FakeNode, type: string, event: Record<string, unknown> = {}): void => (node['listeners'] as Record<string, Listener[]>)[type]?.forEach((fn) => fn(event));
const click = (node: FakeNode, event: Record<string, unknown> = {}): void => fire(node, 'click', event);
const flush = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));
const shown = (root: FakeNode): FakeNode[] => descendants(root).filter((node) => node.tagName !== 'STYLE');
const textsOf = (root: FakeNode): string[] => shown(root).map((node) => node.textContent).filter((text) => text !== '');
const buttonOf = (root: FakeNode, label: RegExp): FakeNode => shown(root).find((node) => node.tagName === 'BUTTON' && label.test(node.textContent))!;
const pressed = (root: FakeNode, label: RegExp): string | undefined => buttonOf(root, label).attrs['aria-pressed'];
const ui = (page: FakeNode): FakeNode => page.children.find((child) => 'shadow' in child)!;
const shadowOf = (page: FakeNode): FakeNode => ui(page)['shadow'] as FakeNode;
const orbOf = (shadow: FakeNode): FakeNode => shown(shadow).find((node) => node.attrs['aria-label']?.startsWith('Relay Annotate'))!;
const open = (shadow: FakeNode): void => click(orbOf(shadow));
const overlayOf = (page: FakeNode): FakeNode | undefined => page.children.find((child) => child.style.cssText?.includes('z-index:2147483646'));

const READABLE = 'data:image/png;base64,PIXELS';
/** A page canvas, which a browser reads as `pixels`; the stand-in canvas the bridge draws on reads as an empty `iVBORw0KGgo=` one. */
const canvasEl = (pixels: string | (() => string) = READABLE): FakeNode =>
  el('canvas', { attrs: { class: 'game', style: 'border:0' }, width: 300, height: 150, toDataURL: typeof pixels === 'function' ? pixels : () => pixels, getBoundingClientRect: () => ({ width: 300, height: 150 }) });
const tab = (...media: FakeNode[]): FakeNode => el('html', {}, [el('head'), el('body', {}, media)]);
const target = { nodeType: 1, tagName: 'BUTTON', id: 'save', textContent: ' Save ', parentElement: null, previousElementSibling: null, getBoundingClientRect: () => ({ left: 1, top: 2, width: 3, height: 4 }) };
const answer = (screenshotPath: string | null) => ({ ok: true, status: 200, json: async () => ({ sessionId: SESSION, screenshotPath, messageSent: true }) });
const okAnswer = answer('qa/annotate-1.png');
/** The owner draws on the Box overlay with a mouse (or a finger): press, move, release. */
const sweep = (overlay: FakeNode, from: [number, number], to: [number, number]): void => {
  const at = ([clientX, clientY]: [number, number]) => ({ clientX, clientY, button: 0, pointerType: 'mouse', pointerId: 1, preventDefault: () => undefined });
  fire(overlay, 'pointerdown', at(from));
  fire(overlay, 'pointermove', at(to));
  fire(overlay, 'pointerup', at(to));
};
const addNote = (shadow: FakeNode, category: RegExp, text: string): void => {
  click(buttonOf(shadow, category));
  shown(shadow).find((node) => node.tagName === 'TEXTAREA')!['value'] = text;
  click(buttonOf(shadow, /Add pin/));
};

test('a page in a tab of its own gets a floating Relay orb, kept out of captures, to pin elements and send them with its recent errors and a live capture; Relay’s iframe gets none', async () => {
  const requests: { url: string; init: RequestInit }[] = [];
  const fetch = async (url: string, init: RequestInit) => {
    requests.push({ url, init });
    return url === '/api/x' ? { ok: false, status: 500, json: async () => ({}) } : okAnswer;
  };
  const page = tab();
  const bridge = await framedBridge({ setup: standalonePage(fetch), page });
  const shadow = shadowOf(page);
  expect(bridge.posted).toEqual([]);
  // idle, the orb alone: the Relay ring mark, no text
  expect(textsOf(shadow)).toEqual([]);
  expect(shown(shadow).filter((node) => node.tagName === 'BUTTON')).toEqual([orbOf(shadow)]);
  expect(shown(orbOf(shadow)).filter((node) => node.tagName === 'PATH').map((node) => node.attrs['transform'])).toEqual(['rotate(240 50 50)', 'rotate(0 50 50)', 'rotate(120 50 50)']);

  // what the page logs and fails to load meanwhile travels with the annotation
  bridge.console.error('boom');
  await (bridge.sandbox['fetch'] as (url: string) => Promise<unknown>)('/api/x');
  open(shadow);
  // a page without canvas or iframe picks elements
  expect(textsOf(shadow)).toEqual(['Element', 'Box', '×']);
  expect([pressed(shadow, /^Box/), pressed(shadow, /^Element/)]).toEqual(['false', 'true']);

  // a click in the pill itself is the pill's; one on the page picks the element, and drafting hides the picking bar and the hover highlight
  let prevented = 0;
  const pick = (node: unknown) => bridge.documentHandlers['click']?.forEach((fn) => fn({ target: node, preventDefault: () => void prevented++, stopPropagation: () => undefined }));
  bridge.documentHandlers['mouseover']?.forEach((fn) => fn({ target }));
  expect(page.children.filter((child) => 'data-relay-bridge-ui' in child.attrs)).toHaveLength(2);
  pick(ui(page));
  expect(prevented).toBe(0);
  pick(target);
  expect(prevented).toBe(1);
  expect(page.children.filter((child) => 'data-relay-bridge-ui' in child.attrs)).toHaveLength(1);
  expect(textsOf(shadow)).toEqual(['layout', 'bug', 'performance', 'copy', 'Discard', 'Add pin']);
  expect(shown(shadow).filter((node) => node.tagName === 'SELECT')).toEqual([]);
  click(buttonOf(shadow, /bug/));
  expect(['layout', 'bug'].map((name) => pressed(shadow, new RegExp(`^${name}`)))).toEqual(['false', 'true']);
  addNote(shadow, /bug/, 'Too tight');
  // the orb's pin count, the marker, then the toolbar
  expect(textsOf(shadow)).toEqual(['1', '1', 'Element', 'Box', 'Send 1', 'Clear', '×']);

  // the orb folds the toolbar and its markers away, and keeps the pins for the next opening
  open(shadow);
  expect(textsOf(shadow)).toEqual(['1']);
  expect(bridge.documentHandlers['click']).toBeDefined();
  open(shadow);
  expect(textsOf(shadow)).toEqual(['1', '1', 'Element', 'Box', 'Send 1', 'Clear', '×']);

  click(buttonOf(shadow, /Send 1/));
  expect(textsOf(shadow)).toEqual(['1', '1', 'Sending…']);
  await flush();
  expect(requests.at(-1)?.url).toBe('/preview/p-a/__relay_dev_bridge/annotate');
  expect(requests.at(-1)?.init).toMatchObject({ method: 'POST', credentials: 'same-origin', headers: { 'content-type': 'application/json', 'x-relay-bridge': '1' } });
  const sent = JSON.parse(requests.at(-1)!.init.body as string) as Record<string, unknown>;
  expect(sent).toEqual({ ...ANNOTATION, route: '/p?x=1#h', consoleErrors: ['error: boom'], networkErrors: ['GET /api/x -> 500'], screenshotDataUrl: 'data:image/png;base64,iVBORw0KGgo=' });
  expect(() => RPC_CATALOG['preview.annotate'].input.parse(sent)).not.toThrow();
  expect(bridge.drawn).toContain('fillText:1');
  expect(bridge.drawnSvg[0]).not.toMatch(/Annotate|data-relay-bridge-ui/);
  expect(textsOf(shadow)).toEqual(['Sent to Lead Chat.']);
});

/** A standalone tab whose storage holds `stored`, with its orb and the pointer and click events a browser sends it. */
async function orbPage(stored: Record<string, string> = {}) {
  const sessionStorage = { getItem: (key: string) => stored[key] ?? null, setItem: (key: string, value: string) => void (stored[key] = value) };
  const page = tab();
  const bridge = await framedBridge({ setup: (sandbox) => { standalonePage(async () => okAnswer)(sandbox); sandbox['sessionStorage'] = sessionStorage; }, page });
  const shadow = shadowOf(page);
  const orb = orbOf(shadow);
  const pointer = (type: string, clientX: number, clientY: number) => fire(orb, type, { clientX, clientY, button: 0, pointerType: 'mouse', pointerId: 1 });
  /** Press, move and release, followed by the click a browser then fires on the orb. */
  const drag = (from: [number, number], to: [number, number]) => {
    pointer('pointerdown', ...from);
    pointer('pointermove', ...to);
    pointer('pointerup', ...to);
    click(orb, { detail: 1 });
  };
  const at = () => [ui(page).style['left'], ui(page).style['top']].map((css) => Number(/min\((-?\d+)px/.exec(css!)![1]));
  const panel = shadow.children.at(-1)!;
  return { bridge, page, shadow, orb, drag, at, panel, stored };
}

test('the orb drags past a 6px threshold, stays inside the viewport and where it was parked, and a plain click opens and closes it', async () => {
  const first = await orbPage();
  // the viewport is 800×600: bottom right until parked
  expect(first.at()).toEqual([740, 540]);
  first.drag([760, 560], [764, 563]);
  expect([first.at(), first.orb.attrs['aria-expanded'], first.stored]).toEqual([[740, 540], 'true', {}]);
  click(first.orb, { detail: 1 });
  expect(first.orb.attrs['aria-expanded']).toBe('false');

  first.drag([760, 560], [120, 90]);
  expect([first.at(), first.orb.attrs['aria-expanded']]).toEqual([[100, 70], 'false']);
  expect(first.stored).toEqual({ __relayDevBridgePos: '{"x":100,"y":70}' });
  first.drag([120, 90], [-500, 5000]);
  expect(first.at()).toEqual([8, 548]);

  const next = await orbPage({ __relayDevBridgePos: '{"x":700,"y":500}' });
  expect(next.at()).toEqual([700, 500]);
  // a smaller window holds it inside, and a larger one gives it its spot back
  next.bridge.sandbox['innerWidth'] = 390;
  next.bridge.handlers['resize']?.forEach((fn) => fn({}));
  expect(next.at()).toEqual([338, 500]);
  next.bridge.sandbox['innerWidth'] = 800;
  next.bridge.handlers['resize']?.forEach((fn) => fn({}));
  expect(next.at()).toEqual([700, 500]);
});

test('the toolbar and note sheet open toward the middle of the viewport, and on a narrow screen the sheet is a bottom sheet with 16px input', async () => {
  const low = await orbPage();
  low.panel['offsetWidth'] = 300;
  open(low.shadow);
  // bottom right: the panel ends at the orb's right edge, above it
  expect(low.panel.style['left']).toContain('min(484px');
  expect([low.panel.style['top'], low.panel.style['bottom']]).toEqual(['auto', '68px']);

  const high = await orbPage({ __relayDevBridgePos: '{"x":20,"y":30}' });
  high.panel['offsetWidth'] = 300;
  open(high.shadow);
  expect(high.panel.style['left']).toContain('min(20px');
  expect([high.panel.style['top'], high.panel.style['bottom']]).toEqual(['82px', 'auto']);

  const style = descendants(low.shadow).find((node) => node.tagName === 'STYLE')!.textContent;
  expect(style).toMatch(/@media \(max-width:599px\)\{.*textarea\{font-size:16px\}\.sheet\{position:fixed;left:0;right:0;bottom:0;width:auto.*env\(safe-area-inset-bottom/);
});

test('a page with a canvas or iframe annotates with a Box overlay above it: a drag or a tap pins a box, and Element mode is one toggle away', async () => {
  const requests: RequestInit[] = [];
  const fetch = async (_url: string, init: RequestInit) => (requests.push(init), okAnswer);
  const page = tab(canvasEl());
  const bridge = await framedBridge({ setup: standalonePage(fetch), page });
  const shadow = shadowOf(page);
  open(shadow);
  expect([pressed(shadow, /^Box/), pressed(shadow, /^Element/)]).toEqual(['true', 'false']);
  // the overlay, not the page's own click handlers, takes the gesture
  const overlay = overlayOf(page)!;
  expect(overlay.attrs).toHaveProperty('data-relay-bridge-ui');
  expect(overlay.style['display']).toBe('block');
  expect(bridge.documentHandlers['click']).toBeUndefined();

  // a drag in page coordinates (scrolled 12px), then a tap, each opening the sheet while the overlay steps aside
  sweep(overlay, [10, 20], [110, 80]);
  expect(overlay.style['display']).toBe('none');
  expect(textsOf(shadow)).toEqual(['layout', 'bug', 'performance', 'copy', 'Discard', 'Add pin']);
  addNote(shadow, /copy/, 'Wrong label');
  expect(overlay.style['display']).toBe('block');
  sweep(overlay, [100, 100], [102, 101]);
  // Cmd/Ctrl+Enter in the note adds the pin, a bare Enter does not
  click(buttonOf(shadow, /layout/));
  const note = shown(shadow).find((node) => node.tagName === 'TEXTAREA')!;
  note['value'] = 'Off by one';
  fire(note, 'keydown', { key: 'Enter', preventDefault: () => undefined });
  expect(textsOf(shadow)).toContain('Add pin');
  fire(note, 'keydown', { key: 'Enter', ctrlKey: true, preventDefault: () => undefined });
  expect(textsOf(shadow)).toEqual(expect.arrayContaining(['1', '2', 'Send 2']));

  click(buttonOf(shadow, /^Element/));
  expect(overlay.style['display']).toBe('none');
  expect(bridge.documentHandlers['click']).toHaveLength(1);

  click(buttonOf(shadow, /Send 2/));
  await flush();
  const sent = JSON.parse(requests[0]!.body as string) as { pins: unknown[]; screenshotDataUrl?: string };
  expect(sent.pins).toEqual([
    { n: 1, mode: 'box', selector: null, category: 'copy', note: 'Wrong label', rect: { x: 10, y: 20, width: 100, height: 60 } },
    { n: 2, mode: 'box', selector: null, category: 'layout', note: 'Off by one', rect: { x: 80, y: 79, width: 44, height: 44 } },
  ]);
  expect(() => RPC_CATALOG['preview.annotate'].input.parse(sent)).not.toThrow();
  expect(sent.screenshotDataUrl).toBe('data:image/png;base64,iVBORw0KGgo=');
});

test('a standalone annotation the proxy refuses is shown and kept, Escape closes the note sheet and then pauses with the pins, and an iframe has no orb', async () => {
  const fetch = async () => ({ ok: false, status: 403, json: async () => ({ error: 'Forbidden' }) });
  const page = tab();
  const bridge = await framedBridge({ setup: standalonePage(fetch), page });
  const shadow = shadowOf(page);
  const escape = () => bridge.documentHandlers['keydown']?.forEach((fn) => fn({ key: 'Escape' }));
  const pick = () => bridge.documentHandlers['click']?.forEach((fn) => fn({ target, preventDefault: () => undefined, stopPropagation: () => undefined }));

  open(shadow);
  pick();
  expect(shown(shadow).some((node) => node.tagName === 'TEXTAREA')).toBe(true);
  escape();
  expect(shown(shadow).some((node) => node.tagName === 'TEXTAREA')).toBe(false);
  expect(textsOf(shadow)).toContain('×');

  pick();
  click(buttonOf(shadow, /Add pin/));
  click(buttonOf(shadow, /Send 1/));
  await flush();
  expect(textsOf(shadow)).toEqual(expect.arrayContaining(['Not sent: Forbidden', 'Send 1', '×']));

  // Escape and × only pause: the orb counts the pins still held
  escape();
  expect(textsOf(shadow)).toEqual(['1']);
  expect(orbOf(shadow).attrs).toMatchObject({ 'aria-label': 'Relay Annotate, 1 saved pin', title: 'Relay Annotate, 1 saved pin' });
  open(shadow);
  click(buttonOf(shadow, /×/));
  expect(textsOf(shadow)).toEqual(['1']);

  // Clear is what discards them
  open(shadow);
  expect(textsOf(shadow)).toEqual(expect.arrayContaining(['Send 1', 'Clear']));
  click(buttonOf(shadow, /Clear/));
  expect(textsOf(shadow)).toEqual([]);
  expect(orbOf(shadow).attrs['aria-label']).toBe('Relay Annotate');
  open(shadow);
  expect(textsOf(shadow)).toEqual(['Element', 'Box', '×']);

  const framedPage = tab();
  await framedBridge({ page: framedPage });
  expect(framedPage.children.some((child) => 'data-relay-bridge-ui' in child.attrs)).toBe(false);
});

/** A standalone Box-mode tab of a browser with a top layer: `layers` is its order, bottom first. */
async function topLayerPage({ refuses = false } = {}) {
  const layers: FakeNode[] = [];
  const observers: ((records: unknown[]) => void)[] = [];
  const page = tab(canvasEl());
  const bridge = await framedBridge({
    page,
    setup: (sandbox) => {
      standalonePage(async () => okAnswer)(sandbox);
      sandbox['MutationObserver'] = class {
        constructor(changed: (records: unknown[]) => void) { observers.push(changed); }
        observe() {}
      };
      const document = sandbox['document'] as { createElement: (tag: string) => unknown };
      const create = document.createElement;
      document.createElement = (name) => {
        const node = create(name) as FakeNode;
        const leave = () => void (layers.includes(node) && layers.splice(layers.indexOf(node), 1));
        node['showPopover'] = () => {
          if (refuses) throw new Error('NotSupportedError');
          layers.push(node);
        };
        node['hidePopover'] = leave;
        return node;
      };
    },
  });
  const pageNode = (matches: boolean) => ({ nodeType: 1, matches: () => matches, querySelector: () => null });
  const mutate = (record: Record<string, unknown>) => observers.forEach((changed) => changed([record]));
  const add = (matches: boolean) => mutate({ type: 'childList', addedNodes: [pageNode(matches)] });
  const toggled = (node: unknown, newState = 'open') => bridge.documentHandlers['toggle']?.forEach((fn) => fn({ target: node, newState }));
  /** The page opens something in the top layer, above whatever is there. */
  const cover = () => {
    const drawer = el('div');
    layers.push(drawer);
    return drawer;
  };
  return { bridge, page, layers, add, mutate, pageNode, toggled, cover };
}

test('the orb and the Box overlay live in the top layer and climb back above a drawer or dialog the page opens, never in the middle of a drag', async () => {
  const { page, layers, add, mutate, pageNode, toggled, cover } = await topLayerPage();
  const host = ui(page);
  expect(host.attrs['popover']).toBe('manual');
  expect(layers).toEqual([host]);

  const shadow = shadowOf(page);
  open(shadow);
  const overlay = overlayOf(page)!;
  expect(overlay.attrs['popover']).toBe('manual');
  expect(layers).toEqual([overlay, host]);

  let drawer = cover();
  add(false);
  toggled(drawer, 'closed');
  toggled(host);
  expect(layers.at(-1)).toBe(drawer);
  add(true);
  expect(layers).toEqual([drawer, overlay, host]);
  drawer = cover();
  toggled(drawer);
  expect(layers.at(-1)).toBe(host);
  cover();
  mutate({ type: 'attributes', target: pageNode(true) });
  expect(layers.at(-1)).toBe(host);

  const at = { clientX: 10, clientY: 20, button: 0, pointerType: 'mouse', pointerId: 1, preventDefault: () => undefined };
  fire(overlay, 'pointerdown', at);
  drawer = cover();
  add(true);
  expect(layers.at(-1)).toBe(drawer);
  fire(overlay, 'pointercancel', at);
  expect(layers.at(-1)).toBe(host);

  // pausing takes the overlay out again
  click(buttonOf(shadow, /×/));
  expect(layers).not.toContain(overlay);
});

test('a browser that refuses the top layer keeps the orb and overlay fixed at the highest z-index', async () => {
  const { page, layers } = await topLayerPage({ refuses: true });
  open(shadowOf(page));
  expect(layers).toEqual([]);
  expect(ui(page).style.cssText).toContain('z-index:2147483647');
  expect(overlayOf(page)!.style['display']).toBe('block');
});

test('a capture inlines a readable canvas as an image, and answers null for an iframe or a canvas it cannot read so the engine’s own browser takes the picture', async () => {
  const request = async (page: FakeNode): Promise<Record<string, unknown> | undefined> => {
    const bridge = await framedBridge({ page });
    bridge.send('https://relay.example.test', { __relayDevBridge: 1, type: 'capture', id: 'm', pins: [] });
    await flush();
    expect(bridge.posted.at(-1)?.message).toMatchObject({ type: 'captured', id: 'm' });
    return bridge.drawnSvg.length === 0 ? undefined : { svg: bridge.drawnSvg[0], dataUrl: bridge.posted.at(-1)?.message['dataUrl'] };
  };
  const drawn = await request(tab(canvasEl()));
  expect(drawn?.['svg']).toContain('<img src="data:image/png;base64,PIXELS" class="game" style="border:0;width:300px;height:150px"></img>');
  expect(drawn?.['svg']).not.toContain('<canvas');
  expect(drawn?.['dataUrl']).toBe('data:image/png;base64,iVBORw0KGgo=');

  const unreadable = [
    tab(el('iframe', { attrs: { src: '/game' } })),
    // a WebGL canvas reads as the blank one, a tainted canvas throws
    tab(canvasEl('data:image/png;base64,iVBORw0KGgo=')),
    tab(canvasEl(() => { throw new Error('SecurityError: tainted canvas'); })),
  ];
  for (const page of unreadable) expect(await request(page)).toBeUndefined();
});

/** A standalone tab on an iframe page, with what a browser adds for tab capture and the `video` it decodes into. */
async function liveTabPage({ videoWidth = 800 as number | undefined, coarse = false, secure = undefined as boolean | undefined, attached = false, answerWith = okAnswer as ReturnType<typeof answer> } = {}) {
  const stopped = vi.fn();
  const getDisplayMedia = vi.fn(async () => ({ getTracks: () => [{ stop: stopped }] }));
  const requests: { init: RequestInit; panelHidden: string | undefined; markersHidden: string | undefined; orbHidden: string | undefined }[] = [];
  const bindingCalls: string[] = [];
  const page = tab(el('iframe'));
  const bridge = await framedBridge({
    page,
    setup: (sandbox) => {
      standalonePage(async (_url, init) => (requests.push({ init, panelHidden: panel()?.style['visibility'], markersHidden: markers()?.style['visibility'], orbHidden: orbOf(shadowOf(page)).style['visibility'] }), answerWith))(sandbox);
      sandbox['navigator'] = { mediaDevices: { getDisplayMedia } };
      sandbox['matchMedia'] = () => ({ matches: coarse });
      sandbox['crypto'] = { getRandomValues: (bytes: Uint8Array) => bytes.map((_, index) => index * 17) };
      if (secure !== undefined) sandbox['isSecureContext'] = secure;
      if (attached) sandbox['__relayCdpAnnotate'] = (nonce: string) => void bindingCalls.push(nonce);
      const document = sandbox['document'] as { createElement: (tag: string) => unknown };
      const create = document.createElement;
      document.createElement = (name) => (name === 'video' ? { play: async () => undefined, videoWidth, videoHeight: videoWidth } : create(name));
    },
  });
  const shadow = shadowOf(page);
  // the panel and marker layers are the shadow root's last two children
  const panel = (): FakeNode | undefined => shadow.children.at(-1);
  const markers = (): FakeNode | undefined => shadow.children.at(-2);
  const annotate = async (afterPin: () => void = () => undefined) => {
    open(shadow);
    expect(pressed(shadow, /^Box/)).toBe('true');
    sweep(overlayOf(page)!, [10, 20], [110, 80]);
    addNote(shadow, /bug/, 'Wrong sprite');
    afterPin();
    click(buttonOf(shadow, /Send 1/));
    await flush();
    const request = requests.at(-1)!;
    return { ...request, headers: request.init.headers as Record<string, string>, body: JSON.parse(request.init.body as string) as Record<string, unknown> };
  };
  return { bridge, shadow, page, stopped, getDisplayMedia, bindingCalls, annotate, panel, markers };
}

test('live tab capture is on by default for a page the bridge cannot draw, in a secure context even with touch emulation, and takes the browser\'s picture with the orb out of the frame', async () => {
  const live = await liveTabPage({ coarse: true });
  // Device Mode of a desktop browser reports a coarse pointer, which no longer hides the toggle
  open(live.shadow);
  expect(pressed(live.shadow, /Live tab/)).toBe('true');
  click(buttonOf(live.shadow, /×/));

  const sent = await live.annotate();
  expect(sent.body['screenshotDataUrl']).toBe('data:image/png;base64,iVBORw0KGgo=');
  expect(sent.body['viewport']).toEqual({ width: 800, height: 600 });
  expect(live.getDisplayMedia).toHaveBeenCalledWith({ video: true, preferCurrentTab: true });
  expect(live.stopped).toHaveBeenCalledOnce();
  expect(live.bridge.drawn).toEqual(expect.arrayContaining(['drawImage', 'strokeRect', 'fillText:1']));
  expect(live.bridge.drawnSvg).toEqual([]);
  expect(ui(live.page).style['visibility']).toBe('');
});

test('switching live tab capture off sends the pins with no screenshot and says so; an insecure page never offers it', async () => {
  const off = await liveTabPage({ answerWith: answer(null) });
  const sent = await off.annotate(() => click(buttonOf(off.shadow, /Live tab/)));
  expect(sent.body).not.toHaveProperty('screenshotDataUrl');
  expect(off.getDisplayMedia).not.toHaveBeenCalled();
  expect(textsOf(off.shadow)).toContain('Sent to Lead Chat (no screenshot).');

  const insecure = await liveTabPage({ secure: false });
  open(insecure.shadow);
  expect(shown(insecure.shadow).some((node) => /Live tab/.test(node.textContent))).toBe(false);
});

test('a live capture whose video never decodes a frame within the bound is sent with no screenshot, never a blank one', async () => {
  vi.useFakeTimers();
  try {
    const live = await liveTabPage({ videoWidth: 0 });
    open(live.shadow);
    sweep(overlayOf(live.page)!, [10, 20], [110, 80]);
    addNote(live.shadow, /bug/, 'Blank');
    click(buttonOf(live.shadow, /Send 1/));
    await vi.advanceTimersByTimeAsync(1_500);
    await vi.advanceTimersByTimeAsync(0);
    expect(live.stopped).toHaveBeenCalledOnce();
    expect(live.bridge.drawn).not.toContain('drawImage');
  } finally {
    vi.useRealTimers();
  }
});

test('inside Relay\'s Preview Browser the toggle is gone: Send calls the binding with a 32-hex nonce, hides only the orb and panel, posts the nonce at once and restores the panel on the answer', async () => {
  const live = await liveTabPage({ attached: true, answerWith: answer('qa/annotate-2.png') });
  open(live.shadow);
  expect(shown(live.shadow).some((node) => /Live tab/.test(node.textContent))).toBe(false);
  click(buttonOf(live.shadow, /×/));

  const sent = await live.annotate();
  expect(live.bindingCalls).toEqual(['00112233445566778899aabbccddeeff']);
  expect(sent.headers['x-relay-capture-nonce']).toBe('00112233445566778899aabbccddeeff');
  expect(sent.panelHidden).toBe('hidden');
  expect(sent.orbHidden).toBe('hidden');
  expect(sent.markersHidden).toBeUndefined();
  expect(sent.body).not.toHaveProperty('screenshotDataUrl');
  expect(live.getDisplayMedia).not.toHaveBeenCalled();
  expect(live.panel()!.style['visibility']).toBe('');
  expect(textsOf(live.shadow)).toContain('Sent to Lead Chat.');
});

test('origin-verified hover, pickAt and wheel messages drive elementFromPoint highlighting, pick/pickMiss replies and window.scrollBy', async () => {
  const page = tab();
  const bridgeUi = el('div', { nodeType: 1, attrs: { 'data-relay-bridge-ui': '' } });
  const bridgeChild = el('span', { nodeType: 1, parentElement: bridgeUi });
  const button = { nodeType: 1, tagName: 'BUTTON', id: 'cta', textContent: ' Buy ', parentElement: null, previousElementSibling: null, getBoundingClientRect: () => ({ x: 10, y: 20, width: 80, height: 32, left: 10, top: 20 }) };
  const canvas = el('canvas', { nodeType: 1 });
  const iframe = el('iframe', { nodeType: 1 });
  const hits: Record<string, unknown> = { '50,40': button, '1,1': null, '2,2': bridgeUi, '3,3': bridgeChild, '4,4': canvas, '5,5': iframe };
  const scrolled: [number, number][] = [];
  const bridge = await framedBridge({
    page,
    setup: (sandbox) => {
      (sandbox['document'] as Record<string, unknown>)['elementFromPoint'] = (x: number, y: number) => hits[`${x},${y}`] ?? null;
      sandbox['scrollBy'] = (dx: number, dy: number) => void scrolled.push([dx, dy]);
    },
  });
  const postedCount = bridge.posted.length;
  const hoverBox = () => page.children.find((child) => 'data-relay-bridge-ui' in child.attrs);

  // another origin is ignored for all three coordinate commands
  bridge.send('https://evil.example', { __relayDevBridge: 1, type: 'hover', x: 50, y: 40 });
  bridge.send('https://evil.example', { __relayDevBridge: 1, type: 'pickAt', id: 7, x: 50, y: 40 });
  bridge.send('https://evil.example', { __relayDevBridge: 1, type: 'wheel', deltaX: 0, deltaY: 120 });
  expect([hoverBox(), bridge.posted.length, scrolled]).toEqual([undefined, postedCount, []]);

  // hover highlights pickable DOM elements and clears on x < 0, clear: true, or unpickable hits
  bridge.send('https://relay.example.test', { __relayDevBridge: 1, type: 'hover', x: 50, y: 40 });
  expect(hoverBox()?.style).toMatchObject({ left: '10px', top: '20px', width: '80px', height: '32px' });
  bridge.send('https://relay.example.test', { __relayDevBridge: 1, type: 'hover', x: 4, y: 4 });
  expect(hoverBox()).toBeUndefined();
  bridge.send('https://relay.example.test', { __relayDevBridge: 1, type: 'hover', x: 50, y: 40 });
  expect(hoverBox()).toBeDefined();
  bridge.send('https://relay.example.test', { __relayDevBridge: 1, type: 'hover', x: -1, y: 40 });
  expect(hoverBox()).toBeUndefined();
  bridge.send('https://relay.example.test', { __relayDevBridge: 1, type: 'hover', x: 50, y: 40 });
  bridge.send('https://relay.example.test', { __relayDevBridge: 1, type: 'hover', x: 50, y: 40, clear: true });
  expect(hoverBox()).toBeUndefined();

  // pickAt answers pick for normal DOM elements and pickMiss for null, bridge UI (or its children), canvas and iframe
  bridge.send('https://relay.example.test', { __relayDevBridge: 1, type: 'pickAt', id: 7, x: 50, y: 40 });
  expect(bridge.posted.at(-1)).toEqual({
    origin: 'https://relay.example.test',
    message: { __relayDevBridge: 1, type: 'pick', id: 7, selector: '#cta', text: 'Buy', rect: { x: 10, y: 20, width: 80, height: 32 }, route: '/p?x=1#h', viewport: { width: 800, height: 600 }, scrollY: 12 },
  });
  for (const [x, y] of [[1, 1], [2, 2], [3, 3], [4, 4], [5, 5]] as const) {
    bridge.send('https://relay.example.test', { __relayDevBridge: 1, type: 'pickAt', id: 8, x, y });
    expect(bridge.posted.at(-1)?.message).toEqual({ __relayDevBridge: 1, type: 'pickMiss', id: 8, x, y });
  }

  // wheel forwards deltas to window.scrollBy
  bridge.send('https://relay.example.test', { __relayDevBridge: 1, type: 'wheel', deltaX: -5, deltaY: 180 });
  expect(scrolled).toEqual([[-5, 180]]);
});
