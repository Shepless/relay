import { expect, test } from 'vitest';
import { installPreloadErrorGuard } from './preload-error';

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
