// Push-only service worker: no fetch handler and no caching, so the app always loads from the server.
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (event) => event.waitUntil(self.clients.claim()));

/** Previews and the terminal are proxied on the same origin; they are not Relay app windows. */
const isAppWindow = (client) => {
  const path = new URL(client.url).pathname;
  return path !== '/terminal' && !path.startsWith('/terminal/') && !path.startsWith('/preview/');
};

/** Only an in-app hash route may be opened; anything else falls back to the app root. */
const safeHash = (url) => (typeof url === 'string' && /^\/#\/[^\s]*$/.test(url) ? url.slice(1) : '#/');

/** Only one of Relay's own icon PNGs may be shown: a plain same-origin path, with no way out of `/icons/`. */
const safeIcon = (icon) => (typeof icon === 'string' && /^\/icons\/(?:[a-z0-9-]+\/)*[a-z0-9-]+\.png$/.test(icon) ? icon : undefined);

/** An Android WebAPK already shows the app icon beside the notification, so Relay's logo as `icon` would repeat it. */
const isAndroid = () => navigator.userAgentData?.platform === 'Android' || /Android/i.test(navigator.userAgent);

self.addEventListener('push', (event) => {
  let data = {};
  try {
    // Valid JSON can still be a non-object (e.g. `null`), which must not reach `data.title`.
    const parsed = event.data ? event.data.json() : null;
    data = parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    // Non-JSON payloads are shown as a plain-text body.
    data = { body: event.data ? event.data.text() : '' };
  }
  const title = typeof data.title === 'string' && data.title !== '' ? data.title : 'Relay';
  const icon = safeIcon(data.icon) ?? (isAndroid() ? undefined : '/icons/icon-192.png');
  event.waitUntil(
    self.registration.showNotification(title, {
      body: typeof data.body === 'string' ? data.body : '',
      ...(icon === undefined ? {} : { icon }),
      badge: '/icons/badge-96.png',
      tag: typeof data.tag === 'string' ? data.tag : undefined,
      data: { hash: safeHash(data.url) },
    }),
  );
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const hash = (event.notification.data && event.notification.data.hash) || '#/';
  event.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((windows) => {
      const open = windows.find(isAppWindow);
      if (!open) return self.clients.openWindow('/' + hash);
      open.postMessage({ type: 'relay:navigate', hash });
      return open.focus();
    }),
  );
});
