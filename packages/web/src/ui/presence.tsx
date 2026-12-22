import { createContext, Fragment, useContext, useEffect, useRef, useState, type ReactNode } from 'react';

/** How long a closed drawer stays mounted: comfortably past `--overlay-close` (tokens.css). */
export const EXIT_MS = 400;

const Closing = createContext(false);

/** `open`, unless an `ExitPresence` above is playing this drawer or dialog out. */
export function useIsOpen(open: boolean): boolean {
  const closing = useContext(Closing);
  return open && !closing;
}

/** The last non-null `value`, kept while it slides away and then let go, so nothing stays subscribed behind a closed drawer. */
export function useRetainedValue<T>(value: T | null): T | null {
  const last = useRef(value);
  const [, released] = useState(0);
  if (value !== null) last.current = value;
  const gone = value === null;
  useEffect(() => {
    if (!gone || last.current === null) return;
    const timer = window.setTimeout(() => {
      last.current = null;
      released((count) => count + 1);
    }, EXIT_MS);
    return () => window.clearTimeout(timer);
  }, [gone]);
  return value ?? last.current;
}

/**
 * Renders the drawer for `value`, and once `value` is null keeps it mounted and closed until its exit has played.
 * Unmounting an open dialog outright would skip Radix's close animation. Each opening mounts afresh.
 */
export function ExitPresence<T>({ value, children }: { readonly value: T | null; readonly children: (value: T) => ReactNode }) {
  const kept = useRetainedValue(value);
  const present = value !== null;
  const [seen, setSeen] = useState({ present, opening: 0 });
  if (seen.present !== present) setSeen({ present, opening: seen.opening + (present ? 1 : 0) });
  const parentClosing = useContext(Closing);
  if (kept === null) return null;
  return (
    <Closing.Provider value={parentClosing || !present}>
      <Fragment key={seen.opening}>{children(kept)}</Fragment>
    </Closing.Provider>
  );
}
