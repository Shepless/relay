import * as fs from 'node:fs';
import * as path from 'node:path';
import { parse as parseJsonc } from 'jsonc-parser';
import { THEMES, type Theme } from '../shared/contracts/webviewProtocol';

export const BOOT_PAGE_CSP = [
  "default-src 'self'",
  "script-src 'self'",
  "worker-src 'self' blob:",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob:",
  "font-src 'self' data:",
  "media-src 'self' data: blob:",
  "connect-src 'self' ws: wss:",
  "frame-src 'self'",
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'self'",
  "frame-ancestors 'none'",
].join('; ');

export function readStartingTheme(homeDir: string): Theme {
  try {
    const raw = parseJsonc(fs.readFileSync(path.join(homeDir, 'settings.json'), 'utf8')) as
      | { theme?: unknown; 'relay.theme'?: unknown }
      | undefined;
    const theme = raw?.theme ?? raw?.['relay.theme'];
    return typeof theme === 'string' && (THEMES as readonly string[]).includes(theme) ? (theme as Theme) : 'original';
  } catch {
    return 'original';
  }
}

function escapeHtmlAttr(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function renderBootPage(opts: {
  version: string;
  assetTag?: string;
  theme: Theme;
  projectId?: string;
  everyProject?: boolean;
  open?: string;
}): string {
  const tag = opts.assetTag ?? opts.version;
  const boot = escapeHtmlAttr(
    JSON.stringify({
      route: 'cockpit',
      popped: true,
      version: opts.version,
      assetTag: tag,
      ...(opts.projectId ? { projectId: opts.projectId } : {}),
      ...(opts.everyProject ? { everyProject: true } : {}),
      ...(opts.open ? { open: opts.open } : {}),
    }),
  );
  const v = encodeURIComponent(tag);
  return [
    '<!doctype html>',
    `<html lang="en" data-relay-theme="${escapeHtmlAttr(opts.theme)}" data-relay-web="1">`,
    '<head>',
    '<meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover,interactive-widget=resizes-content">',
    '<meta name="theme-color" content="#12131a">',
    '<meta name="apple-mobile-web-app-capable" content="yes">',
    '<meta name="apple-mobile-web-app-status-bar-style" content="black-translucent">',
    '<title>Relay</title>',
    '<link rel="manifest" href="/manifest.json" crossorigin="use-credentials">',
    '<link rel="icon" type="image/png" href="/resources/icon-192.png">',
    '<link rel="apple-touch-icon" href="/resources/icon-192.png">',
    '<link rel="stylesheet" href="/resources/codicons/codicon.css">',
    `<link rel="stylesheet" href="/app/app.css?v=${v}">`,
    '</head>',
    '<body>',
    `<div id="root" data-boot="${boot}"></div>`,
    `<script src="/app/app.js?v=${v}"></script>`,
    '</body>',
    '</html>',
  ].join('\n');
}

export function renderServiceWorker(version: string): string {
  const cacheName = `relay-shell-${version.replace(/[^a-zA-Z0-9._-]/g, '-')}`;
  return `
const CACHE = '${cacheName}';
${isSpaRoute.toString()}
function isCacheableAsset(url, res) {
  if (!res || !res.ok || res.redirected) return false;
  const ct = (res.headers.get('content-type') || '').toLowerCase();
  if (ct.includes('text/html')) return false;
  if (url.pathname.endsWith('.js') || url.pathname.endsWith('.mjs')) return ct.includes('javascript');
  if (url.pathname.endsWith('.css')) return ct.includes('text/css');
  return true;
}
self.addEventListener('install', (event) => {
  self.skipWaiting();
  event.waitUntil(
    caches.open(CACHE).then((c) => c.addAll(['/', '/resources/icon-192.png', '/resources/icon-512.png']).catch(() => undefined))
  );
});
self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k)))).then(() => self.clients.claim())
  );
});
self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;
  if (url.pathname.startsWith('/app/') || url.pathname.startsWith('/resources/')) {
    event.respondWith(
      fetch(req).then((res) => {
        if (isCacheableAsset(url, res)) {
          const copy = res.clone();
          event.waitUntil(caches.open(CACHE).then((c) => c.put(req, copy)).catch(() => undefined));
        }
        return res;
      }).catch(() => caches.match(req).then((hit) => hit || new Response('Offline', { status: 503 })))
    );
    return;
  }
  if (req.mode === 'navigate' && isSpaRoute(url.pathname)) {
    event.respondWith(
      fetch(req).then((res) => {
        const ct = (res.headers.get('content-type') || '').toLowerCase();
        if (res.ok && !res.redirected && ct.includes('text/html')) {
          const copy = res.clone();
          event.waitUntil(caches.open(CACHE).then((c) => c.put('/', copy)).catch(() => undefined));
        }
        return res;
      }).catch(() => caches.match('/').then((hit) => hit || new Response('Offline', { status: 503 })))
    );
  }
});
self.addEventListener('push', (event) => {
  let data = { title: 'Relay', body: 'Something needs your attention.', url: '/' };
  try {
    if (event.data) data = { ...data, ...event.data.json() };
  } catch {
    if (event.data) data.body = event.data.text();
  }
  event.waitUntil(
    self.registration.showNotification(data.title || 'Relay', {
      body: data.body || '',
      icon: '/resources/icon-192.png',
      tag: data.tag || 'relay-needs',
      data: { url: data.url || '/' },
    })
  );
});
self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const raw = (event.notification.data && event.notification.data.url) || '/';
  const target = typeof raw === 'string' && raw.startsWith('/') && !raw.startsWith('//') ? raw : '/';
  event.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then(async (list) => {
      for (const client of list) {
        if ('focus' in client) {
          try {
            if ('navigate' in client) {
              const navigated = await client.navigate(target);
              if (navigated && 'focus' in navigated) {
                return navigated.focus();
              }
            }
            return client.focus();
          } catch {
            // Fall through to openWindow if navigating this client fails
          }
        }
      }
      return self.clients.openWindow(target);
    })
  );
});
`.trim();
}

/** Whether a request pathname belongs to the client-side React Router SPA shell. */
export function isSpaRoute(pathname: string): boolean {
  return pathname === '/' || pathname.startsWith('/p/') || /^\/(all|agents|subscriptions|settings|efficiency)(\/|$)/.test(pathname);
}
