import type { ServerLifecycle } from '@relay-v3/contract';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { runInNewContext, Script } from 'node:vm';
import { inflateSync } from 'node:zlib';
import { describe, expect, test } from 'vitest';
import { bundleIsBehind } from '../src/build-version';
import { ThemePreference, type ThemeTarget } from '../src/components/theme-preference';
import { formatCopyLog, type HealthPollResult, initialSplashState, onElapsedTick, onHealthPoll, onWsDropped, type SplashState } from '../src/components/update-splash-state';
import { type AppLocation, homeHref, parseHash, projectHref, prototypeHref, SETTINGS_NAV, settingsCloseHref, settingsOverlayHref, workHref } from '../src/layouts/nav';
import { installPreloadErrorGuard } from '../src/preload-error';
import { TINTS } from '../src/styles/theme';
import { RpcFailure } from '../src/transport/rpc';

describe('build-version', () => {
  test.each([
    ['3.61.0', 'v3.61.0', false],
    ['3.60.0', 'v3.61.0', true],
    ['3.61.0', '3.61.0', false],
    [null, 'v3.61.0', false],
    ['dev', 'v3.61.0', false],
    ['3.61.0', 'latest', false],
    ['3.62.0', 'v3.61.0', true],
  ])('bundle %s against host %s is behind: %s', (bundle, host, behind) => {
    expect(bundleIsBehind(bundle, host)).toBe(behind);
  });
});

describe('preload-error', () => {
  function memoryStorage() {
    const map = new Map<string, string>();
    return {
      map,
      getItem: (key: string) => map.get(key) ?? null,
      setItem: (key: string, value: string) => void map.set(key, value),
    };
  }

  function dispatchPreloadError(target: EventTarget): Event {
    const event = new Event('vite:preloadError', { cancelable: true });
    target.dispatchEvent(event);
    return event;
  }

  test('vite:preloadError reloads once, throttles within the reload window, and recovers after the window elapses', () => {
    const target = new EventTarget();
    const storage = memoryStorage();
    let clock = 100_000;
    let reloads = 0;
    const dispose = installPreloadErrorGuard({ target, storage, now: () => clock, reload: () => void (reloads += 1) });

    // First error: prevents default, stamps sessionStorage, triggers reload.
    const first = dispatchPreloadError(target);
    expect(first.defaultPrevented).toBe(true);
    expect(storage.getItem('relay:preload-reload-at')).toBe('100000');
    expect(reloads).toBe(1);

    // Second error within the 10 s window: neither prevented nor reloaded; stamp stays intact.
    clock = 109_999;
    const throttled = dispatchPreloadError(target);
    expect(throttled.defaultPrevented).toBe(false);
    expect(storage.getItem('relay:preload-reload-at')).toBe('100000');
    expect(reloads).toBe(1);

    // Error once the 10 s window has passed: prevents default, updates stamp, reloads again.
    clock = 110_000;
    const afterWindow = dispatchPreloadError(target);
    expect(afterWindow.defaultPrevented).toBe(true);
    expect(storage.getItem('relay:preload-reload-at')).toBe('110000');
    expect(reloads).toBe(2);

    // Disposing removes the listener.
    dispose();
    clock = 200_000;
    const afterDispose = dispatchPreloadError(target);
    expect(afterDispose.defaultPrevented).toBe(false);
    expect(reloads).toBe(2);
  });

  test('vite:preloadError fails closed without throwing or reloading when storage is blocked or full', () => {
    const cases = [
      () => {
        throw new DOMException('blocked', 'SecurityError');
      },
      {
        getItem: () => {
          throw new DOMException('blocked', 'SecurityError');
        },
        setItem: () => undefined,
      },
      {
        getItem: () => null,
        setItem: () => {
          throw new DOMException('full', 'QuotaExceededError');
        },
      },
    ] as const;

    for (const storage of cases) {
      const target = new EventTarget();
      let reloads = 0;
      const dispose = installPreloadErrorGuard({ target, storage, now: () => 50_000, reload: () => void (reloads += 1) });
      const event = dispatchPreloadError(target);
      expect(event.defaultPrevented).toBe(false);
      expect(reloads).toBe(0);
      dispose();
    }
  });
});

describe('pwa-assets', () => {
  const webDir = resolve(__dirname, '..');

  /** Reads a non-interlaced 8-bit RGBA PNG's header and unfiltered scanlines. */
  function decodeRgbaPng(buf: Buffer): { width: number; height: number; depth: number; colorType: number; pixel: (x: number, y: number) => [number, number, number, number] } {
    expect(buf.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))).toBe(true);
    const width = buf.readUInt32BE(16);
    const height = buf.readUInt32BE(20);
    const depth = buf[24] ?? 0;
    const colorType = buf[25] ?? 0;
    const idat: Buffer[] = [];
    for (let off = 8; off + 12 <= buf.length; ) {
      const len = buf.readUInt32BE(off);
      const type = buf.subarray(off + 4, off + 8).toString('ascii');
      if (type === 'IDAT') idat.push(buf.subarray(off + 8, off + 8 + len));
      off += 12 + len;
      if (type === 'IEND') break;
    }
    const stride = 1 + width * 4;
    const raw = inflateSync(Buffer.concat(idat));
    expect(raw.length).toBe(height * stride);
    const pixel = (x: number, y: number): [number, number, number, number] => {
      const row = y * stride;
      expect(raw[row]).toBe(0);
      const i = row + 1 + x * 4;
      return [raw[i] ?? 0, raw[i + 1] ?? 0, raw[i + 2] ?? 0, raw[i + 3] ?? 0];
    };
    return { width, height, depth, colorType, pixel };
  }

  test('badge-96.png is a transparent 96x96 pure-white Relay mark wired into manifest.json and index.html', () => {
    const png = decodeRgbaPng(readFileSync(resolve(webDir, 'public/icons/badge-96.png')));
    expect(png).toMatchObject({ width: 96, height: 96, depth: 8, colorType: 6 });

    for (const [x, y] of [[0, 0], [95, 0], [0, 95], [95, 95], [48, 48]] as const) {
      expect(png.pixel(x, y)[3]).toBe(0);
    }
    for (const [x, y] of [[48, 13], [78, 65], [18, 65]] as const) {
      expect(png.pixel(x, y)).toEqual([255, 255, 255, 255]);
    }
    let opaque = 0;
    let transparent = 0;
    for (let y = 0; y < 96; y++) {
      for (let x = 0; x < 96; x++) {
        const [r, g, b, a] = png.pixel(x, y);
        if (a === 0) transparent++;
        else {
          expect([r, g, b]).toEqual([255, 255, 255]);
          if (a === 255) opaque++;
        }
      }
    }
    expect(opaque).toBeGreaterThan(500);
    expect(transparent).toBeGreaterThan(5000);

    const manifest = JSON.parse(readFileSync(resolve(webDir, 'public/manifest.json'), 'utf8')) as {
      id?: string;
      icons?: { src: string; sizes: string; type: string; purpose?: string }[];
    };
    expect(manifest.id).toBe('/');
    expect(manifest.icons).toEqual(
      expect.arrayContaining([
        { src: '/icons/icon-192.png', sizes: '192x192', type: 'image/png' },
        { src: '/icons/icon-512.png', sizes: '512x512', type: 'image/png' },
        { src: '/icons/icon-512-maskable.png', sizes: '512x512', type: 'image/png', purpose: 'maskable' },
        { src: '/icons/badge-96.png', sizes: '96x96', type: 'image/png', purpose: 'monochrome' },
      ]),
    );

    const html = readFileSync(resolve(webDir, 'index.html'), 'utf8');
    expect(html).toContain('<link rel="manifest" href="/manifest.json" crossorigin="use-credentials" />');
  });


  /** Runs sw.js against a fake worker scope and returns the options its push handler shows a notification with. */
  function pushOptions(navigator: { userAgent: string; userAgentData?: { platform: string } }, payload: object | null = null): Record<string, unknown> {
    const handlers = new Map<string, (event: unknown) => void>();
    let shown: Record<string, unknown> = {};
    const self = {
      addEventListener: (type: string, handler: (event: unknown) => void) => handlers.set(type, handler),
      registration: { showNotification: (_title: string, options: Record<string, unknown>) => (shown = options) },
    };
    runInNewContext(readFileSync(resolve(webDir, 'public/sw.js'), 'utf8'), { self, navigator });
    handlers.get('push')?.({ data: payload && { json: () => payload }, waitUntil: () => {} });
    return shown;
  }

  test.each([
    ['Android user agent', { userAgent: 'Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Mobile Safari/537.36' }],
    ['Android client hint', { userAgent: 'Mozilla/5.0 (X11; Linux x86_64)', userAgentData: { platform: 'Android' } }],
  ])('a push on an %s shows the badge without a large icon', (_name, navigator) => {
    const options = pushOptions(navigator);
    expect(options).not.toHaveProperty('icon');
    expect(options.badge).toBe('/icons/badge-96.png');
  });

  test.each([
    ['desktop', { userAgent: 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36', userAgentData: { platform: 'Linux' } }],
    ['iOS', { userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1' }],
  ])('a push on %s shows both the icon and the badge', (_name, navigator) => {
    expect(pushOptions(navigator)).toMatchObject({ icon: '/icons/icon-192.png', badge: '/icons/badge-96.png' });
  });

  const ANDROID = { userAgent: 'Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Mobile Safari/537.36' };
  const DESKTOP = { userAgent: 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36' };

  test('a push that names one of Relay\'s icons shows it on Android and desktop; any other value is ignored', () => {
    for (const navigator of [ANDROID, DESKTOP]) {
      expect(pushOptions(navigator, { icon: '/icons/monogram/r-3.png' })).toMatchObject({ icon: '/icons/monogram/r-3.png' });
    }
    for (const icon of ['https://evil.example/icons/a.png', '//evil.example/a.png', '/icons/../api/x.png', '/api/x.png', 7]) {
      expect(pushOptions(ANDROID, { icon })).not.toHaveProperty('icon');
      expect(pushOptions(DESKTOP, { icon })).toMatchObject({ icon: '/icons/icon-192.png' });
    }
  });
});

describe('nav', () => {
  /** A location as plain data: its kind, place, parameters, overlay and canonical spelling. */
  const plain = (location: AppLocation) => ({ ...location, params: location.params.toString() });
  /** The hash a location is replaced by, if it is not already the one true spelling. */
  const canonical = (hash: string): string | undefined => (parseHash(hash) as { canonical?: string }).canonical;

  test('canonical hashes parse to their place with no canonical rewrite', () => {
    expect(plain(parseHash('#/home'))).toEqual({ kind: 'home', params: '', settings: null });
    expect(plain(parseHash('#/home?add=1'))).toEqual({ kind: 'home', params: 'add=1', settings: null });
    expect(plain(parseHash('#/p/p1/work?tab=board'))).toEqual({ kind: 'project', projectId: 'p1', screen: 'work', params: 'tab=board', settings: null });
    expect(plain(parseHash('#/p/a%2Fb/documents'))).toEqual({ kind: 'project', projectId: 'a/b', screen: 'documents', params: '', settings: null });
  });

  test('prototype-links-and-redirects: old Work prototype links open the Prototypes page, keeping what they named', () => {
    expect(prototypeHref('p1')).toBe('#/p/p1/prototypes');
    expect(prototypeHref('p1', 'c1', { at: '23' })).toBe('#/p/p1/prototypes?prototype=c1&at=23');
    expect(canonical('#/p/p1/work?view=worktrees')).toBe('#/p/p1/prototypes');
    expect(canonical('#/p/p1/work?view=worktrees&worktree=c1&at=23')).toBe('#/p/p1/prototypes?at=23&prototype=c1');
    expect(canonical('#/p/p1/work?worktree=c1&settings=server')).toBe('#/p/p1/prototypes?prototype=c1&settings=server');
    expect(plain(parseHash('#/work?view=worktrees&worktree=c1'))).toEqual({ kind: 'legacyProject', screen: 'prototypes', params: 'prototype=c1', settings: null });
    expect(canonical('#/p/p1/work?view=quick')).toBeUndefined();
  });

  test('?settings=<section>[.<tab>] is an overlay on the page, which never sees it among its own parameters', () => {
    expect(plain(parseHash('#/home?settings=server'))).toEqual({ kind: 'home', params: '', settings: { section: 'server', tab: null } });
    expect(plain(parseHash('#/p/p1/lead?chat=c1&settings=server.updates'))).toEqual({ kind: 'project', projectId: 'p1', screen: 'lead', params: 'chat=c1', settings: { section: 'server', tab: 'updates' } });
    expect(plain(parseHash('#/p/p1/work?tab=board&settings=subscriptions.usage'))).toEqual({ kind: 'project', projectId: 'p1', screen: 'work', params: 'tab=board', settings: { section: 'subscriptions', tab: 'usage' } });
    expect(['#/home?settings=server', '#/p/p1/work?tab=board&settings=subscriptions.usage', '#/home?settings=general.rules'].map(canonical)).toEqual([undefined, undefined, undefined]);
    // an empty, default, unknown or aliased overlay is spelled once, canonically
    expect(plain(parseHash('#/home?settings='))).toMatchObject({ settings: null });
    expect(['#/home?settings=', '#/home?settings=server.host', '#/home?settings=server.workers', '#/home?settings=server.bogus', '#/home?settings=workflows.anything', '#/home?settings=nope'].map(canonical)).toEqual(
      ['#/home', '#/home?settings=workers', '#/home?settings=workers', '#/home?settings=server', '#/home?settings=workflows', '#/home?settings=general'],
    );
    expect(['connections', 'connections.registries', 'connections.tools', 'connections.bogus'].map((name) => canonical(`#/home?settings=${name}`))).toEqual(
      ['#/home?settings=subscriptions.registries', '#/home?settings=subscriptions.registries', '#/home?settings=subscriptions.tools', '#/home?settings=subscriptions.registries'],
    );
    expect(['integrations', 'agents', 'system-settings', 'constructor'].map((name) => canonical(`#/home?settings=${name}`))).toEqual(
      ['#/home?settings=subscriptions.registries', '#/home?settings=workflows', '#/home?settings=general', '#/home?settings=general'],
    );
    expect(plain(parseHash('#/work?settings=server'))).toEqual({ kind: 'legacyProject', screen: 'work', params: '', settings: { section: 'server', tab: null } });
  });

  test('aliases and partial hashes resolve to their place and name the canonical hash to replace them with', () => {
    expect(['', '#/', '#/nowhere', '#/home/extra', '#/p'].map(canonical)).toEqual(Array(5).fill('#/home'));
    expect(canonical('#/p/p1')).toBe('#/p/p1/lead');
    expect(canonical('#/p/p1/')).toBe('#/p/p1/lead');
    expect(canonical('#/p/p1/knowledge')).toBe('#/p/p1/documents');
    expect(canonical('#/p/p1/project-settings')).toBe('#/p/p1/settings');
    expect(canonical('#/p/p1/work?tab=releases&x=1')).toBe('#/p/p1/releases?x=1');
    expect(canonical('#/p/p1/inbox?tab=done')).toBe('#/p/p1/lead?panel=inbox');
    expect(SETTINGS_NAV.map((item) => item.label)).toEqual(['General', 'Accounts & Connections', 'Workers', 'Workflows', 'Server & Updates']);
  });

  test('every old settings route is replaced by the overlay on the project it came from (Lead), else Home', () => {
    expect(
      [
        '#/settings', '#/settings?from=p1', '#/settings/server', '#/settings/server?from=p1', '#/settings/nope?from=p1',
        '#/settings/subscriptions?tab=usage', '#/settings/subscriptions?from=p1&tab=usage', '#/subscriptions', '#/subscriptions?tab=usage',
        '#/integrations', '#/settings/integrations?from=p1', '#/connections', '#/settings/connections?tab=tools', '#/settings/server?tab=workers', '#/workflows', '#/agents', '#/settings/agents?from=p1', '#/system-settings',
      ].map(canonical),
    ).toEqual([
      '#/home?settings=general', '#/p/p1/lead?settings=general', '#/home?settings=server', '#/p/p1/lead?settings=server', '#/p/p1/lead?settings=general',
      '#/home?settings=subscriptions.usage', '#/p/p1/lead?settings=subscriptions.usage', '#/home?settings=subscriptions', '#/home?settings=subscriptions.usage',
      '#/home?settings=subscriptions.registries', '#/p/p1/lead?settings=subscriptions.registries', '#/home?settings=subscriptions.registries', '#/home?settings=subscriptions.tools', '#/home?settings=workers', '#/home?settings=workflows', '#/home?settings=workflows', '#/p/p1/lead?settings=workflows', '#/home?settings=general',
    ]);
  });

  test('old project-less pages parse as legacy, their alias resolved and their parameters kept', () => {
    expect(plain(parseHash('#/lead'))).toEqual({ kind: 'legacyProject', screen: 'lead', params: '', settings: null });
    expect(plain(parseHash('#/knowledge'))).toEqual({ kind: 'legacyProject', screen: 'documents', params: '', settings: null });
    expect(plain(parseHash('#/project-settings'))).toEqual({ kind: 'legacyProject', screen: 'settings', params: '', settings: null });
    expect(plain(parseHash('#/work?tab=releases'))).toEqual({ kind: 'legacyProject', screen: 'releases', params: '', settings: null });
    expect(plain(parseHash('#/work?tab=roadmap&hl=s1'))).toEqual({ kind: 'legacyProject', screen: 'work', params: 'tab=roadmap&hl=s1', settings: null });
  });

  test('links spell canonical hashes; settings open and close over the page the owner is on, keeping its parameters', () => {
    expect(homeHref()).toBe('#/home');
    expect(homeHref({ add: '1', skip: undefined })).toBe('#/home?add=1');
    expect(projectHref('a/b', 'work', { tab: 'board' })).toBe('#/p/a%2Fb/work?tab=board');
    const lead = parseHash('#/p/p1/lead?chat=c1');
    const open = parseHash('#/p/p1/work?tab=board&settings=server.updates');
    expect(settingsOverlayHref(lead, 'server')).toBe('#/p/p1/lead?chat=c1&settings=server');
    expect(settingsOverlayHref(lead, 'server', 'updates')).toBe('#/p/p1/lead?chat=c1&settings=server.updates');
    expect(settingsOverlayHref(open, 'subscriptions', 'accounts')).toBe('#/p/p1/work?tab=board&settings=subscriptions');
    expect(settingsOverlayHref(open, 'workflows', 'usage')).toBe('#/p/p1/work?tab=board&settings=workflows');
    expect(settingsOverlayHref(parseHash('#/home?add=1'), 'general')).toBe('#/home?add=1&settings=general');
    expect(settingsOverlayHref(parseHash('#/work'), 'general')).toBe('#/home?settings=general');
    expect(settingsCloseHref(open)).toBe('#/p/p1/work?tab=board');
    expect(settingsCloseHref(parseHash('#/home?settings=server'))).toBe('#/home');
    const href = workHref({ sliceIds: [], milestoneIds: ['m1' as never] }, 'p1');
    expect(href).toBe('#/p/p1/work?tab=roadmap&milestone=m1&hlm=m1');
    expect(plain(parseHash(href))).toMatchObject({ kind: 'project', projectId: 'p1', screen: 'work' });
    for (const each of [homeHref({ add: '1' }), projectHref('p1', 'lead'), settingsOverlayHref(lead, 'server', 'updates'), settingsCloseHref(open)]) expect(parseHash(each)).not.toHaveProperty('canonical');
  });
});

describe('theme-preference', () => {
  /** A theme on a fake root, storage and server: each RPC waits until the test answers it with `answer(index, ...)`. */
  function preference() {
    const root = { dataset: {} } as unknown as HTMLElement;
    const kept = new Map<string, string>();
    const calls: [string, unknown][] = [];
    const replies: { resolve(value: unknown): void; reject(error: Error): void }[] = [];
    const call = (name: string, input: unknown) => (calls.push([name, input]), new Promise((resolve, reject) => replies.push({ resolve, reject })));
    const storage = { getItem: (key: string) => kept.get(key) ?? null, setItem: (key: string, value: string) => void kept.set(key, value) };
    const theme = new ThemePreference({ root, storage, rpc: { call } as unknown as ThemeTarget['rpc'] });
    const shown = () => ({ store: theme.theme.get(), html: { ...root.dataset }, kept: JSON.parse(kept.get('relay.theme') ?? '{}') as unknown });
    return { theme, calls, replies, shown };
  }

  const everywhere = (theme: object) => ({ store: theme, html: theme, kept: theme });

  test('a chosen tint shows at once and is saved; a failed save rolls back to the last confirmed theme', async () => {
    const { theme, calls, replies, shown } = preference();
    expect(shown().html).toEqual({ tint: 'original', accent: 'violet' });

    const pitch = theme.choose({ tint: 'pitch', accent: 'violet' });
    replies[0]?.resolve({ ok: true });
    await pitch;
    expect(calls).toEqual([['global.settings.set', { changes: { theme: 'pitch' } }]]);

    // Only the part that changed is sent.
    const amber = theme.choose({ tint: 'pitch', accent: 'amber' });
    expect(calls[1]).toEqual(['global.settings.set', { changes: { accent: 'amber' } }]);
    replies[1]?.resolve({ ok: true });
    await amber;
    const violet = theme.choose({ tint: 'pitch', accent: 'violet' });
    replies[2]?.resolve({ ok: true });
    await violet;

    // Two choices in flight: an earlier failure leaves the later choice showing, and the latest failure puts back the
    // theme the server last confirmed.
    const ash = theme.choose({ tint: 'ash', accent: 'violet' });
    const original = theme.choose({ tint: 'original', accent: 'violet' });
    expect(shown()).toEqual(everywhere({ tint: 'original', accent: 'violet' }));
    expect(calls[4]).toEqual(['global.settings.set', { changes: { theme: 'original' } }]);
    replies[3]?.reject(new RpcFailure('failed', 'disk full'));
    await expect(ash).rejects.toThrow('disk full');
    expect(shown().store).toEqual({ tint: 'original', accent: 'violet' });
    replies[4]?.reject(new RpcFailure('failed', 'disk full'));
    await expect(original).rejects.toThrow('disk full');
    expect(shown()).toEqual(everywhere({ tint: 'pitch', accent: 'violet' }));
  });

  test('overlapping tint and highlight saves settle each axis on its own', async () => {
    // The tint fails while the highlight is saved: only the tint goes back.
    const first = preference();
    const pitch = first.theme.choose({ tint: 'pitch', accent: 'violet' });
    const rose = first.theme.choose({ tint: 'pitch', accent: 'rose' });
    expect(first.calls[1]).toEqual(['global.settings.set', { changes: { accent: 'rose' } }]);
    first.replies[0]?.reject(new RpcFailure('failed', 'disk full'));
    await expect(pitch).rejects.toThrow('disk full');
    first.replies[1]?.resolve({ ok: true });
    await rose;
    expect(first.shown()).toEqual(everywhere({ tint: 'original', accent: 'rose' }));

    // The highlight fails first, then the tint is saved: the saved tint stays shown.
    const second = preference();
    const slate = second.theme.choose({ tint: 'slate', accent: 'violet' });
    const amber = second.theme.choose({ tint: 'slate', accent: 'amber' });
    second.replies[1]?.reject(new RpcFailure('failed', 'disk full'));
    await expect(amber).rejects.toThrow('disk full');
    second.replies[0]?.resolve({ ok: true });
    await slate;
    expect(second.shown()).toEqual(everywhere({ tint: 'slate', accent: 'violet' }));

    // A tint confirmed before the server's settings arrive still lets the server's highlight load.
    const third = preference();
    const loading = third.theme.loadFromServer();
    const pine = third.theme.choose({ tint: 'pine', accent: 'violet' });
    third.replies[1]?.resolve({ ok: true });
    await pine;
    third.replies[0]?.resolve({ settings: { theme: 'pitch', accent: 'sky' } });
    await loading;
    expect(third.shown()).toEqual(everywhere({ tint: 'pine', accent: 'sky' }));
  });

  test("the server's saved tint replaces this device's after mount, a late reply never overrides a choice, but is what that choice's failed save rolls back to", async () => {
    const fresh = preference();
    const loading = fresh.theme.loadFromServer();
    fresh.replies[0]?.resolve({ settings: { theme: 'pitch', accent: 'rose' } });
    await loading;
    expect(fresh.shown()).toEqual(everywhere({ tint: 'pitch', accent: 'rose' }));

    const racing = preference();
    const slow = racing.theme.loadFromServer();
    const ash = racing.theme.choose({ tint: 'ash', accent: 'violet' });
    racing.replies[0]?.resolve({ settings: { theme: 'pitch', accent: 'rose' } });
    await slow;
    // The chosen tint stays; the untouched highlight takes the server's value.
    expect(racing.shown().store).toEqual({ tint: 'ash', accent: 'rose' });

    // That choice then fails to save: what the server answered comes back, not what this device remembered.
    racing.replies[1]?.reject(new RpcFailure('failed', 'disk full'));
    await expect(ash).rejects.toThrow('disk full');
    expect(racing.shown()).toEqual(everywhere({ tint: 'pitch', accent: 'rose' }));
  });

  test('a device entry naming an unknown tint or highlight loads the defaults', () => {
    const root = { dataset: {} } as unknown as HTMLElement;
    const storage = { getItem: () => '{"tint":"neon","accent":"teal"}', setItem: () => undefined };
    const theme = new ThemePreference({ root, storage, rpc: { call: () => new Promise(() => undefined) } as unknown as ThemeTarget['rpc'] });
    expect(theme.theme.get()).toEqual({ tint: 'original', accent: 'violet' });
    expect({ ...root.dataset }).toEqual({ tint: 'original', accent: 'violet' });
  });

  test('pre-paint and first render agree on current and legacy device tints', () => {
    const html = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
    const bootstrap = new Script(html.match(/<script>([\s\S]*?)<\/script>/)?.[1] ?? '');
    const legacy = { graphite: 'ash', espresso: 'ash', carbon: 'pitch', midnight: 'slate', forest: 'pine' };
    for (const [tint, expected] of [...Object.entries(legacy), ...TINTS.map((name) => [name, name] as const)]) {
      const storage = { getItem: () => JSON.stringify({ tint, accent: 'silver' }), setItem: () => undefined };
      const root = { dataset: {} } as unknown as HTMLElement;
      bootstrap.runInNewContext({ localStorage: storage, document: { documentElement: root } });
      expect(root.dataset).toEqual({ tint: expected, accent: 'silver' });
      const theme = new ThemePreference({ root, storage, rpc: { call: () => new Promise(() => undefined) } as unknown as ThemeTarget['rpc'] });
      expect(theme.theme.get()).toEqual({ tint: expected, accent: 'silver' });
    }
  });
});

describe('update-splash-state', () => {
  const UPDATING: ServerLifecycle = { type: 'server.lifecycle', mode: 'updating', fromVersion: '3.12.0', toVersion: '3.13.0', startedAt: 1, fromBootId: 'old-boot-1111' };
  const REFUSED: HealthPollResult = { kind: 'network_error', reason: 'refused' };

  const texts = (state: SplashState) => state.log.map((entry) => entry.text);

  test('the opening lines name the real target version, or "latest" when the updater knew only a digest', () => {
    expect(texts(initialSplashState(UPDATING))).toEqual(['Update requested · v3.12.0 → v3.13.0', 'Pulling & preparing backup…']);
    expect(texts(initialSplashState({ ...UPDATING, toVersion: 'sha256:0123456789abcdef' }))).toEqual([
      'Update requested · v3.12.0 → latest',
      'Pulling & preparing backup…',
      'Target image sha256:0123456789abcdef',
    ]);
  });

  test('each stage is logged once: repeated failed or old-boot polls only move the check count', () => {
    let state = initialSplashState(UPDATING);
    state = onHealthPoll(state, { kind: 'ok', bootId: UPDATING.fromBootId, version: '3.12.0' }, 1_500);
    state = onHealthPoll(state, REFUSED, 3_000);
    state = onHealthPoll(state, { kind: 'http_error', status: 503 }, 4_500);
    for (let at = 6_000; at < 20_000; at += 1_500) state = onHealthPoll(state, REFUSED, at);

    expect(state.checks).toBe(13);
    expect(texts(state)).toEqual([
      'Update requested · v3.12.0 → v3.13.0',
      'Pulling & preparing backup…',
      'Previous server stopped · starting new container…',
      'Waiting for new server to answer…',
    ]);
  });

  test('a dropped socket followed by failed polls does not repeat the stopped line, and the new boot logs one online line', () => {
    let state = onWsDropped(initialSplashState(UPDATING), 2_000);
    state = onHealthPoll(state, REFUSED, 3_500);
    state = onHealthPoll(state, { kind: 'ok', bootId: 'new-boot-2222', version: '3.13.0' }, 5_000);

    expect(state.phase).toBe('done');
    expect(texts(state).slice(2)).toEqual(['Previous server stopped · starting new container…', 'Waiting for new server to answer…', 'v3.13.0 online · reloading…']);
  });

  test('slow escalation logs once however many polls and ticks follow, and a rollback is still detected', () => {
    let state = initialSplashState(UPDATING);
    state = onHealthPoll(state, { kind: 'ok', bootId: UPDATING.fromBootId, version: '3.12.0' }, 61_000);
    state = onElapsedTick(state, 62_000);
    state = onHealthPoll(state, REFUSED, 63_000);
    expect(texts(state).filter((text) => text === 'Taking longer than usual')).toHaveLength(1);

    state = onHealthPoll(state, { kind: 'ok', bootId: 'new-boot-2222', version: '3.12.0' }, 64_000);
    expect(state.phase).toBe('rollback');
    expect(formatCopyLog(state)).toContain('Rollback detected (boot new-boot, still v3.12.0)');
  });
});
