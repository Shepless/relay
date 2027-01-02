import type { InboxItem, ServerLifecycle } from '@relay-v3/contract';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { runInNewContext } from 'node:vm';
import { describe, expect, test } from 'vitest';
import { ThemePreference, type ThemeTarget } from '../src/components/theme-preference';
import { formatCopyLog, type HealthPollResult, initialSplashState, onElapsedTick, onHealthPoll, onWsDropped, type SplashState } from '../src/components/update-splash-state';
import { inboxHref } from '../src/components/inbox-model';
import { type AppLocation, homeHref, parseHash, projectHref, prototypeHref, SETTINGS_NAV, settingsCloseHref, settingsOverlayHref, workHref } from '../src/layouts/nav';
import { installPreloadErrorGuard } from '../src/preload-error';
import { RpcFailure } from '../src/transport/rpc';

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

  test('a missing chunk reloads once per window, and never when storage cannot record it', () => {
    {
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
    }
    {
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
    }
  });
});

describe('pwa-assets', () => {
  const webDir = resolve(__dirname, '..');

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

  test('old, aliased and partial links recover to the canonical page, keeping what they named', () => {
    {
      expect(['', '#/', '#/nowhere', '#/home/extra', '#/p'].map(canonical)).toEqual(Array(5).fill('#/home'));
      expect(canonical('#/p/p1')).toBe('#/p/p1/lead');
      expect(canonical('#/p/p1/')).toBe('#/p/p1/lead');
      expect(canonical('#/p/p1/knowledge')).toBe('#/p/p1/documents');
      expect(canonical('#/p/p1/project-settings')).toBe('#/p/p1/settings');
      expect(canonical('#/p/p1/work?tab=releases&x=1')).toBe('#/p/p1/releases?x=1');
      expect(canonical('#/p/p1/inbox?tab=done')).toBe('#/p/p1/lead?panel=inbox');
      expect(SETTINGS_NAV.map((item) => item.label)).toEqual(['General', 'Accounts & Connections', 'Workers', 'Workflows', 'Server & Updates']);
    }
    {
      expect(prototypeHref('p1')).toBe('#/p/p1/prototypes');
      expect(prototypeHref('p1', 'c1', { at: '23' })).toBe('#/p/p1/prototypes?prototype=c1&at=23');
      expect(canonical('#/p/p1/work?view=worktrees')).toBe('#/p/p1/prototypes');
      expect(canonical('#/p/p1/work?view=worktrees&worktree=c1&at=23')).toBe('#/p/p1/prototypes?at=23&prototype=c1');
      expect(canonical('#/p/p1/work?worktree=c1&settings=server')).toBe('#/p/p1/prototypes?prototype=c1&settings=server');
      expect(plain(parseHash('#/work?view=worktrees&worktree=c1'))).toEqual({ kind: 'legacyProject', screen: 'prototypes', params: 'prototype=c1', settings: null });
      expect(canonical('#/p/p1/work?view=quick')).toBeUndefined();
    }
    {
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
    }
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

describe('inbox links', () => {
  const NOW = 1_000_000;
  const item = (entityId: string, over: Partial<InboxItem> = {}): InboxItem => ({
    kind: 'completion', entityId, occurrence: '1', title: entityId, subtitle: 'Inbox', occurredAt: NOW - 1000, readAt: null,
    priority: 'low', badge: 'Quick task', canDismiss: true, canSnooze: true, actions: [{ verb: 'open', label: 'Open work' }], alertKey: 'highFailedRun', ...over,
  });

  test('each item opens where it is dealt with', () => {
    const href = (over: Partial<InboxItem>) => inboxHref('p1', item('x', over));
    expect(href({ kind: 'baseline', entityId: 'main', alertKey: 'highBaselineFailed' })).toBe('#/p/p1/work?panel=checks');
    expect(href({ kind: 'question', sessionId: 'c1' as never, sliceId: 's1' as never })).toBe('#/p/p1/lead?chat=c1');
    expect(href({ kind: 'question', sessionId: 'c1' as never, ordinal: 42 })).toBe('#/p/p1/lead?chat=c1&at=42');
    expect(href({ kind: 'chat', sessionId: 'c1' as never, occurrence: '23' })).toBe('#/p/p1/lead?chat=c1&at=23');
    expect(href({ sliceId: 's1' as never })).toBe('#/p/p1/work?slice=s1');
    expect(href({ kind: 'chat', sessionId: 'c1' as never, paired: true, occurrence: '23' })).toBe('#/p/p1/prototypes?prototype=c1&at=23');
    expect(href({ kind: 'question', sessionId: 'c1' as never, paired: true })).toBe('#/p/p1/prototypes?prototype=c1');
    expect(href({ kind: 'release', releaseId: 'r1' })).toBe('#/p/p1/releases?release=r1');
    expect(href({ kind: 'release' })).toBe('#/p/p1/releases');
    expect(href({ kind: 'playbook', runId: 'run1' as never })).toBe('#/p/p1/lead?run=run1');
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

  test('theme saves that race or fail settle on what the server last confirmed', async () => {
    {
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
    }
    {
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
    }
  });
});

describe('update-splash-state', () => {
  const UPDATING: ServerLifecycle = { type: 'server.lifecycle', mode: 'updating', fromVersion: '3.12.0', toVersion: '3.13.0', startedAt: 1, fromBootId: 'old-boot-1111' };
  const REFUSED: HealthPollResult = { kind: 'network_error', reason: 'refused' };

  const texts = (state: SplashState) => state.log.map((entry) => entry.text);

  test('an update ends on the new boot, and a new boot on the old version reads as a rollback', () => {
    {
      let state = onWsDropped(initialSplashState(UPDATING), 2_000);
      state = onHealthPoll(state, REFUSED, 3_500);
      state = onHealthPoll(state, { kind: 'ok', bootId: 'new-boot-2222', version: '3.13.0' }, 5_000);

      expect(state.phase).toBe('done');
      expect(texts(state).slice(2)).toEqual(['Previous server stopped · starting new container…', 'Waiting for new server to answer…', 'v3.13.0 online · reloading…']);
    }
    {
      let state = initialSplashState(UPDATING);
      state = onHealthPoll(state, { kind: 'ok', bootId: UPDATING.fromBootId, version: '3.12.0' }, 61_000);
      state = onElapsedTick(state, 62_000);
      state = onHealthPoll(state, REFUSED, 63_000);
      expect(texts(state).filter((text) => text === 'Taking longer than usual')).toHaveLength(1);

      state = onHealthPoll(state, { kind: 'ok', bootId: 'new-boot-2222', version: '3.12.0' }, 64_000);
      expect(state.phase).toBe('rollback');
      expect(formatCopyLog(state)).toContain('Rollback detected (boot new-boot, still v3.12.0)');
    }
  });
});
