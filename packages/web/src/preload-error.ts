/**
 * A rebuild under an open tab 404s its old hashed chunks: reload once to fetch the new ones.
 * The sessionStorage stamp keeps a chunk that is genuinely missing from reloading the page in a loop.
 */

import { isPreloading, takePreloadFailure } from './lazy-screen';

const RELOAD_KEY = 'relay:preload-reload-at';
const RELOAD_WINDOW_MS = 10_000;

type KeyValueStore = Pick<Storage, 'getItem' | 'setItem'>;

interface PreloadErrorGuardOptions {
  readonly target?: Pick<EventTarget, 'addEventListener' | 'removeEventListener'>;
  readonly storage?: KeyValueStore | (() => KeyValueStore);
  readonly now?: () => number;
  readonly reload?: () => void;
  readonly windowMs?: number;
}

/**
 * Registers a `vite:preloadError` listener that reloads once within `windowMs` when a hashed chunk fails to load.
 * If storage cannot be read or written (e.g. blocked cookies or exceeded quota), returns without reloading so a missing
 * chunk cannot cause a reload loop. A chunk that only an idle preload wanted never reloads the page.
 */
export function installPreloadErrorGuard(options: PreloadErrorGuardOptions = {}): () => void {
  const target = options.target ?? window;
  const { storage } = options;
  const resolveStorage: () => KeyValueStore = typeof storage === 'function' ? storage : () => storage ?? window.sessionStorage;
  const now = options.now ?? Date.now;
  const reload = options.reload ?? (() => window.location.reload());
  const windowMs = options.windowMs ?? RELOAD_WINDOW_MS;

  const reloadOnce = (): boolean => {
    const at = now();
    let store: KeyValueStore;
    let last: number;
    try {
      store = resolveStorage();
      const raw = store.getItem(RELOAD_KEY);
      last = raw === null || raw === '' ? Number.NEGATIVE_INFINITY : Number(raw);
    } catch {
      return false;
    }
    if (Number.isFinite(last) && at - last < windowMs) return false;
    try {
      store.setItem(RELOAD_KEY, String(at));
    } catch {
      return false;
    }
    reload();
    return true;
  };

  const onPreloadError = (event: Event & { readonly payload?: unknown }) => {
    if (!isPreloading()) {
      if (reloadOnce()) event.preventDefault();
      return;
    }
    // The event does not say whose import failed. Left to reject, the error reaches its importer before the next task.
    setTimeout(() => {
      if (!takePreloadFailure(event.payload)) reloadOnce();
    }, 0);
  };

  target.addEventListener('vite:preloadError', onPreloadError);
  return () => target.removeEventListener('vite:preloadError', onPreloadError);
}
