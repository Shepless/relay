import { useCallback, useSyncExternalStore } from 'react';

/** Below Tailwind's `md`: where layouts switch to their phone form. */
export const BELOW_MD = '(max-width: 767px)';

/** Whether a media query matches now, following it as the window changes; false where there is no `matchMedia` (tests, SSR). */
export function useMediaQuery(query: string): boolean {
  const subscribe = useCallback((onChange: () => void) => {
    const list = typeof window.matchMedia === 'function' ? window.matchMedia(query) : null;
    list?.addEventListener('change', onChange);
    return () => list?.removeEventListener('change', onChange);
  }, [query]);
  return useSyncExternalStore(subscribe, () => typeof window.matchMedia === 'function' && window.matchMedia(query).matches, () => false);
}
