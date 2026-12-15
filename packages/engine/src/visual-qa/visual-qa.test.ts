// Visual QA: Chromium discovery, request validation (SSRF, traversal, capture cap), the capture loop over a fake
// BrowserDriver, guaranteed teardown, the 1-slot mutex, the CDP client over a fake WebSocket, and (when Chromium is
// installed) one real-browser smoke run.
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { AUDIT_SCRIPT } from './audit-script';
import { CdpClient, allowHostOf, cdpBrowserDriver, chromiumFlags, findChromiumBinary } from './cdp';
import { runVisualQa } from './runner';
import type { BrowserDriver, BrowserPage, PageSource } from './types';

const PNG = Buffer.from('89504e470d0a1a0a', 'hex');
let root: string;
let out: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'relay-vqa-root-'));
  out = join(root, 'records', 'qa');
  mkdirSync(join(root, 'designs'));
  writeFileSync(join(root, 'designs', 'Board View.html'), '<main>board</main>');
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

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

test('the runner grants the browser a host only for URL targets, never for project HTML', async () => {
  const html = driverFor(fakePage().page);
  await runVisualQa({ target: 'designs/Board View.html', root, outDir: out }, html);
  expect(html.open).toHaveBeenCalledWith(expect.anything(), {});
  const url = driverFor(fakePage().page);
  await runVisualQa({ target: 'http://127.0.0.1:4321/board', root, outDir: out }, url);
  expect(url.open).toHaveBeenCalledWith(expect.anything(), { allowHost: '127.0.0.1:4321' });
});

test('findChromiumBinary honours RELAY_CHROMIUM_PATH (blank disables), then CHROME_PATH, then PATH', () => {
  const bin = join(root, 'bin');
  mkdirSync(bin);
  const chromium = join(bin, 'chromium');
  writeFileSync(chromium, '#!/bin/sh\n', { mode: 0o755 });
  writeFileSync(join(bin, 'plain'), '', { mode: 0o644 });

  expect(findChromiumBinary({ RELAY_CHROMIUM_PATH: '  ', CHROME_PATH: chromium, PATH: bin })).toEqual({
    path: null, reason: 'Visual QA is turned off: RELAY_CHROMIUM_PATH is blank',
  });
  expect(findChromiumBinary({ RELAY_CHROMIUM_PATH: join(bin, 'plain') }).path).toBeNull();
  expect(findChromiumBinary({ RELAY_CHROMIUM_PATH: chromium }).path).toBe(chromium);
  expect(findChromiumBinary({ CHROME_PATH: chromium, PATH: '' }).path).toBe(chromium);
  expect(findChromiumBinary({ PATH: bin }).path).toBe(chromium);
});

test('findChromiumBinary on macOS falls back to .app bundles: /Applications before ~/Applications, never on Linux, never over explicit config', () => {
  const chrome = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
  const brave = '/Users/me/Applications/Brave Browser.app/Contents/MacOS/Brave Browser';
  const arc = '/Applications/Arc.app/Contents/MacOS/Arc';
  const lookup = (installed: string[], env: NodeJS.ProcessEnv = { PATH: '' }, platform: NodeJS.Platform = 'darwin') =>
    findChromiumBinary(env, platform, '/Users/me', (path) => installed.includes(path));

  expect(lookup([brave, arc, chrome])).toEqual({ path: chrome, reason: 'found in Applications' });
  expect(lookup([brave]).path).toBe(brave);
  expect(lookup([arc]).path).toBe(arc);
  expect(lookup([chrome], { PATH: '/opt/bin' }).path).toBe(chrome);
  expect(lookup(['/opt/bin/chromium', chrome], { PATH: '/opt/bin' }).path).toBe('/opt/bin/chromium');
  expect(lookup([chrome], { CHROME_PATH: '/x/chrome' }).path).toBeNull();
  expect(lookup([chrome, '/x/chrome'], { CHROME_PATH: '/x/chrome' }).path).toBe('/x/chrome');
  expect(lookup([chrome], { RELAY_CHROMIUM_PATH: '' }).reason).toBe('Visual QA is turned off: RELAY_CHROMIUM_PATH is blank');
  expect(lookup([chrome], { PATH: '' }, 'linux').path).toBeNull();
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

/** The slice of a WebSocket CdpClient uses, driven by hand. */
class FakeSocket extends EventTarget {
  readonly sent: { id: number; method: string; sessionId?: string }[] = [];
  send(data: string) { this.sent.push(JSON.parse(data)); }
  close() { this.dispatchEvent(new Event('close')); }
  emit(message: object) { this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(message) })); }
}

test('CdpClient correlates replies, filters session events, and fails everything in flight on abort', async () => {
  const socket = new FakeSocket();
  const controller = new AbortController();
  const connecting = CdpClient.connect('ws://127.0.0.1:1/devtools', controller.signal, () => socket as unknown as WebSocket);
  socket.dispatchEvent(new Event('open'));
  const client = await connecting;

  const ok = client.send('Page.enable', {}, 'S1');
  const bad = client.send('Page.navigate', { url: 'x' });
  expect(socket.sent.map(({ id, method, sessionId }) => [id, method, sessionId])).toEqual([[1, 'Page.enable', 'S1'], [2, 'Page.navigate', undefined]]);
  socket.emit({ id: 2, error: { message: 'Invalid URL' } });
  socket.emit({ id: 1, result: { done: true } });
  await expect(ok).resolves.toEqual({ done: true });
  await expect(bad).rejects.toThrow('Page.navigate: Invalid URL');

  const loaded = client.waitFor('Page.loadEventFired', 'S1');
  socket.emit({ method: 'Page.loadEventFired', sessionId: 'S2', params: { timestamp: 1 } });
  socket.emit({ method: 'Page.loadEventFired', sessionId: 'S1', params: { timestamp: 2 } });
  await expect(loaded).resolves.toEqual({ timestamp: 2 });

  const pending = client.send('Runtime.evaluate');
  const waiting = client.waitFor('Page.loadEventFired', 'S1');
  controller.abort();
  await expect(pending).rejects.toThrow(/closed/);
  await expect(waiting).rejects.toThrow(/closed/);
  await expect(client.send('Page.enable')).rejects.toThrow(/closed/);
});

/** The temp profiles Chromium runs leave behind (there should be none). */
const profiles = () => new Set(readdirSync(tmpdir()).filter((name) => name.startsWith('relay-visual-qa-')));

/** Whether `pid` has gone, or is only a zombie left for its new parent to reap. */
function goneOrZombie(pid: number): boolean {
  try {
    const text = readFileSync(`/proc/${pid}/stat`, 'utf8');
    return text.slice(text.lastIndexOf(')') + 2).startsWith('Z');
  } catch {
    return true;
  }
}

test.runIf(process.platform === 'linux')('a browser that fails after starting has its whole process group and profile removed', async () => {
  const pids = join(root, 'pids');
  const fake = join(root, 'fake-chromium');
  // starts a grandchild, then announces a DevTools address nothing listens on, so the connection fails
  writeFileSync(fake, `#!/bin/sh\nsleep 30 &\necho "$$ $!" > '${pids}'\necho "DevTools listening on ws://127.0.0.1:9/devtools/browser/x" >&2\nwait\n`, { mode: 0o755 });
  const before = profiles();
  const result = await runVisualQa(
    { target: 'designs/Board View.html', root, outDir: out }, cdpBrowserDriver(() => ({ path: fake, reason: 'test' })),
  );
  expect(result.ok ? 'captured' : result.error).toBe('capture_failed');
  const [shell, grandchild] = readFileSync(pids, 'utf8').trim().split(' ').map(Number);
  await vi.waitFor(() => expect([shell, grandchild].every((pid) => goneOrZombie(pid!))).toBe(true));
  expect([...profiles()].filter((name) => !before.has(name))).toEqual([]);
});

test.skipIf(!findChromiumBinary().path)('real Chromium: a broken mobile layout is found, a clean page is clean', async () => {
  // without a viewport meta tag mobile Chromium lays the page out 980px wide (as phones do), so nothing would overflow
  writeFileSync(join(root, 'designs', 'wide.html'), '<meta name="viewport" content="width=device-width"><body style="margin:0"><div class="wide" style="width:600px;height:20px"></div>'
    + '<div class="scroller" style="overflow-x:auto"><div style="width:2000px;height:10px"></div></div></body>');
  writeFileSync(join(root, 'designs', 'clean.html'), '<body><main style="max-width:100%"><h1>Hello</h1></main></body>');
  const before = profiles();

  const wide = await runVisualQa({ target: 'designs/wide.html', root, outDir: out, viewports: ['mobile'] });
  expect(wide.ok ? wide.issues.map(({ kind, selector }) => [kind, selector]) : wide).toEqual([['horizontal_overflow', 'body > div.wide']]);
  const clean = await runVisualQa({ target: 'designs/clean.html', root, outDir: out, tints: ['dark'] });
  expect(clean.ok ? clean.issues : clean).toEqual([]);
  expect(clean.ok && clean.captures.every(({ file }) => existsSync(file) && readFileSync(file).subarray(0, 8).equals(PNG))).toBe(true);
  expect([...profiles()].filter((name) => !before.has(name))).toEqual([]);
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
