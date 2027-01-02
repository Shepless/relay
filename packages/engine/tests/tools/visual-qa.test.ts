import type { RpcHandlerMap, SessionId } from '@relay-v3/contract';
import { CdpClient, type CdpParams, findChromiumBinary } from '@relay-v3/storage/cdp';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { testProject } from '../_helpers/pipeline';
import { hostTools } from '../../src/tools/host-tools';
import type { HostBridge } from '../../src/tools/preview';
import { previewHandlers } from '../../src/views/preview-handlers';
import { AUDIT_SCRIPT } from '../../src/visual-qa/audit-script';
import { allowHostOf, cdpBrowserDriver, CdpPage, chromiumFlags } from '../../src/visual-qa/cdp';
import { capturePreviewScreenshot, inspectPreviewSnapshot, saveClientAnnotatedScreenshot } from '../../src/visual-qa/preview-inspect';
import { runVisualQa } from '../../src/visual-qa/runner';
import { type BrowserDriver, type BrowserPage, type PageSource, type Viewport, VIEWPORTS } from '../../src/visual-qa/types';

describe('preview-inspect', () => {
// Preview inspection over a fake BrowserDriver: the snapshot with its errors, the screenshot kept under records/qa,
// the host tool's HTTP fallback, and `preview.annotate` writing to the workspace or primary Lead chat.

const PNG = Buffer.from('89504e470d0a1a0a', 'hex');
const UPSTREAM = 'http://127.0.0.1:4321';
const SESSION = '00000000-0000-4000-8000-000000000001';
const WORKSPACE = '00000000-0000-4000-8000-000000000002' as SessionId;
let records: string;
beforeEach(() => void (records = mkdtempSync(join(tmpdir(), 'relay-inspect-'))));
afterEach(() => rmSync(records, { recursive: true, force: true }));

function fakeDriver() {
  const loads: PageSource[] = [];
  const viewports: Viewport[] = [];
  const evaluated: string[] = [];
  const close = vi.fn(async () => undefined);
  const page: BrowserPage = {
    setViewport: async (viewport) => void viewports.push(viewport),
    load: async (source) => void loads.push(source),
    evaluate: async (expression) => {
      evaluated.push(expression);
      return expression.startsWith('({ title') ? { title: 'Board', text: 'Hello board', path: '/board' } : true;
    },
    screenshot: async () => PNG,
    drainErrors: () => [{ kind: 'console_error', detail: 'boom' }, { kind: 'page_error', detail: 'TypeError: x' }],
    drainNetworkErrors: () => [{ status: 404, method: 'GET', url: `${UPSTREAM}/missing.js` }],
    close,
  };
  const open = vi.fn(async () => page);
  const driver: BrowserDriver = { open };
  return { driver, open, loads, viewports, evaluated, close };
}

const unavailable: BrowserDriver = { open: async () => ({ unavailable: 'No Chromium is installed' }) };

test('a snapshot reads the page text, title and the errors it raised, at the size asked, and closes the page', async () => {
  const fake = fakeDriver();
  const shot = await inspectPreviewSnapshot(UPSTREAM, { path: '/board', viewport: 'mobile' }, { driver: fake.driver });
  expect(shot).toEqual({
    url: `${UPSTREAM}/board`, title: 'Board', snapshot: 'Hello board', mode: 'cdp',
    consoleErrors: ['boom'], pageErrors: ['TypeError: x'], networkErrors: [`404 GET ${UPSTREAM}/missing.js`],
  });
  expect(fake.loads).toEqual([{ kind: 'url', url: `${UPSTREAM}/board` }]);
  expect(fake.viewports).toEqual([{ width: 390, height: 844, mobile: true }]);
  expect(fake.close).toHaveBeenCalledOnce();
  expect(fake.open).toHaveBeenCalledWith(expect.anything(), { allowHost: '127.0.0.1:4321' }); // the preview's exact host:port, nothing wider
});

test('only a loopback preview, and a path on its own origin, can be looked at', async () => {
  const { driver } = fakeDriver();
  await expect(inspectPreviewSnapshot('http://example.com', {}, { driver })).rejects.toThrow('loopback');
  await expect(inspectPreviewSnapshot(UPSTREAM, { path: '//evil.test/x' }, { driver })).rejects.toThrow('leaves the preview');
});

test('a screenshot is kept in records/qa and answers its relative path; with no Chromium it answers why', async () => {
  const shot = await capturePreviewScreenshot(UPSTREAM, records, { path: '/board', viewport: 'tablet' }, { driver: fakeDriver().driver, now: () => 7 });
  expect(shot).toMatchObject({ path: 'qa/preview-board-tablet-7.png', url: `${UPSTREAM}/board`, viewport: 'tablet', width: 768, height: 1024, consoleErrors: ['boom'] });
  expect(readFileSync(join(records, 'qa', 'preview-board-tablet-7.png'))).toEqual(PNG);
  expect(await capturePreviewScreenshot(UPSTREAM, records, {}, { driver: unavailable })).toEqual({ unavailable: 'No Chromium is installed' });
});

test('the preview_read snapshot falls back to the host\'s HTTP read, saying why, when no browser can start', async () => {
  vi.stubEnv('RELAY_CHROMIUM_PATH', '');
  const bridge = {
    preview: vi.fn(async (tool: string) => (tool === 'upstream' ? { upstream: UPSTREAM, surface: 'web' } : { url: 'https://p.test/', snapshot: '<h1>Hi</h1>' })),
  } as unknown as HostBridge;
  const tools = hostTools({ conn: {} as never, bridge, projectId: 'p', snapshots: () => ({}) as never, pipeline: {} as never, triggers: {} as never, recordsDir: records });
  const handlers = tools.preview_read as Readonly<Record<string, (args: Record<string, unknown>, caller: never) => Promise<unknown>>>;
  const answer = await handlers['snapshot']?.({ path: '/' }, {} as never);
  expect(answer).toMatchObject({ url: 'https://p.test/', snapshot: '<h1>Hi</h1>', mode: 'http_fallback', note: expect.stringContaining('is turned off on this computer') });
  vi.unstubAllEnvs();
});

const live = (type: string, bytes: Buffer) => `data:image/${type};base64,${bytes.toString('base64')}`;

function annotateHarness(running = true) {
  const fake = fakeDriver();
  const conn = testProject();
  onTestFinished(() => conn.db.close());
  conn.db.exec(`
    INSERT INTO sessions (id, agent_name, runner_kind, title, state, created_at, updated_at)
      VALUES ('${WORKSPACE}', 'Pair', 'claude', 'Board', 'open', 1, 1);
    INSERT INTO worktree_sessions (session_id, created_at) VALUES ('${WORKSPACE}', 1);
    INSERT INTO worktrees (id, kind, path, branch, base_commit, state, created_at)
      VALUES ('pair-${WORKSPACE}', 'build', '/board', 'pair/board', 'abc', 'ready', 1);
  `);
  const sent: unknown[] = [];
  const openChat = vi.fn(async () => ({ sessionId: SESSION as SessionId }));
  const chat: Pick<RpcHandlerMap, 'chat.open' | 'chat.send'> = {
    'chat.open': openChat,
    'chat.send': async (input) => { sent.push(input); return { ok: true }; },
  };
  const bridge = { preview: vi.fn(async () => ({ upstream: running ? UPSTREAM : null, surface: 'web' })) };
  const handlers = previewHandlers({ conn, bridge, chat, recordsDir: records, inspect: { driver: fake.driver, now: () => 5 } });
  return { conn, openChat, bridge, annotate: handlers['preview.annotate'], sent, opened: fake.open };
}

const destinations = [
  { name: 'Primary Lead Chat', slot: {}, sessionId: SESSION },
  { name: 'workspace chat', slot: { sessionId: WORKSPACE }, sessionId: WORKSPACE },
];

test.each(destinations)('web callouts reach $name with the owner’s live screenshot', async ({ slot, sessionId }) => {
  const { annotate, sent, opened, openChat, bridge } = annotateHarness();
  const out = await annotate({
    ...slot, kind: 'web', route: '/board', viewport: { width: 1280, height: 800 }, target: 'feat/x', consoleErrors: ['boom'], screenshotDataUrl: live('png', PNG),
    pins: [
      { n: 1, mode: 'element', category: 'layout', note: 'Too wide', selector: 'main > div', rect: { x: 1, y: 2, width: 3, height: 4 } },
      { n: 2, mode: 'box', category: 'copy', note: 'Typo', rect: { x: 5, y: 6, width: 100, height: 20 } },
    ],
  });
  expect(out).toEqual({ sessionId, screenshotPath: 'qa/annotate-5.png', messageSent: true });
  expect(existsSync(join(records, 'qa', 'annotate-5.png'))).toBe(true);
  expect(sent).toEqual([{
    kind: 'message', sessionId, attachments: [join(records, 'qa', 'annotate-5.png')],
    text: ['**Preview annotation** · `/board` · `1280×800` · branch `feat/x`', '', '1. **[Layout]** (`main > div`) — Too wide', '2. **[Copy]** (`100×20` box) — Typo', '', '**Console errors**', '- `boom`'].join('\n'),
  }]);
  expect(bridge.preview).toHaveBeenCalledWith('upstream', slot);
  expect(openChat).toHaveBeenCalledTimes(sessionId === SESSION ? 1 : 0);
  expect(opened).not.toHaveBeenCalled();
});

test.each(destinations)('console selections reach $name without colour codes or attachments', async ({ slot, sessionId }) => {
  const { annotate, sent, openChat, bridge } = annotateHarness();
  const out = await annotate({ ...slot, kind: 'console', fromLine: 3, toLine: 4, lines: ['\u001B[31mError\u001B[0m: bad', 'at x'], tag: 'bug', note: 'Why?', command: 'npm test', exitCode: 1 });
  expect(out).toEqual({ sessionId, screenshotPath: null, messageSent: true });
  expect(sent).toEqual([{
    kind: 'message', sessionId, attachments: [],
    text: '**Console annotation** · bug · lines 3–4 · command `npm test` · exit 1\n\nWhy?\n\n```\nError: bad\nat x\n```',
  }]);
  if (sessionId === WORKSPACE) expect(bridge.preview).toHaveBeenCalledWith('upstream', slot);
  expect(openChat).toHaveBeenCalledTimes(sessionId === SESSION ? 1 : 0);
});

test.each([
  ['UPDATE worktree_sessions SET handed_off_at = 2', /handed off/],
  ['UPDATE worktree_sessions SET discarded_at = 2', /discarded/],
  ['UPDATE worktrees SET removed_at = 2', /no live pairing workspace/],
] as const)('workspace annotations refuse %s without sending to Lead', async (change, reason) => {
  const { conn, annotate, sent, openChat } = annotateHarness();
  conn.db.exec(change);
  await expect(annotate({ sessionId: WORKSPACE, kind: 'console', fromLine: 1, toLine: 1, lines: ['error'], tag: 'bug', note: '' })).rejects.toThrow(reason);
  expect(sent).toEqual([]);
  expect(openChat).not.toHaveBeenCalled();
});

test('web annotations need a running page and at least one pin', async () => {
  const { annotate } = annotateHarness();
  const pin = { n: 1, mode: 'box', category: 'bug', note: '', rect: { x: 0, y: 0, width: 1, height: 1 } } as const;
  await expect(annotateHarness(false).annotate({ kind: 'web', route: '/', viewport: { width: 400, height: 400 }, pins: [pin] })).rejects.toThrow('not running');
  await expect(annotate({ kind: 'web', route: '/', viewport: { width: 400, height: 400 }, pins: [] })).rejects.toThrow('1 to 20');
});

test('a live capture of the owner\'s page is kept as it is when it is a sound PNG or JPEG', async () => {
  const saved = await saveClientAnnotatedScreenshot(records, live('png', PNG), { now: () => 7 });
  expect(saved).toEqual({ screenshotPath: 'qa/annotate-7.png', absolutePath: join(records, 'qa', 'annotate-7.png') });
  expect(readFileSync(join(records, 'qa', 'annotate-7.png'))).toEqual(PNG);
  const jpeg = Buffer.from('ffd8ffe0', 'hex');
  expect(await saveClientAnnotatedScreenshot(records, live('jpeg', jpeg), { now: () => 8 })).toMatchObject({ screenshotPath: 'qa/annotate-8.jpg' });
  expect(readFileSync(join(records, 'qa', 'annotate-8.jpg'))).toEqual(jpeg);
});

test('a live capture that is not an image of the claimed type or is over 2.5 MB is refused', async () => {
  expect(await saveClientAnnotatedScreenshot(records, live('png', Buffer.from('not a png')))).toBeNull();
  expect(await saveClientAnnotatedScreenshot(records, live('jpeg', PNG))).toBeNull();
  expect(await saveClientAnnotatedScreenshot(records, 'data:text/html;base64,AAAA')).toBeNull();
  expect(await saveClientAnnotatedScreenshot(records, live('png', Buffer.concat([PNG, Buffer.alloc(2_500_000)])))).toBeNull();
});

test('a web annotation without a usable live screenshot still sends its pins and says why, and never opens a headless browser', async () => {
  const web = { kind: 'web' as const, route: '/', viewport: { width: 400, height: 400 }, pins: [{ n: 1, mode: 'box' as const, category: 'bug' as const, note: 'Off', rect: { x: 0, y: 0, width: 5, height: 5 } }] };
  const missing = annotateHarness();
  expect(await missing.annotate(web)).toEqual({ sessionId: SESSION, screenshotPath: null, messageSent: true });
  expect(missing.sent).toEqual([{ kind: 'message', sessionId: SESSION, attachments: [], text: expect.stringContaining('_No screenshot: no screenshot was captured (open in Relay’s Preview Browser or enable Live tab capture to include one)') }]);
  const invalid = annotateHarness();
  expect(await invalid.annotate({ ...web, screenshotDataUrl: 'data:image/png;base64,AAAA' })).toMatchObject({ screenshotPath: null });
  expect(invalid.sent).toEqual([expect.objectContaining({ attachments: [], text: expect.stringContaining('_No screenshot: the captured image was invalid or exceeded the 2.5 MB limit') })]);
  expect(missing.opened).not.toHaveBeenCalled();
  expect(invalid.opened).not.toHaveBeenCalled();
});
});

describe('visual-qa', () => {
// Visual QA: request validation (SSRF, traversal, capture cap), the capture loop over a fake BrowserDriver, guaranteed
// teardown, the 1-slot mutex, and (when Chromium is installed) one real-browser smoke run.

const PNG = Buffer.from('89504e470d0a1a0a', 'hex');
let root: string;
let out: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'relay-vqa-root-'));
  out = join(root, 'records', 'qa');
  mkdirSync(join(root, 'designs'));
  writeFileSync(join(root, 'designs', 'Board View.html'), '<main>board</main>');
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

/** A page recording what the runner asked of it. */
function fakePage(overrides: Partial<BrowserPage> = {}) {
  const calls: string[] = [];
  const loads: PageSource[] = [];
  const close = vi.fn(async () => undefined);
  const page: BrowserPage = {
    setViewport: async ({ width }) => void calls.push(`viewport ${width}`),
    load: async (source) => void loads.push(source),
    evaluate: async (expression) => {
      if (expression !== AUDIT_SCRIPT) {
        calls.push(expression.includes('setAttribute') ? `tint ${/"(\w+)"\);/.exec(expression)?.[1]}` : 'wait');
        return true;
      }
      return [{ kind: 'horizontal_overflow', selector: 'div.wide', detail: 'extends 40px' }, { kind: 'made_up', selector: '', detail: '' }];
    },
    screenshot: async () => PNG,
    drainErrors: () => [{ kind: 'console_error', detail: 'boom' }],
    close,
    ...overrides,
  };
  return { page, calls, loads, close };
}

function driverFor(page: BrowserPage): BrowserDriver & { open: ReturnType<typeof vi.fn> } {
  return { open: vi.fn(async () => page) };
}

test('static HTML closes the loopback proxy bypass; a URL bypasses only its own validated loopback host:port', () => {
  const bypass = (allowHost?: string) => chromiumFlags('/tmp/p', allowHost === undefined ? {} : { allowHost }).filter((flag) => flag.startsWith('--proxy-'));
  expect(bypass()).toEqual(['--proxy-server=http://127.0.0.1:9', '--proxy-bypass-list=<-loopback>']);
  expect(bypass('127.0.0.1:4321')).toContain('--proxy-bypass-list=<-loopback>;127.0.0.1:4321');
  expect(bypass('localhost:80')).toContain('--proxy-bypass-list=<-loopback>;localhost:80');
  expect(bypass('[::1]:3000')).toContain('--proxy-bypass-list=<-loopback>;[::1]:3000');
  for (const bad of ['example.com', '169.254.169.254:80', '127.0.0.1:99999', '127.0.0.1:0', '127.0.0.1;evil.test', '*', '', '127.0.0.1:80/x']) {
    expect(() => chromiumFlags('/tmp/p', { allowHost: bad }), bad).toThrow('not a loopback host');
  }
  expect(allowHostOf(new URL('http://localhost/x'))).toBe('localhost:80');
  expect(allowHostOf(new URL('https://[::1]/x'))).toBe('[::1]:443');
});

test('a native Mac keeps the browser sandbox and GPU; Linux drops the sandbox and draws 3D in software; both keep the network fence', () => {
  const mac = chromiumFlags('/tmp/p', {}, 'darwin');
  const linux = chromiumFlags('/tmp/p', {}, 'linux');
  const added = ['--no-sandbox', '--disable-dev-shm-usage', '--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader'];
  expect(linux.filter((flag) => !mac.includes(flag))).toEqual(added);
  expect(mac.filter((flag) => !linux.includes(flag))).toEqual([]);
  expect(linux).toContain('--user-data-dir=/tmp/p');
  expect(mac).toEqual(expect.arrayContaining(['--proxy-server=http://127.0.0.1:9', '--proxy-bypass-list=<-loopback>', '--force-webrtc-ip-handling-policy=disable_non_proxied_udp']));
});

/** Minimal WebSocket double for driving `CdpPage` deterministically without Chromium. */
class FakeCdpSocket extends EventTarget {
  readonly sent: { id: number; method: string; params: CdpParams; sessionId?: string }[] = [];
  readonly #reply: (method: string, params: CdpParams) => CdpParams;
  constructor(reply: (method: string, params: CdpParams) => CdpParams) {
    super();
    this.#reply = reply;
  }
  send(raw: string): void {
    const command = JSON.parse(raw) as { id: number; method: string; params: CdpParams; sessionId?: string };
    this.sent.push(command);
    const result = this.#reply(command.method, command.params);
    queueMicrotask(() => this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify({ id: command.id, result }) })));
  }
  close(): void {
    this.dispatchEvent(new Event('close'));
  }
}

test('CdpPage sets deviceScaleFactor: 2 and caps full-page clip height so physical pixels stay within 16,384', async () => {
  let contentHeight = 15_000;
  const socket = new FakeCdpSocket((method) => {
    if (method === 'Page.getLayoutMetrics') return { cssContentSize: { width: 1280, height: contentHeight } };
    if (method === 'Page.captureScreenshot') return { data: PNG.toString('base64') };
    return {};
  });
  const page = new CdpPage(new CdpClient(socket as unknown as WebSocket), 'S1', async () => undefined);

  await page.setViewport(VIEWPORTS.desktop);
  await page.setViewport(VIEWPORTS.mobile);
  expect(await page.screenshot(true)).toEqual(PNG);
  contentHeight = 2_000;
  expect(await page.screenshot(true)).toEqual(PNG);

  expect(socket.sent.filter((cmd) => cmd.method === 'Emulation.setDeviceMetricsOverride').map((cmd) => cmd.params)).toEqual([
    { ...VIEWPORTS.desktop, deviceScaleFactor: 2 },
    { ...VIEWPORTS.mobile, deviceScaleFactor: 2 },
  ]);
  expect(socket.sent.filter((cmd) => cmd.method === 'Page.captureScreenshot').map((cmd) => cmd.params)).toEqual([
    { format: 'png', captureBeyondViewport: true, clip: { x: 0, y: 0, width: 1280, height: 8_192, scale: 1 } },
    { format: 'png', captureBeyondViewport: true, clip: { x: 0, y: 0, width: 1280, height: 2_000, scale: 1 } },
  ]);
});

test('the runner grants the browser a host only for URL targets, never for project HTML', async () => {
  const html = driverFor(fakePage().page);
  await runVisualQa({ target: 'designs/Board View.html', root, outDir: out }, html);
  expect(html.open).toHaveBeenCalledWith(expect.anything(), {});
  const url = driverFor(fakePage().page);
  await runVisualQa({ target: 'http://127.0.0.1:4321/board', root, outDir: out }, url);
  expect(url.open).toHaveBeenCalledWith(expect.anything(), { allowHost: '127.0.0.1:4321' });
});

test('a missing browser is a typed browser_unavailable result, not a throw', async () => {
  const result = await runVisualQa(
    { target: 'designs/Board View.html', root, outDir: out },
    cdpBrowserDriver(() => ({ path: null, reason: 'No Chromium is installed' })),
  );
  expect(result).toEqual({ ok: false, error: 'browser_unavailable', detail: 'No Chromium is installed' });
});

test('static HTML is set as document content and captured per viewport x tint with tagged, validated findings', async () => {
  const { page, calls, loads, close } = fakePage();
  const result = await runVisualQa({
    target: 'designs/Board View.html', root, outDir: out, tints: ['light', 'dark'], tintAttr: 'data-theme',
  }, driverFor(page));

  expect(loads).toEqual([{ kind: 'html', html: '<main>board</main>' }]);
  expect(calls).toEqual([
    'viewport 1280', 'wait', 'tint light', 'tint dark', 'viewport 390', 'tint light', 'tint dark',
  ]);
  const names = ['desktop-light', 'desktop-dark', 'mobile-light', 'mobile-dark'].map((n) => join(out, `board-view-${n}.png`));
  expect(result).toEqual({
    ok: true,
    captures: [
      { viewport: 'desktop', tint: 'light', file: names[0] }, { viewport: 'desktop', tint: 'dark', file: names[1] },
      { viewport: 'mobile', tint: 'light', file: names[2] }, { viewport: 'mobile', tint: 'dark', file: names[3] },
    ],
    issues: [
      ...['desktop', 'mobile'].flatMap((viewport) => ['light', 'dark'].map((tint) => ({
        kind: 'horizontal_overflow', viewport, tint, selector: 'div.wide', detail: 'extends 40px',
      }))),
      { kind: 'console_error', viewport: null, tint: null, selector: '', detail: 'boom' },
    ],
  });
  expect(names.every((file) => readFileSync(file).equals(PNG))).toBe(true);
  expect(close).toHaveBeenCalledOnce();
});

test('a loopback URL is navigated to and named by host and path; no tints means one untinted capture each', async () => {
  const { page, loads } = fakePage();
  const result = await runVisualQa({ target: 'http://[::1]:5173/board', root, outDir: out, viewports: ['mobile'] }, driverFor(page));
  expect(loads).toEqual([{ kind: 'url', url: 'http://[::1]:5173/board' }]);
  expect(result.ok && result.captures).toEqual([{ viewport: 'mobile', tint: null, file: join(out, '1-board-mobile.png') }]);
});

test('SSRF, file://, credentials, traversal, symlink escapes, non-HTML and > 12 captures are refused before any browser starts', async () => {
  const outside = mkdtempSync(join(tmpdir(), 'relay-vqa-outside-'));
  writeFileSync(join(outside, 'secret.html'), 'secret');
  symlinkSync(join(outside, 'secret.html'), join(root, 'designs', 'link.html'));
  writeFileSync(join(root, 'notes.txt'), 'x');
  const driver = driverFor(fakePage().page);
  const refused = async (overrides: Partial<Parameters<typeof runVisualQa>[0]>) => {
    const result = await runVisualQa({ target: 'designs/Board View.html', root, outDir: out, ...overrides }, driver);
    return result.ok ? 'captured' : `${result.error}: ${result.detail}`;
  };
  try {
    expect(await refused({ target: 'http://169.254.169.254/latest' })).toMatch(/^invalid_request: Only loopback/);
    expect(await refused({ target: 'http://localhost.evil.com/' })).toMatch(/^invalid_request: Only loopback/);
    expect(await refused({ target: 'file:///etc/passwd' })).toMatch(/^invalid_request: Only http\(s\) URLs/);
    expect(await refused({ target: 'http://user:pw@127.0.0.1:3000/' })).toMatch(/credentials/);
    expect(await refused({ target: `../${outside.split('/').pop()}/secret.html` })).toMatch(/outside the project|does not exist/);
    expect(await refused({ target: join(outside, 'secret.html') })).toMatch(/outside the project/);
    expect(await refused({ target: 'designs/link.html' })).toMatch(/outside the project/);
    expect(await refused({ target: 'notes.txt' })).toMatch(/not an \.html file/);
    expect(await refused({ tints: Array.from({ length: 7 }, (_, i) => `t${i}`) })).toMatch(/14 captures asked for; at most 12/);
    expect(await refused({ tints: ['../x'] })).toMatch(/Tints are/);
    expect(driver.open).not.toHaveBeenCalled();
  } finally {
    rmSync(outside, { recursive: true, force: true });
  }
});

test('the page is always closed: on a failing step and on abort while a step hangs', async () => {
  const failing = fakePage({ screenshot: async () => { throw new Error('GPU lost'); } });
  const failed = await runVisualQa({ target: 'designs/Board View.html', root, outDir: out }, driverFor(failing.page));
  expect(failed).toEqual({ ok: false, error: 'capture_failed', detail: 'GPU lost' });
  expect(failing.close).toHaveBeenCalledOnce();

  const controller = new AbortController();
  const hanging = fakePage({ load: () => { controller.abort(new Error('owner stopped it')); return new Promise(() => undefined); } });
  const aborted = await runVisualQa(
    { target: 'designs/Board View.html', root, outDir: out, signal: controller.signal }, driverFor(hanging.page),
  );
  expect(aborted).toEqual({ ok: false, error: 'capture_failed', detail: 'Visual QA stopped: owner stopped it' });
  expect(hanging.close).toHaveBeenCalledOnce();
});

test('runs are serialised one browser at a time, FIFO', async () => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  const order: string[] = [];
  const first = fakePage({ load: () => gate, close: async () => void order.push('close first') });
  const second = fakePage();
  const firstDriver: BrowserDriver = { open: async () => (order.push('open first'), first.page) };
  const secondDriver: BrowserDriver = { open: async () => (order.push('open second'), second.page) };
  const request = { target: 'designs/Board View.html', root, outDir: out, viewports: ['desktop'] as const };

  const runs = [runVisualQa(request, firstDriver), runVisualQa(request, secondDriver)];
  await vi.waitFor(() => expect(order).toEqual(['open first']));
  release();
  await Promise.all(runs);
  expect(order).toEqual(['open first', 'close first', 'open second']);
});

test('a queued run starts its timeout at its own turn; an abort while queued exits at once and frees the queue for the next run', async () => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  const timeout = vi.spyOn(AbortSignal, 'timeout');
  const order: string[] = [];
  const driver = (name: string, page: BrowserPage): BrowserDriver => ({ open: async () => (order.push(`open ${name}`), page) });
  const request = { target: 'designs/Board View.html', root, outDir: out, viewports: ['desktop'] as const, timeoutMs: 7_000 };
  try {
    const first = runVisualQa(request, driver('first', fakePage({ load: () => gate }).page));
    await vi.waitFor(() => expect(order).toEqual(['open first']));
    expect(timeout.mock.calls).toEqual([[7_000]]);

    const controller = new AbortController();
    const aborted = runVisualQa({ ...request, signal: controller.signal }, driver('aborted', fakePage().page));
    const patient = runVisualQa(request, driver('patient', fakePage().page));
    await vi.waitFor(() => expect(order).toEqual(['open first']));
    expect(timeout.mock.calls).toEqual([[7_000]]);

    controller.abort(new Error('owner stopped it'));
    expect(await aborted).toEqual({ ok: false, error: 'capture_failed', detail: 'Visual QA stopped: owner stopped it' });
    expect(order).toEqual(['open first']);

    release();
    expect((await Promise.all([first, patient])).every((result) => result.ok)).toBe(true);
    expect(order).toEqual(['open first', 'open patient']);
    expect(timeout.mock.calls).toEqual([[7_000], [7_000]]);
  } finally {
    timeout.mockRestore();
  }
});

/** Concurrent Visual QA runs can create profiles in the system temp directory during the test. */
function isolateProfiles() {
  vi.stubEnv(process.platform === 'win32' ? 'TEMP' : 'TMPDIR', root);
  return () => readdirSync(root).filter((name) => name.startsWith('relay-visual-qa-'));
}

/** Whether `pid` has gone, or is only a zombie left for its new parent to reap. */
function goneOrZombie(pid: number): boolean {
  try {
    // `ps` is on Linux and macOS alike, and exits non-zero once there is no such process
    return execFileSync('ps', ['-o', 'stat=', '-p', String(pid)], { encoding: 'utf8' }).trim().startsWith('Z');
  } catch {
    return true;
  }
}

test.skipIf(process.platform === 'win32')('a browser that fails after starting has its whole process group and profile removed', async () => {
  const pids = join(root, 'pids');
  const fake = join(root, 'fake-chromium');
  // starts a grandchild, then announces a DevTools address nothing listens on, so the connection fails
  writeFileSync(fake, `#!/bin/sh\nsleep 30 &\necho "$$ $!" > '${pids}'\necho "DevTools listening on ws://127.0.0.1:9/devtools/browser/x" >&2\nwait\n`, { mode: 0o755 });
  const remainingProfiles = isolateProfiles();
  const result = await runVisualQa(
    { target: 'designs/Board View.html', root, outDir: out }, cdpBrowserDriver(() => ({ path: fake, reason: 'test' })),
  );
  expect(result.ok ? 'captured' : result.error).toBe('capture_failed');
  const [shell, grandchild] = readFileSync(pids, 'utf8').trim().split(' ').map(Number);
  await vi.waitFor(() => expect([shell, grandchild].every((pid) => goneOrZombie(pid!))).toBe(true));
  expect(remainingProfiles()).toEqual([]);
});

test.skipIf(!findChromiumBinary().path)('real Chromium: detects mobile overflow and captures a clean page at 2x on desktop and mobile', async () => {
  // without a viewport meta tag mobile Chromium lays the page out 980px wide (as phones do), so nothing would overflow
  writeFileSync(join(root, 'designs', 'wide.html'), '<meta name="viewport" content="width=device-width"><body style="margin:0"><div class="wide" style="width:600px;height:20px"></div>'
    + '<div class="scroller" style="overflow-x:auto"><div style="width:2000px;height:10px"></div></div></body>');
  writeFileSync(join(root, 'designs', 'clean.html'), '<body><main style="max-width:100%"><h1>Hello</h1></main></body>');
  const remainingProfiles = isolateProfiles();

  const wide = await runVisualQa({ target: 'designs/wide.html', root, outDir: out, viewports: ['mobile'] });
  expect(wide.ok ? wide.issues.map(({ kind, selector }) => [kind, selector]) : wide).toEqual([['horizontal_overflow', 'body > div.wide']]);
  const clean = await runVisualQa({ target: 'designs/clean.html', root, outDir: out, tints: ['dark'] });
  if (!clean.ok) throw new Error(clean.detail);
  expect(clean.issues).toEqual([]);
  expect(clean.captures).toHaveLength(2);
  for (const { file, viewport } of clean.captures) {
    const png = readFileSync(file);
    expect(png.subarray(0, 8)).toEqual(PNG);
    // PNG IHDR stores the physical pixel width at byte 16.
    expect(png.readUInt32BE(16)).toBe(2 * VIEWPORTS[viewport].width);
  }
  expect(remainingProfiles()).toEqual([]);
}, 60_000);

test.skipIf(!findChromiumBinary().path)('real Chromium: reduced motion is emulated and finite animations are finished before the audit, infinite ones are left running', async () => {
  // each rule only produces a 2000px-wide (overflowing) box once its condition holds, so the audit finding is the proof
  const fade = '@keyframes fade{from{opacity:0;width:100px}to{opacity:1;width:2000px}}';
  writeFileSync(join(root, 'designs', 'settled.html'), '<style>body{margin:0}div{height:10px}' + fade
    + '.fade{animation:fade 30s forwards}.loop{width:100px;animation:fade 30s infinite}'
    + '@media (prefers-reduced-motion: reduce){.calm{width:2000px}}</style>'
    + '<div class="fade"></div><div class="loop"></div><div class="calm"></div>');

  const result = await runVisualQa({ target: 'designs/settled.html', root, outDir: out, viewports: ['desktop'] });
  const found = result.ok ? result.issues.map(({ kind, selector }) => [kind, selector]) : result;
  expect(found).toEqual([['horizontal_overflow', 'body > div.fade'], ['horizontal_overflow', 'body > div.calm']]);
}, 60_000);

test.skipIf(!findChromiumBinary().path)('real Chromium: flags rigid 100vh fixed overlays on mobile only, and no safe pattern', async () => {
  const head = '<meta name="viewport" content="width=device-width"><style>body{margin:0}div{position:fixed;left:0;width:200px}';
  writeFileSync(join(root, 'designs', 'rigid.html'), head + '.drawer{top:0;height:100vh}.nested{@media (max-width:500px){min-height:100vh}}'
    + '.par{& .kid{top:0;height:100vh}}.x\\&y{& .esc{top:0;height:100vh}}.min-dvh{height:100dvh;min-height:100vh}.min-inset{inset:0;min-height:100vh}</style>'
    + '<div class="drawer"></div><div class="nested"></div><div class="inline" style="top:0;bottom:0;height:100vh"></div>'
    + '<main class="par"><div class="kid"></div></main><main class="x&amp;y"><div class="esc"></div></main><div class="min-dvh"></div><div class="min-inset"></div>');
  writeFileSync(join(root, 'designs', 'safe.html'), head
    + '.fallback{height:100vh;height:100dvh}.layered{height:100vh}@supports (height:100dvh){.layered{height:100dvh}}'
    + '.inset{inset:0}.anchored{top:0;bottom:0}.wide{top:0;bottom:0}@media (min-width:768px){.wide{height:100vh}}'
    + '.reset{height:100vh}.reset.sheet{height:auto;top:0;bottom:0}.percent{top:0;height:100vh}@media (max-width:500px){.percent{height:100%}}'
    + '.forced{height:100vh}.forced.fix{inset:0;height:auto!important}.other{&[data-state=open]{height:100vh}}'
    + '.unset{inset:0;min-height:100vh}.unset.min{min-height:0}.page{position:static;min-height:100vh}</style>'
    + '<main class="page"><div class="fallback"></div><div class="layered"></div><div class="inset"></div>'
    + '<div class="anchored"></div><div class="wide"></div>'
    + '<div class="reset sheet"></div><div class="percent"></div><div class="unset min"></div><div class="forced fix"></div><div class="inset" data-state="open"></div></main>');

  const rigid = await runVisualQa({ target: 'designs/rigid.html', root, outDir: out });
  expect(rigid.ok ? rigid.issues.map(({ kind, viewport, selector }) => [kind, viewport, selector]) : rigid).toEqual(
    ['div.drawer', 'div.nested', 'div.inline', 'main.par > div.kid', 'main.x\\&y > div.esc', 'div.min-dvh', 'div.min-inset']
      .map((name) => ['fixed_vh_overlay', 'mobile', `body > ${name}`]),
  );
  const safe = await runVisualQa({ target: 'designs/safe.html', root, outDir: out, viewports: ['mobile'] });
  expect(safe.ok ? safe.issues : safe).toEqual([]);
}, 60_000);

test.skipIf(!findChromiumBinary().path)('real Chromium: a WebGL context draws and its pixels read back', async () => {
  const page = await cdpBrowserDriver().open(AbortSignal.timeout(30_000));
  if ('unavailable' in page) throw new Error(page.unavailable);
  try {
    await page.load({ kind: 'html', html: '<canvas width="4" height="4"></canvas>' });
    const pixel = await page.evaluate(`(() => {
      const gl = document.querySelector('canvas').getContext('webgl');
      if (!gl) return null;
      gl.clearColor(1, 0, 0, 1);
      gl.clear(gl.COLOR_BUFFER_BIT);
      const out = new Uint8Array(4);
      gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, out);
      return Array.from(out);
    })()`);
    expect(pixel).toEqual([255, 0, 0, 255]);
  } finally {
    await page.close();
  }
}, 60_000);
});
