import type { ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { afterEach, expect, test, vi } from 'vitest';
import { CdpClient, type ChromiumLookupOptions, type DevToolsReady, devToolsUrl, findChromiumBinary, isExecutableFile } from '../../src/cdp/index';

// The shared CDP client and Chromium helpers: binary discovery on macOS and Linux, the client over a hand-driven socket
// (replies, per-call timeouts, close hooks) and the DevTools address parser, with injected hosts and fake timers.
afterEach(() => vi.useRealTimers());

const lookup = (installed: string[], env: NodeJS.ProcessEnv, platform: NodeJS.Platform, extra: ChromiumLookupOptions = {}) =>
  findChromiumBinary({ env, platform, home: '/Users/me', isExecutable: (path) => installed.includes(path), ...extra });

test('findChromiumBinary honours RELAY_CHROMIUM_PATH (blank disables), then CHROME_PATH, then PATH', () => {
  const installed = ['/opt/bin/chromium', '/x/chrome'];
  expect(lookup(installed, { RELAY_CHROMIUM_PATH: '  ', CHROME_PATH: '/x/chrome', PATH: '/opt/bin' }, 'linux')).toEqual({
    path: null, reason: 'Visual QA is turned off on this computer',
  });
  expect(lookup(installed, { RELAY_CHROMIUM_PATH: '' }, 'linux', { feature: 'Preview Browser' }).reason)
    .toBe('Preview Browser is turned off on this computer');
  expect(lookup(installed, { RELAY_CHROMIUM_PATH: '/x/plain' }, 'linux').path).toBeNull();
  expect(lookup(installed, { CHROME_PATH: '/x/chrome', PATH: '' }, 'linux').path).toBe('/x/chrome');
  expect(lookup(installed, { PATH: '/opt/bin' }, 'linux')).toEqual({ path: '/opt/bin/chromium', reason: 'found on PATH' });
});

test('findChromiumBinary on macOS falls back to .app bundles: /Applications before ~/Applications, never on Linux, never over explicit config', () => {
  const chrome = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
  const brave = '/Users/me/Applications/Brave Browser.app/Contents/MacOS/Brave Browser';
  const arc = '/Applications/Arc.app/Contents/MacOS/Arc';
  const mac = (installed: string[], env: NodeJS.ProcessEnv = { PATH: '' }, platform: NodeJS.Platform = 'darwin') => lookup(installed, env, platform);

  expect(mac([brave, arc, chrome])).toEqual({ path: chrome, reason: 'found in Applications' });
  expect(mac([brave]).path).toBe(brave);
  expect(mac([chrome], { PATH: '/opt/bin' }).path).toBe(chrome);
  expect(mac(['/opt/bin/chromium', chrome], { PATH: '/opt/bin' }).path).toBe('/opt/bin/chromium');
  expect(mac([chrome], { CHROME_PATH: '/x/chrome' }).path).toBeNull();
  expect(mac([chrome], { PATH: '' }, 'linux').path).toBeNull();
});

test('allowHeadlessShell: false skips chrome-headless-shell on PATH and refuses it when configured, on both OSes', () => {
  const shell = '/opt/bin/chrome-headless-shell';
  const chrome = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
  expect(lookup([shell], { PATH: '/opt/bin' }, 'linux').path).toBe(shell);
  expect(lookup([shell], { PATH: '/opt/bin' }, 'linux', { allowHeadlessShell: false }).path).toBeNull();
  expect(lookup([shell, '/opt/bin/chromium'], { PATH: '/opt/bin' }, 'linux', { allowHeadlessShell: false }).path).toBe('/opt/bin/chromium');
  expect(lookup([shell], { RELAY_CHROMIUM_PATH: shell }, 'linux', { allowHeadlessShell: false }).reason).toMatch(/cannot open a window/);
  expect(lookup([shell, chrome], { PATH: '/opt/bin' }, 'darwin', { allowHeadlessShell: false }).path).toBe(chrome);
});

test('isExecutableFile accepts an executable file and refuses a folder or a missing path', () => {
  expect(isExecutableFile(process.execPath)).toBe(true);
  expect(isExecutableFile('/')).toBe(false);
  expect(isExecutableFile('/no/such/file')).toBe(false);
});

/** The slice of a WebSocket CdpClient uses, driven by hand. */
class FakeSocket extends EventTarget {
  readonly sent: { id: number; method: string; sessionId?: string }[] = [];
  send(data: string) { this.sent.push(JSON.parse(data)); }
  close() { this.dispatchEvent(new Event('close')); }
  emit(message: object) { this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(message) })); }
}

async function connected(controller = new AbortController()) {
  const socket = new FakeSocket();
  const connecting = CdpClient.connect('ws://127.0.0.1:1/devtools', controller.signal, () => socket as unknown as WebSocket);
  socket.dispatchEvent(new Event('open'));
  return { socket, client: await connecting, controller };
}

test('CdpClient correlates replies, filters session events, and fails everything in flight on abort', async () => {
  const { socket, client, controller } = await connected();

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
  expect(socket.sent).toHaveLength(3); // the refused send never reached the socket
});

test('a timed-out send rejects only that call: the socket stays open and later commands still succeed', async () => {
  vi.useFakeTimers();
  const { socket, client } = await connected();
  const closed = vi.fn();
  client.onClose(closed);

  const hung = client.send('Page.captureScreenshot', {}, 'S1', 5_000);
  const settled = expect(hung).rejects.toThrow('Page.captureScreenshot: timed out after 5000ms');
  await vi.advanceTimersByTimeAsync(5_000);
  await settled;
  expect(closed).not.toHaveBeenCalled();

  const next = client.send('Page.enable', {}, 'S1', 5_000);
  socket.emit({ id: 2, result: { ok: 1 } });
  socket.emit({ id: 1, result: { late: true } }); // the hung call's late reply is ignored
  await expect(next).resolves.toEqual({ ok: 1 });
  expect(vi.getTimerCount()).toBe(0);
});

test('onClose fires on socket close, immediately when already closed, and not after unsubscribe', async () => {
  const { socket, client } = await connected();
  const first = vi.fn();
  const skipped = vi.fn();
  client.onClose(first);
  client.onClose(skipped)();
  socket.close();
  expect(first).toHaveBeenCalledWith(expect.objectContaining({ message: 'The browser connection closed' }));
  expect(skipped).not.toHaveBeenCalled();

  const late = vi.fn();
  client.onClose(late);
  expect(late).toHaveBeenCalledOnce();
});

/** A browser process that only has the stderr and lifecycle events devToolsUrl reads. */
function fakeChild() {
  const child = Object.assign(new EventEmitter(), { stderr: new PassThrough() });
  return { child, stderr: child.stderr, asChild: child as unknown as ChildProcess };
}

test('devToolsUrl resolves the printed address, even when it arrives split across chunks, and resumes stderr', async () => {
  const { child, stderr, asChild } = fakeChild();
  const ready: Promise<DevToolsReady> = devToolsUrl(asChild, new AbortController().signal);
  stderr.write('noise\nDevTools listening on ws://127.0.0.1:41');
  stderr.write('234/devtools/browser/abc\n');
  await expect(ready).resolves.toEqual({ ok: true, wsUrl: 'ws://127.0.0.1:41234/devtools/browser/abc' });
  expect(child.listenerCount('exit')).toBe(0);
  expect(stderr.isPaused()).toBe(false);
});

test('devToolsUrl reports exit 0 (handed off) and exit 21 (lock conflict) with the stderr tail, never rejecting', async () => {
  const handoff = fakeChild();
  const silent = devToolsUrl(handoff.asChild, new AbortController().signal);
  handoff.child.emit('exit', 0, null);
  await expect(silent).resolves.toEqual({ ok: false, exitCode: 0, reason: 'Chromium exited before it was ready (code 0)' });

  const locked = fakeChild();
  const conflict = devToolsUrl(locked.asChild, new AbortController().signal);
  locked.stderr.write('The profile appears to be in use\n');
  locked.child.emit('exit', 21, null);
  await expect(conflict).resolves.toEqual({
    ok: false, exitCode: 21, reason: 'Chromium exited before it was ready (code 21): The profile appears to be in use',
  });
});

test('devToolsUrl times out with the stderr tail and an unset exit code; an aborted signal rejects', async () => {
  vi.useFakeTimers();
  const slow = fakeChild();
  const timedOut = devToolsUrl(slow.asChild, new AbortController().signal, 1_000);
  slow.stderr.write('still starting\n');
  await vi.advanceTimersByTimeAsync(1_000);
  await expect(timedOut).resolves.toEqual({ ok: false, exitCode: null, reason: 'Chromium did not start in time: still starting' });

  const controller = new AbortController();
  const aborted = devToolsUrl(fakeChild().asChild, controller.signal);
  controller.abort(new Error('stopped'));
  await expect(aborted).rejects.toThrow('stopped');
});
