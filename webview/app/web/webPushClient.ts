/** Browser / Android PWA Web Push (VAPID) helpers talking to `relay-server`'s `/api/push/*` endpoints. */

function base64UrlToUint8Array(base64Url: string): Uint8Array<ArrayBuffer> {
  const padded = base64Url.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (base64Url.length % 4)) % 4);
  const raw = atob(padded);
  const bytes = new Uint8Array(new ArrayBuffer(raw.length));
  for (let i = 0; i < raw.length; i++) {
    bytes[i] = raw.charCodeAt(i);
  }
  return bytes;
}

function sameBytes(a: ArrayBuffer | null | undefined, b: Uint8Array): boolean {
  if (!a || a.byteLength !== b.byteLength) {
    return false;
  }
  const view = new Uint8Array(a);
  for (let i = 0; i < view.length; i++) {
    if (view[i] !== b[i]) {
      return false;
    }
  }
  return true;
}

function serviceWorkerReady(timeoutMs = 5000): Promise<ServiceWorkerRegistration> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Service worker is not ready yet. Reload and try again.')), timeoutMs);
    navigator.serviceWorker.ready.then(
      (reg) => {
        clearTimeout(timer);
        resolve(reg);
      },
      (err) => {
        clearTimeout(timer);
        reject(err instanceof Error ? err : new Error(String(err)));
      },
    );
  });
}

/** Checks whether Web Push is supported & currently subscribed on this browser/device (verifying VAPID key match). */
export async function getWebPushState(): Promise<{ supported: boolean; subscribed: boolean; permission: NotificationPermission | 'unsupported' }> {
  if (typeof window === 'undefined' || !('serviceWorker' in navigator) || !('PushManager' in window) || !('Notification' in window)) {
    return { supported: false, subscribed: false, permission: 'unsupported' };
  }
  try {
    const reg = await serviceWorkerReady(5000);
    const sub = await reg.pushManager.getSubscription();
    if (!sub) {
      return { supported: true, subscribed: false, permission: Notification.permission };
    }
    try {
      const keyRes = await fetch('/api/push/key', { cache: 'no-store' });
      if (keyRes.ok) {
        const { publicKey } = (await keyRes.json()) as { publicKey?: string };
        if (publicKey && sub.options?.applicationServerKey && !sameBytes(sub.options.applicationServerKey, base64UrlToUint8Array(publicKey))) {
          return { supported: true, subscribed: false, permission: Notification.permission };
        }
      }
    } catch {
      // Offline or transient error: fall back to local subscription presence
    }
    return { supported: true, subscribed: true, permission: Notification.permission };
  } catch {
    return { supported: true, subscribed: false, permission: Notification.permission };
  }
}

/** Subscribes this browser/device PWA to `relay-server` Web Push notifications. */
export async function subscribeWebPush(): Promise<{ ok: boolean; message?: string }> {
  if (typeof window === 'undefined' || !('serviceWorker' in navigator) || !('PushManager' in window) || !('Notification' in window)) {
    return { ok: false, message: 'Web Push is not supported in this browser (install Relay as an app or enable browser notifications).' };
  }
  try {
    const perm = await Notification.requestPermission();
    if (perm !== 'granted') {
      return { ok: false, message: 'Notification permission was not granted.' };
    }
    const keyRes = await fetch('/api/push/key', { cache: 'no-store' });
    if (!keyRes.ok) {
      return { ok: false, message: 'Could not read server push key.' };
    }
    const { publicKey } = (await keyRes.json()) as { publicKey?: string };
    if (!publicKey) {
      return { ok: false, message: 'Server push key is missing.' };
    }
    const appKey = base64UrlToUint8Array(publicKey);
    const reg = await serviceWorkerReady(5000);
    let sub = await reg.pushManager.getSubscription();
    if (sub && sub.options?.applicationServerKey && !sameBytes(sub.options.applicationServerKey, appKey)) {
      await sub.unsubscribe().catch(() => undefined);
      sub = null;
    }
    if (!sub) {
      sub = await reg.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey: appKey,
      });
    }
    const save = await fetch('/api/push/subscribe', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Relay-Action': '1' },
      body: JSON.stringify(sub.toJSON()),
    });
    if (!save.ok) {
      const body = (await save.json().catch(() => ({}))) as { message?: string };
      return { ok: false, message: body.message || 'Could not save push subscription.' };
    }
    return { ok: true };
  } catch (err) {
    return { ok: false, message: err instanceof Error ? err.message : 'Could not enable push notifications.' };
  }
}

/** Unsubscribes this browser/device from `relay-server` Web Push notifications. */
export async function unsubscribeWebPush(): Promise<{ ok: boolean; message?: string }> {
  if (typeof window === 'undefined' || !('serviceWorker' in navigator) || !('PushManager' in window)) {
    return { ok: true };
  }
  try {
    const reg = await serviceWorkerReady(5000);
    const sub = await reg.pushManager.getSubscription();
    if (sub) {
      const endpoint = sub.endpoint;
      await sub.unsubscribe();
      try {
        await fetch('/api/push/unsubscribe', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Relay-Action': '1' },
          body: JSON.stringify({ endpoint }),
        });
      } catch {
        return { ok: true, message: 'Push notifications disabled on this device.' };
      }
    }
    return { ok: true };
  } catch (err) {
    return { ok: false, message: err instanceof Error ? err.message : 'Could not unsubscribe.' };
  }
}
