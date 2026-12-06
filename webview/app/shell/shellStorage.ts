import { useEffect, useState } from 'react';

export const LAST_PROJECT_KEY = 'relay.lastProjectId';
export const RAIL_WIDE_KEY = 'relay.railWide';

export function readBoolStorage(key: string, fallback: boolean): boolean {
  try {
    const raw = localStorage.getItem(key);
    return raw === null ? fallback : raw === '1';
  } catch { return fallback; }
}

export function writeBoolStorage(key: string, value: boolean): void {
  try {
    localStorage.setItem(key, value ? '1' : '0');
  } catch {
    // localStorage unavailable
  }
}

export function readLastScope(): string | undefined {
  try {
    return sessionStorage.getItem(LAST_PROJECT_KEY) || undefined;
  } catch { return undefined; }
}

export function writeLastScope(scope: string | undefined): void {
  try {
    if (scope) { sessionStorage.setItem(LAST_PROJECT_KEY, scope); } else { sessionStorage.removeItem(LAST_PROJECT_KEY); }
  } catch {
    // sessionStorage unavailable
  }
}

/** Whether a line the main process says once has not been said in this window yet (kept for the window's session). */
export function saidOnce(at: number): boolean {
  try {
    if (sessionStorage.getItem('relay.said') === String(at)) { return false; }
    sessionStorage.setItem('relay.said', String(at));
  } catch {
    // (nowhere to remember it: said, perhaps again after a reload)
  }
  return true;
}

/** How wide Relay's own page is, kept current: it decides between the full layout and the narrow one. */
export function useWidth(): number {
  const [width, setWidth] = useState(() => (typeof window === 'undefined' ? 1400 : window.innerWidth));
  useEffect(() => {
    // (a drag of the window's edge says so many times a frame: read once a frame, and only a new width draws)
    let frame = 0;
    const changed = () => {
      frame ||= requestAnimationFrame(() => {
        frame = 0;
        setWidth(window.innerWidth);
      });
    };
    window.addEventListener('resize', changed);
    return () => (cancelAnimationFrame(frame), window.removeEventListener('resize', changed));
  }, []);
  return width;
}
