// The Preview Browser: which hosts can have one, its launch, profile locks, reuse, close and crash handling, and the
// capture of the tab that sent an annotation, with a hand-driven fake Chrome (child process + CDP socket) and fake timers.
import { CdpClient } from '@relay-v3/storage/cdp';
import type { ChildProcess, spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { browserAvailability, PreviewBrowserManager } from '../../src/previews/browser';

const URL_A = 'http://127.0.0.1:4200/';
const MAC_CHROME = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const SINGLETONS = ['SingletonLock', 'SingletonSocket', 'SingletonCookie'];
const nonce = (n: number): string => n.toString(16).padStart(32, '0');
const BINDING = '__relayCdpAnnotate';

interface Tab { targetId: string; sessionId: string; url: string }
const tab = (n: number, url = URL_A): Tab => ({ targetId: `t${n}`, sessionId: `s${n}`, url });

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
beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  root = mkdtempSync(join(tmpdir(), 'relay-preview-browser-'));
});
afterEach(() => {
  vi.useRealTimers();
  rmSync(root, { recursive: true, force: true });
});

/** A Preview Browser over a fake Chrome: the children it spawned, the CDP commands it received, and handles to push events. */
function harness({ platform = 'linux', tabs = [tab(1)], plan = [], alive = new Set<number>(), env }: Options = {}) {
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
const flush = (): Promise<unknown> => vi.advanceTimersByTimeAsync(0);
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

// ---- who can have one

test('a Preview Browser is offered only on a macOS or Linux desktop with a Chromium that has a window, and says why not otherwise', () => {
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
});

test('on a host that cannot show one the status says why and open is refused as invalid, with nothing started', async () => {
  const h = harness({ platform: 'linux', env: { DISPLAY: undefined } });
  expect(h.manager.status('p')).toEqual({ state: 'unavailable', reason: 'No desktop display ($DISPLAY and $WAYLAND_DISPLAY are unset)' });
  await expect(h.manager.open('p', URL_A)).rejects.toMatchObject({ code: 'invalid' });
  expect(h.spawned).toEqual([]);
});

// ---- launch, reuse, close

test('open starts Chrome directly with a private profile and the loopback-only debug port, without Relay’s secrets, and follows its tabs', async () => {
  const h = harness();
  expect(h.manager.status('p')).toEqual({ state: 'closed', reason: null });
  await h.manager.open('p', URL_A);
  await flush();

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
});

test('a second open focuses the preview’s tab, or opens one, in the running browser: never a second Chrome and never a reload', async () => {
  const h = harness();
  await h.manager.open('p', URL_A);
  await flush();
  await h.manager.open('p', URL_A);
  expect(h.commands.filter((c) => c.method === 'Target.activateTarget').map((c) => c.params)).toEqual([{ targetId: 't1' }]);
  await h.manager.open('p', 'http://127.0.0.1:4300/');
  expect(h.commands.filter((c) => c.method === 'Target.createTarget').map((c) => c.params)).toEqual([{ url: 'http://127.0.0.1:4300/' }]);
  expect(h.spawned).toHaveLength(1);
  expect(h.commands.some((c) => c.method.startsWith('Page.'))).toBe(false);
});

/** Leaves the profile of `projectId` as an earlier run left it: Chromium's three single-instance marks, the lock naming `target`. */
function plantLocks(profile: string, target: string): void {
  mkdirSync(profile, { recursive: true });
  for (const name of SINGLETONS) symlinkSync(name === 'SingletonLock' ? target : '/tmp/nowhere', join(profile, name));
}

test.each([
  ['another computer', 'otherhost-4242', new Set<number>([4242])],
  ['a dead process', 'myhost-4242', new Set<number>()],
  ['something that is not a lock', 'garbage', new Set<number>()],
])('a stale lock left by %s is cleared before Chrome starts, and nobody is signalled', async (_name, target, alive) => {
  const h = harness({ alive });
  plantLocks(h.profile('p'), target);
  await h.manager.open('p', URL_A);
  expect(h.spawned[0]?.locks).toEqual([false, false, false]);
  expect(h.signals).toEqual([]);
});

test('a browser an earlier Relay left on the profile is ended once (politely, then by force) and the start retried once, never more', async () => {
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
});

test('a Chrome that cannot start fails the open with its own words and leaves the project closed', async () => {
  const h = harness({ plan: ['exit1'] });
  await expect(h.manager.open('p', URL_A)).rejects.toMatchObject({ code: 'failed', message: expect.stringContaining('Missing X server') });
  expect(h.manager.status('p').state).toBe('closed');
  expect(h.changes).toEqual(['p:launching', 'p:closed']);
});

test('closing while Chrome is still starting stops the start and its process', async () => {
  const h = harness({ plan: ['hang'] });
  const opening = h.manager.open('p', URL_A).catch((error: unknown) => error);
  await untilSettled(() => h.spawned.length === 1);
  expect(h.manager.status('p').state).toBe('launching');
  await h.manager.close('p');
  expect(await opening).toBeInstanceOf(Error);
  expect(h.signals).toEqual([[1000, 'SIGKILL']]);
  expect(h.manager.status('p').state).toBe('closed');
});

test.each(['the window is closed', 'Chrome exits'])('when the owner’s side ends (%s) the project is closed and its tabs told', async (how) => {
  const h = harness();
  await h.manager.open('p', URL_A);
  h.changes.length = 0;
  if (how === 'Chrome exits') h.spawned[0]?.child.exit(0);
  else h.state.socket?.close();
  expect(h.manager.status('p').state).toBe('closed');
  expect(h.changes).toEqual(['p:closed']);
  // a closed project can be opened again
  await h.manager.open('p', URL_A);
  expect(h.spawned).toHaveLength(2);
});

test('on macOS the browser closes 250 ms after its last tab, unless one came back; on Linux a closing window ends the process itself', async () => {
  const mac = harness({ platform: 'darwin', tabs: [tab(1), tab(2)] });
  await mac.manager.open('p', URL_A);
  await flush();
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
  const linux = harness({ tabs: [tab(1)] });
  await linux.manager.open('p', URL_A);
  linux.emit('Target.targetDestroyed', { targetId: 't1' });
  await vi.advanceTimersByTimeAsync(1_000);
  expect(linux.commands.some((c) => c.method === 'Browser.close')).toBe(false);
});

test('a close that lands before Chrome is spawned stops the start there: nothing is spawned', async () => {
  const h = harness();
  const opening = h.manager.open('p', URL_A).catch((error: unknown) => error);
  await until(() => h.manager.status('p').state === 'launching');
  await h.manager.close('p');
  expect(await opening).toBeInstanceOf(Error);
  expect(h.spawned).toHaveLength(0);
});

test('after closeAll a launch still queued fails, and no later open starts a browser', async () => {
  const h = harness();
  const queued = h.manager.open('p', URL_A).catch((error: unknown) => error);
  await h.manager.closeAll();
  expect(await queued).toMatchObject({ code: 'invalid' });
  await expect(h.manager.open('q', URL_A)).rejects.toMatchObject({ code: 'invalid' });
  expect(h.spawned).toHaveLength(0);
});

test('close sends Browser.close and keeps the profile; a browser that stays is killed as a group after 3 s; closeAll and repeats close once', async () => {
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
});

// ---- the capture of the tab that sent an annotation

/** A browser open with two tabs on the preview’s route and one on another site. */
async function openWithTabs() {
  const h = harness({ tabs: [tab(1), tab(2), tab(3, 'http://evil.test/')] });
  await h.manager.open('p', URL_A);
  await flush();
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

test('only the tab that called the binding is captured, with a plain PNG and nothing that would disturb Device Mode', async () => {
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
});

test('a nonce serves one capture, an unknown tab, another site’s tab or a malformed nonce serves none, and none of them wait on a screenshot', async () => {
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
});

test('the POST may beat the binding call by up to 500 ms; a tab that never answers costs 5 s and the annotation goes on without a picture', async () => {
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
});

test('a PNG over 2.5 MB is retaken once as a plain JPEG at quality 85; a bad PNG or JPEG gives no picture', async () => {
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
});

test('console, exception and network failures of the page and its cross-origin iframes are captured once each, per tab, to a depth of 4 frames', async () => {
  const h = await openWithTabs();
  const frame = (session: string, depth: number) => ({ sessionId: session, targetInfo: { targetId: `tf${session}`, type: 'iframe', url: `http://other.test/${depth}` } });
  h.emit('Target.attachedToTarget', frame('f1', 1), 's1');
  h.emit('Target.attachedToTarget', frame('f2', 2), 'f1');
  h.emit('Target.attachedToTarget', frame('f3', 3), 'f2');
  h.emit('Target.attachedToTarget', frame('f4', 4), 'f3');
  h.emit('Target.attachedToTarget', frame('f5', 5), 'f4');
  await flush();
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
});

test('a tab’s errors start afresh when it reloads, and at most the newest 20 are kept', async () => {
  const h = await openWithTabs();
  for (let n = 0; n < 25; n++) h.emit('Runtime.consoleAPICalled', { type: 'error', args: [{ type: 'string', value: `e${n}` }] }, 's1');
  press(h, 's1', 1);
  const full = await capture(h, 1);
  expect(full.consoleErrors).toHaveLength(20);
  expect([full.consoleErrors[0], full.consoleErrors.at(-1)]).toEqual(['console: e5', 'console: e24']);

  h.emit('Runtime.executionContextsCleared', {}, 's1');
  press(h, 's1', 2);
  expect(await capture(h, 2)).toMatchObject({ consoleErrors: [], networkErrors: [] });
});
