/**
 * Notifications for the web client: the server's `shell:notify` frame (deduped across tabs,
 * shown by the desktop app, the service worker or a window Notification) and the service worker.
 */

import { getWebPushState } from './web/webPushClient';

const NOTIFY_DEDUPE_KEY = 'relay.web.recentNotify';

/** Shows a `shell:notify` frame; `onNavigate` runs just before a click leaves the page. */
export function showShellNotify(parsed: Record<string, unknown>, onNavigate: () => void): void {
  if (typeof parsed.title !== 'string') {
    return;
  }
  const title = parsed.title;
  const body = typeof parsed.body === 'string' ? parsed.body : '';
  const rawUrl = typeof parsed.url === 'string' && parsed.url.startsWith('/') && !parsed.url.startsWith('//') ? parsed.url : '/';
  const tag = typeof parsed.tag === 'string' ? parsed.tag : undefined;
  const dedupeKey = tag || `${title}\n${body}`;
  const claimNotify = (): boolean => {
    try {
      const now = Date.now();
      const raw = localStorage.getItem(NOTIFY_DEDUPE_KEY);
      const prev = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
      const next: Record<string, number> = {};
      for (const [k, ts] of Object.entries(prev)) {
        if (typeof ts === 'number' && now - ts < 15_000) {
          next[k] = ts;
        }
      }
      if (typeof next[dedupeKey] === 'number') {
        localStorage.setItem(NOTIFY_DEDUPE_KEY, JSON.stringify(next));
        return false;
      }
      next[dedupeKey] = now;
      localStorage.setItem(NOTIFY_DEDUPE_KEY, JSON.stringify(next));
      return true;
    } catch {
      return true;
    }
  };
  if (!claimNotify()) {
    return;
  }
  const desktop = (window as unknown as {
    relayDesktop?: {
      notify?(payload: { title: string; body: string; url?: string }): void;
    };
  }).relayDesktop;
  if (desktop?.notify) {
    desktop.notify({ title, body, url: rawUrl });
    return;
  }
  const showWindowNotification = () => {
    if (typeof Notification === 'undefined' || Notification.permission !== 'granted') {
      return;
    }
    try {
      const n = new Notification(title, { body, ...(tag ? { tag } : {}) });
      n.onclick = () => {
        window.focus();
        try {
          n.close();
        } catch {
          // ignore close error
        }
        onNavigate();
        location.assign(rawUrl);
      };
    } catch {
      // Mobile browsers with Service Worker throw TypeError on `new Notification(...)`
    }
  };
  void getWebPushState()
    .then(async (state) => {
      if (state.subscribed || state.permission !== 'granted') {
        return;
      }
      if ('serviceWorker' in navigator) {
        const reg = await navigator.serviceWorker.getRegistration().catch(() => undefined);
        if (reg && typeof reg.showNotification === 'function') {
          try {
            await reg.showNotification(title, {
              body,
              icon: '/resources/icon-192.png',
              tag: tag || 'relay-needs',
              data: { url: rawUrl },
            });
            return;
          } catch {
            // Fall back to window Notification below
          }
        }
      }
      showWindowNotification();
    })
    .catch(() => undefined);
}

/** Registers the service worker that shows Web Push notifications. */
export function registerServiceWorker(): void {
  if ('serviceWorker' in navigator) {
    void navigator.serviceWorker.register('/sw.js', { scope: '/' }).catch(() => undefined);
  }
}
