import { CdpClient } from '@relay-v3/storage/cdp';
import type { ChildProcess, spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { createServer, request, type IncomingHttpHeaders, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createContext, runInContext } from 'node:vm';
import { gzipSync } from 'node:zlib';
import { RPC_CATALOG, type SessionId } from '@relay-v3/contract';
import { afterEach, beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { CodedError } from '../../src/ws/project-served';
import type { Annotate } from '../../src/previews/annotate';
import { browserAvailability, PreviewBrowserManager } from '../../src/previews/browser';
import type { Capture } from '../../src/previews/browser-session';
import { MAX_ANNOTATE_BYTES } from '../../src/previews/dev-bridge';
import { previewHost } from './fixture';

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

describe('dev bridge', () => {
  let host: Awaited<ReturnType<typeof previewHost>>;
  let app: Server;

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

  test('a bridged preview’s pages get the script, on their host or under /preview/<id>/; big pages, assets and unbridged previews pass untouched', async () => {
    {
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
    }
    {
      const relay = { host: 'relay.example.test', referer: 'http://relay.example.test/projects/p-a/preview' };
      const page = await get('/preview/p-a/', {}, relay);
      expect(page.body).toContain('<script src="/preview/p-a/__relay_dev_bridge.js" data-relay-origin="http://relay.example.test" defer></script>');
      // behind a TLS-terminating proxy Relay's page is https, and another site's Referer is not the parent
      const tls = await get('/preview/p-a/', {}, { host: 'relay.example.test', 'x-forwarded-proto': 'https', referer: 'https://relay.example.test/x' });
      expect(tls.body).toContain('data-relay-origin="https://relay.example.test"');
      expect((await get('/preview/p-a/', {}, { host: 'relay.example.test', referer: 'https://evil.example/' })).body).toContain('<script src="/preview/p-a/__relay_dev_bridge.js" defer></script>');
      const script = await get('/preview/p-a/__relay_dev_bridge.js', { accept: '*/*' }, { host: 'relay.example.test' });
      expect(script.headers['cache-control']).toBe('no-store');
    }
    {
      const big = await get('/big');
      expect([big.body.length, big.body.includes('__relay_dev_bridge')]).toEqual([BIG.length, false]);

      const off = await get('/', { id: 'p-b' });
      expect(off.body).toBe(PAGE);
      expect(encodings.get('/')).toBe('gzip');
      // without the bridge its script path is the app's own
      expect((await get('/__relay_dev_bridge.js', { id: 'p-b' })).body).toBe(PAGE);
    }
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

  test('the bridge talks to and obeys only the parent origin the proxy named, never the framing page', async () => {
    {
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
    }
    {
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
    }
  });

  test('a capture draws the page without passwords, scripts or bridge UI, stays within its size bound, and answers null for what it cannot read', async () => {
    {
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
    }
    {
      const big = await framedBridge({ toDataURL: (type?: string) => (type === 'image/png' ? `data:image/png;base64,${'A'.repeat(3_500_000)}` : 'data:image/jpeg;base64,/9j/') });
      big.send('https://relay.example.test', { __relayDevBridge: 1, type: 'capture', id: 'c4', pins: [] });
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(big.posted.at(-1)?.message).toMatchObject({ type: 'captured', id: 'c4', dataUrl: 'data:image/jpeg;base64,/9j/' });

      const tainted = await framedBridge({ toDataURL: () => { throw new Error('SecurityError: tainted canvas'); } });
      tainted.send('https://relay.example.test', { __relayDevBridge: 1, type: 'capture', id: 'c5', pins: [] });
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(tainted.posted.at(-1)?.message).toMatchObject({ type: 'captured', id: 'c5', dataUrl: null });
    }
    {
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
    }
  });

  type Listener = (event: unknown) => void;
  const fire = (node: FakeNode, type: string, event: Record<string, unknown> = {}): void => (node['listeners'] as Record<string, Listener[]>)[type]?.forEach((fn) => fn(event));
  const click = (node: FakeNode, event: Record<string, unknown> = {}): void => fire(node, 'click', event);
  const flush = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));
  const shown = (root: FakeNode): FakeNode[] => descendants(root).filter((node) => node.tagName !== 'STYLE');
  const buttonOf = (root: FakeNode, label: RegExp): FakeNode => shown(root).find((node) => node.tagName === 'BUTTON' && label.test(node.textContent))!;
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

  test('a page in a tab of its own sends pinned elements with its errors and a capture to its own endpoint, and a framed page gets no orb', async () => {
    const requests: { url: string; init: RequestInit }[] = [];
    const fetch = async (url: string, init: RequestInit) => {
      requests.push({ url, init });
      return url === '/api/x' ? { ok: false, status: 500, json: async () => ({}) } : okAnswer;
    };
    const page = tab();
    const bridge = await framedBridge({ setup: standalonePage(fetch), page });
    const shadow = shadowOf(page);
    expect(bridge.posted).toEqual([]);
    // what the page logs and fails to load meanwhile travels with the annotation
    bridge.console.error('boom');
    await (bridge.sandbox['fetch'] as (url: string) => Promise<unknown>)('/api/x');
    open(shadow);
    bridge.documentHandlers['click']?.forEach((fn) => fn({ target, preventDefault: () => undefined, stopPropagation: () => undefined }));
    addNote(shadow, /bug/, 'Too tight');
    click(buttonOf(shadow, /Send 1/));
    await flush();

    expect(requests.at(-1)?.url).toBe('/preview/p-a/__relay_dev_bridge/annotate');
    expect(requests.at(-1)?.init).toMatchObject({ method: 'POST', credentials: 'same-origin', headers: { 'content-type': 'application/json', 'x-relay-bridge': '1' } });
    const sent = JSON.parse(requests.at(-1)!.init.body as string) as Record<string, unknown>;
    expect(sent).toEqual({ ...ANNOTATION, route: '/p?x=1#h', consoleErrors: ['error: boom'], networkErrors: ['GET /api/x -> 500'], screenshotDataUrl: 'data:image/png;base64,iVBORw0KGgo=' });
    expect(() => RPC_CATALOG['preview.annotate'].input.parse(sent)).not.toThrow();
    expect(bridge.drawnSvg[0]).not.toMatch(/Annotate|data-relay-bridge-ui/);

    const framedPage = tab();
    await framedBridge({ page: framedPage });
    expect(framedPage.children.some((child) => 'data-relay-bridge-ui' in child.attrs)).toBe(false);
  });

  /** A standalone tab on an iframe page, with a tab capture whose video never decodes a frame. */
  async function liveTabPage() {
    const stopped = vi.fn();
    const page = tab(el('iframe'));
    const bridge = await framedBridge({
      page,
      setup: (sandbox) => {
        standalonePage(async () => okAnswer)(sandbox);
        sandbox['navigator'] = { mediaDevices: { getDisplayMedia: async () => ({ getTracks: () => [{ stop: stopped }] }) } };
        const document = sandbox['document'] as { createElement: (tag: string) => unknown };
        const create = document.createElement;
        document.createElement = (name) => (name === 'video' ? { play: async () => undefined, videoWidth: 0, videoHeight: 0 } : create(name));
      },
    });
    return { bridge, page, shadow: shadowOf(page), stopped };
  }

  test('a live capture whose video never decodes a frame within the bound is sent with no screenshot, never a blank one', async () => {
    vi.useFakeTimers();
    try {
      const live = await liveTabPage();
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

  test('an annotation reaches its engine only from the preview’s own origin, as bridge JSON within 4 MB, and engine refusals keep their status', async () => {
    {
      const own = await post(ANNOTATE, ANNOTATION);
      expect(own).toMatchObject({ status: 200 });
      expect(JSON.parse(own.body)).toEqual({ sessionId: SESSION, screenshotPath: null, messageSent: true });
      const relay = { host: 'relay.example.test', origin: 'http://relay.example.test' };
      expect((await post(`/preview/p-a${ANNOTATE}?x=1`, ANNOTATION, { headers: relay })).status).toBe(200);
      expect(annotate.mock.calls).toEqual([['p-a', ANNOTATION], ['p-a', ANNOTATION]]);
      expect(encodings.has(ANNOTATE)).toBe(false);
    }
    annotate.mockClear();
    {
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
    }
    {
      annotate.mockRejectedValueOnce(new CodedError('invalid', 'Pin at least one element'));
      expect(await post(ANNOTATE, ANNOTATION)).toMatchObject({ status: 400, body: JSON.stringify({ error: 'Pin at least one element' }) });
      vi.spyOn(console, 'error').mockImplementationOnce(() => undefined);
      annotate.mockRejectedValueOnce(new Error('The project engine stopped'));
      expect(await post(ANNOTATE, ANNOTATION)).toMatchObject({ status: 502, body: JSON.stringify({ error: 'The project engine stopped' }) });
    }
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

  const NONCE = 'a1b2c3d4e5f60718a1b2c3d4e5f60718';
  const SHOT = 'data:image/png;base64,iVBORw0KGgo=';
  const captured = (over: Partial<Capture> = {}): Capture => ({ screenshotDataUrl: SHOT, consoleErrors: [], networkErrors: [], ...over });

  test('an annotation sent with a capture nonce gains the Preview Browser tab’s screenshot and errors, merged without repeats and never over a screenshot the page sent; with no nonce or no such tab it goes as sent', async () => {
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

    capture.mockClear().mockResolvedValueOnce(null);
    annotate.mockClear();
    await post(ANNOTATE, ANNOTATION);
    expect(capture).not.toHaveBeenCalled();
    await post(ANNOTATE, ANNOTATION, sent);
    expect(capture).toHaveBeenCalledTimes(1);
    expect(annotate.mock.calls.map(([, input]) => input)).toEqual([ANNOTATION, ANNOTATION]);
  });

  test('the Preview Browser opens on a running preview’s loopback or public address and closes with its stop or removal', async () => {
    {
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
    }
    {
      host.store.projects.add({ id: 'p_c', name: '!!!', path: '/projects/c', position: 2 });
      host.sidecar.upstreams.set('p_c', host.sidecar.upstreams.get('p-a') ?? '');
      host.manager.configure('p_c', { kind: 'web-compose', composeFile: 'docker-compose.yml', devBridge: true });
      await host.manager.control('p_c', { action: 'start' });
      const open = vi.spyOn(previewBrowser, 'open').mockResolvedValue();
      await host.manager.control('p_c', { action: 'openBrowser' });
      expect(open).toHaveBeenCalledWith('p_c', 'http://127.0.0.1:4170/preview/p_c/');
    }
  });
});

// ---- the Preview Browser, over a hand-driven fake Chrome (child process + CDP socket) and fake timers

const URL_A = 'http://127.0.0.1:4200/';
const MAC_CHROME = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const SINGLETONS = ['SingletonLock', 'SingletonSocket', 'SingletonCookie'];
const nonce = (n: number): string => n.toString(16).padStart(32, '0');
const BINDING = '__relayCdpAnnotate';

interface Tab { targetId: string; sessionId: string; url: string }
const openTab = (n: number, url = URL_A): Tab => ({ targetId: `t${n}`, sessionId: `s${n}`, url });

interface Sent { id: number; method: string; params: Record<string, unknown>; sessionId?: string }

/** A PNG header of `width`×`height` padded to `size` bytes: what `IHDR` validation and the size bound see. */
function png(width: number, height: number, size = 64): Buffer {
  const head = Buffer.alloc(24);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(head);
  head.writeUInt32BE(13, 8);
  head.write('IHDR', 12, 'ascii');
  head.writeUInt32BE(width, 16);
  head.writeUInt32BE(height, 20);
  return Buffer.concat([head, Buffer.alloc(Math.max(0, size - 24))]);
}
const jpeg = (size: number): Buffer => Buffer.concat([Buffer.from([0xff, 0xd8, 0xff]), Buffer.alloc(size - 3)]);

class FakeChild extends EventEmitter {
  readonly stderr = new PassThrough();
  exitCode: number | null = null;
  signalCode: string | null = null;
  constructor(readonly pid: number) { super(); }
  exit(code: number): void {
    if (this.exitCode !== null) return;
    this.exitCode = code;
    this.emit('exit', code);
  }
}

/** The slice of a WebSocket CdpClient uses; commands are answered by the fake browser a microtask later, as a socket would. */
class FakeSocket extends EventTarget {
  closed = false;
  constructor(private readonly onCommand: (command: Sent) => void) {
    super();
    queueMicrotask(() => this.dispatchEvent(new Event('open')));
  }
  send(data: string): void {
    const command = JSON.parse(data) as Sent;
    queueMicrotask(() => this.onCommand(command));
  }
  deliver(message: unknown): void { this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(message) })); }
  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.dispatchEvent(new Event('close'));
  }
}

type Plan = 'ready' | 'exit0' | 'exit1' | 'hang';

interface Options { platform?: NodeJS.Platform; tabs?: Tab[]; plan?: Plan[]; alive?: Set<number>; env?: NodeJS.ProcessEnv }

let root: string;
/** Fake timers and a scratch folder for one Preview Browser test. */
function fakeBrowserHost(): void {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  root = mkdtempSync(join(tmpdir(), 'relay-preview-browser-'));
  onTestFinished(() => {
    vi.useRealTimers();
    rmSync(root, { recursive: true, force: true });
  });
}

/** A Preview Browser over a fake Chrome: the children it spawned, the CDP commands it received, and handles to push events. */
function harness({ platform = 'linux', tabs = [openTab(1)], plan = [], alive = new Set<number>(), env }: Options = {}) {
  const spawned: { binary: string; args: string[]; options: Record<string, unknown>; child: FakeChild; locks: boolean[] }[] = [];
  const commands: Sent[] = [];
  const signals: [number, string][] = [];
  const changes: string[] = [];
  const state = { socket: null as FakeSocket | null, ignoreClose: false, stubborn: false, hung: new Set<string>(), image: (_session: string, params: Record<string, unknown>): Buffer => (params['format'] === 'png' ? png(800, 600) : jpeg(100)) };
  const profile = (projectId: string): string => join(root, projectId, 'preview-browser');

  const answer = (command: Sent): void => {
    commands.push(command);
    const socket = state.socket;
    if (socket === null) return;
    const reply = (result: unknown = {}) => socket.deliver({ id: command.id, result });
    switch (command.method) {
      case 'Browser.close':
        if (state.ignoreClose) return;
        reply();
        spawned.at(-1)?.child.exit(0);
        return socket.close();
      case 'Page.captureScreenshot':
        return state.hung.has(command.sessionId ?? '') ? undefined : reply({ data: state.image(command.sessionId ?? '', command.params).toString('base64') });
      case 'Target.getTargets':
        return reply({ targetInfos: tabs.map((t) => ({ targetId: t.targetId, type: 'page', url: t.url })) });
      case 'Target.setAutoAttach':
        reply();
        // only the browser-level attach reports the open tabs
        return command.sessionId === undefined ? attachTabs(socket) : undefined;
      default:
        return reply();
    }
  };
  const attachTabs = (socket: FakeSocket): void => {
    for (const t of tabs) socket.deliver({ method: 'Target.attachedToTarget', params: { sessionId: t.sessionId, targetInfo: { targetId: t.targetId, type: 'page', url: t.url } } });
  };

  const fakeSpawn = (binary: string, args: string[], options: Record<string, unknown>): ChildProcess => {
    const child = new FakeChild(1000 + spawned.length);
    const profileDir = args.find((arg) => arg.startsWith('--user-data-dir='))?.slice('--user-data-dir='.length) ?? '';
    spawned.push({ binary, args, options, child, locks: SINGLETONS.map((name) => lstatExists(join(profileDir, name))) });
    const how = plan.shift() ?? 'ready';
    queueMicrotask(() => {
      if (how === 'ready') child.stderr.write('DevTools listening on ws://127.0.0.1:9222/devtools/browser/abc\n');
      if (how === 'exit1') child.stderr.write('Missing X server or $DISPLAY\n');
    });
    if (how === 'exit0' || how === 'exit1') setImmediate(() => child.exit(how === 'exit0' ? 0 : 1));
    return child as unknown as ChildProcess;
  };

  const desktop = platform === 'darwin' ? { PATH: '', HOME: '/Users/me' } : { DISPLAY: ':0', PATH: '/usr/bin', HOME: '/home/me' };
  const manager = new PreviewBrowserManager({
    profileDirOf: profile,
    onChange: (projectId) => changes.push(`${projectId}:${manager.status(projectId).state}`),
    deps: {
      env: { ...desktop, RELAY_DOCKER_TOKEN: 'secret', RELAY_PORT: '4170', UPDATER_TOKEN: 'secret', ...env }, platform, home: '/home/me', hostname: () => 'myhost',
      exists: () => false, isExecutable: (path) => path === '/usr/bin/chromium' || path === MAC_CHROME,
      pidAlive: (pid) => alive.has(pid),
      signal: (pid, signal) => {
        signals.push([pid, signal]);
        if (alive.has(pid) && (signal === 'SIGKILL' || (signal === 'SIGTERM' && pid === 4242 && !state.stubborn))) alive.delete(pid);
        const child = spawned.find((candidate) => candidate.child.pid === pid)?.child;
        if (signal === 'SIGKILL') child?.exit(137);
        return true;
      },
      spawn: fakeSpawn as unknown as typeof spawn,
      connect: (url, signal) => CdpClient.connect(url, signal, () => (state.socket = new FakeSocket(answer)) as unknown as WebSocket),
    },
  });
  const emit = (method: string, params: Record<string, unknown>, sessionId?: string) => state.socket?.deliver({ method, params, ...(sessionId === undefined ? {} : { sessionId }) });
  const sentTo = (sessionId: string): string[] => commands.filter((command) => command.sessionId === sessionId).map((command) => command.method);
  return { manager, spawned, commands, signals, changes, state, profile, emit, sentTo };
}

const lstatExists = (path: string): boolean => {
  try {
    lstatSync(path);
    return true;
  } catch {
    return false;
  }
};
const settle = (): Promise<unknown> => vi.advanceTimersByTimeAsync(0);
const realSetTimeout = globalThis.setTimeout; // captured before fake timers replace it
/** Lets real file I/O finish (a real millisecond per step, however loaded the machine) between fake-time steps, until `promise` settles. */
async function drive<T>(promise: Promise<T>): Promise<PromiseSettledResult<T>> {
  let outcome: PromiseSettledResult<T> | undefined;
  promise.then((value) => (outcome = { status: 'fulfilled', value }), (reason: unknown) => (outcome = { status: 'rejected', reason }));
  for (let step = 0; step < 2000 && outcome === undefined; step++) {
    await vi.advanceTimersByTimeAsync(50);
    await new Promise((resolve) => realSetTimeout(resolve, 1));
  }
  if (outcome === undefined) throw new Error('did not settle');
  return outcome;
}
/** Yields only to the event loop's next turn per step: right after `open` the launch is under way but real file I/O has not yet reached the spawn. */
async function until(condition: () => boolean): Promise<void> {
  for (let step = 0; step < 100 && !condition(); step++) await new Promise((resolve) => setImmediate(resolve));
}
/** Waits for `condition` across real file I/O (a profile directory, a lock check), which a loaded machine can stretch past any fixed number of turns. */
async function untilSettled(condition: () => boolean): Promise<void> {
  for (let step = 0; step < 2000 && !condition(); step++) await new Promise((resolve) => realSetTimeout(resolve, 1));
  if (!condition()) throw new Error('condition never held');
}

const NOTHING = { screenshotDataUrl: null, consoleErrors: [], networkErrors: [] };



test('a Preview Browser is offered only with a desktop Chromium, starts on a private profile without Relay’s secrets, and is reused', async () => {
  fakeBrowserHost();
  {
    const installed = new Set(['/usr/bin/chromium', MAC_CHROME]);
    const check = (platform: NodeJS.Platform, env: NodeJS.ProcessEnv, extra: { exists?: string[]; installed?: string[] } = {}) =>
      browserAvailability({ env, platform, home: '/home/me', exists: (path) => (extra.exists ?? []).includes(path), isExecutable: (path) => (extra.installed ?? [...installed]).includes(path) });
    const display = { DISPLAY: ':0', PATH: '/usr/bin' };

    expect(check('win32', display)).toEqual({ available: false, reason: 'Preview Browser is supported on macOS and Linux desktops' });
    expect(check('linux', { ...display, CI: 'true' }).available).toBe(false);
    expect(check('linux', { ...display, CI: 'true' })).toMatchObject({ reason: 'Preview Browser is unavailable in CI (no desktop display)' });
    expect(check('linux', { ...display, SSH_TTY: '/dev/pts/0' })).toMatchObject({ reason: 'Preview Browser is unavailable over SSH (no desktop display)' });
    expect(check('linux', { PATH: '/usr/bin' }, { exists: ['/.dockerenv'] })).toMatchObject({ reason: 'Preview Browser is unavailable inside a container (no desktop display)' });
    expect(check('linux', { PATH: '/usr/bin' })).toMatchObject({ reason: 'No desktop display ($DISPLAY and $WAYLAND_DISPLAY are unset)' });
    expect(check('linux', display)).toEqual({ available: true, binary: '/usr/bin/chromium' });
    expect(check('linux', { WAYLAND_DISPLAY: 'wayland-0', PATH: '/usr/bin' }).available).toBe(true);
    // a headless-only build has no window
    expect(check('linux', display, { installed: ['/usr/bin/chrome-headless-shell'] })).toMatchObject({ available: false, reason: expect.stringContaining('No Chrome or Chromium') });
    expect(check('linux', { ...display, RELAY_CHROMIUM_PATH: '' })).toMatchObject({ reason: 'Preview Browser is turned off on this computer' });
    // a Mac has no $DISPLAY
    expect(check('darwin', { PATH: '' }, { installed: [MAC_CHROME] })).toEqual({ available: true, binary: MAC_CHROME });
    expect(check('darwin', { PATH: '', SSH_CONNECTION: '1 2 3 4' }, { installed: [MAC_CHROME] }).available).toBe(false);
    expect(check('darwin', { PATH: '' }, { installed: [] })).toMatchObject({ available: false, reason: expect.stringContaining('No Chrome or Chromium') });
  }
  {
    const h = harness({ platform: 'linux', env: { DISPLAY: undefined } });
    expect(h.manager.status('p')).toEqual({ state: 'unavailable', reason: 'No desktop display ($DISPLAY and $WAYLAND_DISPLAY are unset)' });
    await expect(h.manager.open('p', URL_A)).rejects.toMatchObject({ code: 'invalid' });
    expect(h.spawned).toEqual([]);
  }
  {
    const h = harness();
    expect(h.manager.status('p')).toEqual({ state: 'closed', reason: null });
    await h.manager.open('p', URL_A);
    await settle();

    const [launch] = h.spawned;
    expect(launch?.binary).toBe('/usr/bin/chromium');
    expect(launch?.args).toEqual(['--remote-debugging-port=0', `--user-data-dir=${h.profile('p')}`, '--no-first-run', '--no-default-browser-check', '--hide-crash-restore-bubble', URL_A]);
    expect(launch?.options).toMatchObject({ detached: true, shell: false, stdio: ['ignore', 'ignore', 'pipe'] });
    const env = launch?.options['env'] as NodeJS.ProcessEnv;
    expect(env).toMatchObject({ DISPLAY: ':0', HOME: '/home/me' });
    expect(Object.keys(env).filter((key) => /^(RELAY|UPDATER)_/.test(key))).toEqual([]);
    expect(statSync(h.profile('p')).mode & 0o777).toBe(0o700);

    expect(h.manager.status('p')).toEqual({ state: 'open', reason: null });
    expect(h.changes).toEqual(['p:launching', 'p:open']);
    expect(h.commands.filter((c) => c.sessionId === undefined).map((c) => c.method)).toEqual(['Target.setDiscoverTargets', 'Target.setAutoAttach', 'Target.getTargets']);
    expect(h.commands[1]?.params).toEqual({ autoAttach: true, waitForDebuggerOnStart: false, flatten: true, filter: [{ type: 'page' }] });
    expect(h.sentTo('s1').sort()).toEqual(['Log.enable', 'Network.enable', 'Runtime.addBinding', 'Runtime.enable', 'Target.setAutoAttach']);
    expect(h.commands.find((c) => c.method === 'Runtime.addBinding')?.params).toEqual({ name: BINDING });
  }
  {
    const h = harness();
    await h.manager.open('p', URL_A);
    await settle();
    await h.manager.open('p', URL_A);
    expect(h.commands.filter((c) => c.method === 'Target.activateTarget').map((c) => c.params)).toEqual([{ targetId: 't1' }]);
    await h.manager.open('p', 'http://127.0.0.1:4300/');
    expect(h.commands.filter((c) => c.method === 'Target.createTarget').map((c) => c.params)).toEqual([{ url: 'http://127.0.0.1:4300/' }]);
    expect(h.spawned).toHaveLength(1);
    expect(h.commands.some((c) => c.method.startsWith('Page.'))).toBe(false);
  }
});

/** Leaves the profile of `projectId` as an earlier run left it: Chromium's three single-instance marks, the lock naming `target`. */
function plantLocks(profile: string, target: string): void {
  mkdirSync(profile, { recursive: true });
  for (const name of SINGLETONS) symlinkSync(name === 'SingletonLock' ? target : '/tmp/nowhere', join(profile, name));
}

test('stale locks are cleared, a leftover browser is ended only once, and no close or shutdown leaves a Chrome behind', async () => {
  fakeBrowserHost();
  {
    const h = harness({ alive: new Set([4242]), plan: ['exit0', 'ready'] });
    plantLocks(h.profile('p'), 'myhost-4242');
    await h.manager.open('p', URL_A);
    // the live holder's lock was left alone for Chromium's own handshake, then cleared once it was ended
    expect(h.spawned.map((s) => s.locks)).toEqual([[true, true, true], [false, false, false]]);
    expect(h.signals).toEqual([[4242, 'SIGTERM']]);
    expect(h.manager.status('p').state).toBe('open');

    // one that will not end by itself is killed, and a second exit 0 is a failure
    const stubborn = harness({ alive: new Set([4242]), plan: ['exit0', 'exit0'] });
    stubborn.state.stubborn = true;
    plantLocks(stubborn.profile('p'), 'myhost-4242');
    expect(await drive(stubborn.manager.open('p', URL_A))).toMatchObject({ status: 'rejected', reason: { code: 'failed' } });
    expect(stubborn.signals).toEqual([[4242, 'SIGTERM'], [4242, 'SIGKILL']]);
    expect(stubborn.spawned).toHaveLength(2);
    expect(stubborn.manager.status('p').state).toBe('closed');
  }
  {
    const h = harness();
    const opening = h.manager.open('p', URL_A).catch((error: unknown) => error);
    await until(() => h.manager.status('p').state === 'launching');
    await h.manager.close('p');
    expect(await opening).toBeInstanceOf(Error);
    expect(h.spawned).toHaveLength(0);
  }
  {
    const h = harness({ plan: ['hang'] });
    const opening = h.manager.open('p', URL_A).catch((error: unknown) => error);
    await untilSettled(() => h.spawned.length === 1);
    expect(h.manager.status('p').state).toBe('launching');
    await h.manager.close('p');
    expect(await opening).toBeInstanceOf(Error);
    expect(h.signals).toEqual([[1000, 'SIGKILL']]);
    expect(h.manager.status('p').state).toBe('closed');
  }
  {
    const h = harness();
    const queued = h.manager.open('p', URL_A).catch((error: unknown) => error);
    await h.manager.closeAll();
    expect(await queued).toMatchObject({ code: 'invalid' });
    await expect(h.manager.open('q', URL_A)).rejects.toMatchObject({ code: 'invalid' });
    expect(h.spawned).toHaveLength(0);
  }
  {
    const h = harness();
    await h.manager.open('p', URL_A);
    writeFileSync(join(h.profile('p'), 'Cookies'), 'login');
    await Promise.all([h.manager.close('p'), h.manager.close('p'), h.manager.closeAll()]);
    expect(h.commands.filter((c) => c.method === 'Browser.close')).toHaveLength(1);
    expect(h.signals).toEqual([]);
    expect(h.manager.status('p').state).toBe('closed');
    expect(existsSync(join(h.profile('p'), 'Cookies'))).toBe(true);

    const stuck = harness();
    await stuck.manager.open('p', URL_A);
    stuck.state.ignoreClose = true;
    const closing = stuck.manager.close('p');
    await vi.advanceTimersByTimeAsync(2_999);
    expect(stuck.signals).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    await closing;
    expect(stuck.signals).toEqual([[1000, 'SIGKILL']]);
    expect(stuck.manager.status('p').state).toBe('closed');
    expect(existsSync(stuck.profile('p'))).toBe(true);
  }
  {
    const h = harness({ plan: ['exit1'] });
    await expect(h.manager.open('p', URL_A)).rejects.toMatchObject({ code: 'failed', message: expect.stringContaining('Missing X server') });
    expect(h.manager.status('p').state).toBe('closed');
    expect(h.changes).toEqual(['p:launching', 'p:closed']);
  }
  {
    const mac = harness({ platform: 'darwin', tabs: [openTab(1), openTab(2)] });
    await mac.manager.open('p', URL_A);
    await settle();
    const closes = () => mac.commands.filter((c) => c.method === 'Browser.close').length;
    mac.emit('Target.targetDestroyed', { targetId: 't1' });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(closes()).toBe(0);
    mac.emit('Target.targetDestroyed', { targetId: 't2' });
    await vi.advanceTimersByTimeAsync(100);
    mac.emit('Target.targetCreated', { targetInfo: { targetId: 't3', type: 'page', url: URL_A } });
    await vi.advanceTimersByTimeAsync(500);
    expect(closes()).toBe(0);
    mac.emit('Target.targetDestroyed', { targetId: 't3' });
    await vi.advanceTimersByTimeAsync(249);
    expect(closes()).toBe(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(closes()).toBe(1);
    expect(mac.manager.status('p').state).toBe('closed');
    // the DevTools window and other non-tab targets never keep a tab count up
    const linux = harness({ tabs: [openTab(1)] });
    await linux.manager.open('p', URL_A);
    linux.emit('Target.targetDestroyed', { targetId: 't1' });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(linux.commands.some((c) => c.method === 'Browser.close')).toBe(false);
  }
  for (const how of ['window', 'exit'] as const) {
    const h = harness();
    await h.manager.open(how, URL_A);
    if (how === 'exit') h.spawned[0]?.child.exit(0);
    else h.state.socket?.close();
    expect(h.manager.status(how).state, how).toBe('closed');
  }
});

/** A browser open with two tabs on the preview’s route and one on another site. */
async function openWithTabs() {
  const h = harness({ tabs: [openTab(1), openTab(2), openTab(3, 'http://evil.test/')] });
  await h.manager.open('p', URL_A);
  await settle();
  return h;
}
const press = (h: Awaited<ReturnType<typeof openWithTabs>>, session: string, id: number) => h.emit('Runtime.bindingCalled', { name: BINDING, payload: nonce(id) }, session);
/** What the project's open browser captured for the tab that pressed Send with nonce `id`. */
async function capture(h: Awaited<ReturnType<typeof openWithTabs>>, id: number) {
  const got = await h.manager.captureForAnnotation('p', nonce(id));
  if (got === null) throw new Error('The browser is not open');
  return got;
}
const shots = (h: Awaited<ReturnType<typeof openWithTabs>>) => h.commands.filter((c) => c.method === 'Page.captureScreenshot');

test('only the tab that pressed Send is captured, once per nonce, with bounded waits, picture sizes and error lists', async () => {
  fakeBrowserHost();
  {
    const h = await openWithTabs();
    press(h, 's2', 1);
    const got = await capture(h, 1);
    expect(got).toEqual({ screenshotDataUrl: `data:image/png;base64,${png(800, 600).toString('base64')}`, consoleErrors: [], networkErrors: [] });
    expect(shots(h).map((c) => [c.sessionId, c.params])).toEqual([['s2', { format: 'png' }]]);
    // the whole conversation: no clip, no beyond-viewport, no emulation, no script, no focus stealing
    for (const command of h.commands) {
      expect(command.method).not.toMatch(/^Emulation\.|^Runtime\.evaluate$|^Page\.bringToFront$/);
      expect(command.params).not.toHaveProperty('clip');
      expect(command.params).not.toHaveProperty('captureBeyondViewport');
    }
  }
  {
    const h = await openWithTabs();
    press(h, 's1', 1);
    expect((await capture(h, 1)).screenshotDataUrl).not.toBeNull();
    const again = capture(h, 1);
    await vi.advanceTimersByTimeAsync(500);
    expect(await again).toEqual(NOTHING);

    press(h, 's3', 2); // a tab on another origin cannot name itself the sender
    const foreign = capture(h, 2);
    await vi.advanceTimersByTimeAsync(500);
    expect(await foreign).toEqual(NOTHING);
    expect(await h.manager.captureForAnnotation('p', 'not-a-nonce')).toEqual(NOTHING);
    expect(await h.manager.captureForAnnotation('nobody', nonce(1))).toBeNull();
    expect(shots(h)).toHaveLength(1);
  }
  {
    const h = await openWithTabs();
    const early = capture(h, 1);
    await vi.advanceTimersByTimeAsync(300);
    press(h, 's1', 1);
    expect((await early).screenshotDataUrl).toMatch(/^data:image\/png;base64,/);

    h.state.hung.add('s2');
    press(h, 's2', 2);
    const hidden = capture(h, 2);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(await hidden).toEqual(NOTHING);
    // the socket and the other tabs are fine
    press(h, 's1', 3);
    expect((await capture(h, 3)).screenshotDataUrl).not.toBeNull();
  }
  {
    const h = await openWithTabs();
    h.state.image = (_session, params) => (params['format'] === 'png' ? png(2400, 1600, 2_600_000) : jpeg(120_000));
    press(h, 's1', 1);
    const got = await capture(h, 1);
    expect(got.screenshotDataUrl).toBe(`data:image/jpeg;base64,${jpeg(120_000).toString('base64')}`);
    expect(shots(h).map((c) => c.params)).toEqual([{ format: 'png' }, { format: 'jpeg', quality: 85 }]);

    h.state.image = (_session, params) => (params['format'] === 'png' ? png(2400, 1600, 2_600_000) : jpeg(2_600_000));
    press(h, 's1', 2);
    expect((await capture(h, 2)).screenshotDataUrl).toBeNull();

    h.commands.length = 0;
    h.state.image = () => png(0, 600);
    press(h, 's1', 3);
    expect((await capture(h, 3)).screenshotDataUrl).toBeNull();
    expect(shots(h)).toHaveLength(1);
  }
  {
    const h = await openWithTabs();
    const frame = (session: string, depth: number) => ({ sessionId: session, targetInfo: { targetId: `tf${session}`, type: 'iframe', url: `http://other.test/${depth}` } });
    h.emit('Target.attachedToTarget', frame('f1', 1), 's1');
    h.emit('Target.attachedToTarget', frame('f2', 2), 'f1');
    h.emit('Target.attachedToTarget', frame('f3', 3), 'f2');
    h.emit('Target.attachedToTarget', frame('f4', 4), 'f3');
    h.emit('Target.attachedToTarget', frame('f5', 5), 'f4');
    await settle();
    expect(h.sentTo('f1').sort()).toEqual(['Log.enable', 'Network.enable', 'Runtime.enable', 'Target.setAutoAttach']);
    expect(h.sentTo('f4').sort()).toEqual(['Log.enable', 'Network.enable', 'Runtime.enable']);
    expect(h.sentTo('f5')).toEqual([]);

    const request = (session: string, requestId: string, method: string, url: string) => h.emit('Network.requestWillBeSent', { requestId, request: { method, url } }, session);
    h.emit('Runtime.consoleAPICalled', { type: 'error', args: [{ type: 'string', value: 'bad' }, { type: 'number', value: 3 }] }, 'f1');
    h.emit('Runtime.consoleAPICalled', { type: 'log', args: [{ type: 'string', value: 'fine' }] }, 'f1');
    h.emit('Runtime.exceptionThrown', { exceptionDetails: { text: 'Uncaught', exception: { description: 'TypeError: x is not a function' } } }, 'f1');
    request('f1', 'r1', 'GET', 'http://other.test/a.js');
    h.emit('Network.responseReceived', { requestId: 'r1', response: { status: 404, url: 'http://other.test/a.js' } }, 'f1');
    request('f1', 'r2', 'POST', 'http://other.test/api');
    h.emit('Network.loadingFailed', { requestId: 'r2', errorText: 'net::ERR_BLOCKED_BY_CLIENT', canceled: false }, 'f1');
    request('f1', 'r3', 'GET', 'http://other.test/gone');
    h.emit('Network.loadingFailed', { requestId: 'r3', errorText: 'net::ERR_ABORTED', canceled: true }, 'f1');
    request('f1', 'r4', 'GET', 'http://other.test/ok');
    h.emit('Network.responseReceived', { requestId: 'r4', response: { status: 200, url: 'http://other.test/ok' } }, 'f1');
    h.emit('Network.loadingFinished', { requestId: 'r4' }, 'f1');
    // the log repeats network failures: only its other errors count
    h.emit('Log.entryAdded', { entry: { level: 'error', source: 'network', text: 'Failed to load resource' } }, 'f1');
    h.emit('Log.entryAdded', { entry: { level: 'error', source: 'security', text: 'Mixed content' } }, 'f1');
    h.emit('Log.entryAdded', { entry: { level: 'warning', source: 'other', text: 'meh' } }, 'f1');
    for (let again = 0; again < 2; again++) h.emit('Runtime.consoleAPICalled', { type: 'error', args: [{ type: 'string', value: 'main boom' }] }, 's1');
    h.emit('Runtime.consoleAPICalled', { type: 'error', args: [{ type: 'string', value: 'other tab' }] }, 's2');
    h.emit('Runtime.consoleAPICalled', { type: 'error', args: [{ type: 'string', value: 'too deep' }] }, 'f5');

    press(h, 's1', 1);
    const got = await capture(h, 1);
    expect(got.consoleErrors).toEqual(['[iframe] console: bad 3', '[iframe] uncaught: TypeError: x is not a function', '[iframe] security: Mixed content', 'console: main boom']);
    expect(got.networkErrors).toEqual(['[iframe] GET http://other.test/a.js -> 404', '[iframe] POST http://other.test/api -> net::ERR_BLOCKED_BY_CLIENT']);
  }
  {
    const h = await openWithTabs();
    for (let n = 0; n < 25; n++) h.emit('Runtime.consoleAPICalled', { type: 'error', args: [{ type: 'string', value: `e${n}` }] }, 's1');
    press(h, 's1', 1);
    const full = await capture(h, 1);
    expect(full.consoleErrors).toHaveLength(20);
    expect([full.consoleErrors[0], full.consoleErrors.at(-1)]).toEqual(['console: e5', 'console: e24']);

    h.emit('Runtime.executionContextsCleared', {}, 's1');
    press(h, 's1', 2);
    expect(await capture(h, 2)).toMatchObject({ consoleErrors: [], networkErrors: [] });
  }
});
