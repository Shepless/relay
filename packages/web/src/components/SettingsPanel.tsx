// The hooks every settings form is built on: read a value from the server and keep the owner's unsaved edit of it.
// Also the host-wide settings screens' shared scope note, so each says once that it is not one project's.
import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { messageOf } from '../transport/error';

/** Says a screen's settings are the host's, not one project's. */
export const HOST_SCOPE_NOTE = 'Applies to all projects on this host';

/** The header meta for a host-wide screen on a desktop: the scope, then the screen's own status when it has one.
 * The scope note ellipsizes first, so on a narrow header the status (Saved, Update available …) is never the part clipped. */
export const withHostScope = (status?: ReactNode): ReactNode => (
  <><span className="truncate">{HOST_SCOPE_NOTE}</span>{status != null && <><span aria-hidden className="shrink-0">·</span><span className="shrink-0">{status}</span></>}</>
);

export const filled = (text: string | undefined): boolean => (text ?? '').trim() !== '';

export interface Remote<T> {
  /** What the server last answered; null while it is read. */
  readonly value: T | null;
  readonly busy: boolean;
  readonly error: string | null;
  /** Sends a change; its answer becomes the value, a refusal keeps the value and says why. Resolves to whether it went through. */
  readonly run: (commit: () => Promise<T>, failure?: string) => Promise<boolean>;
}

/** A value read once from the server and changed only by an explicit action, so the screen never shows what was not confirmed. */
export function useRemote<T>(read: () => Promise<T>): Remote<T> {
  const [state, setState] = useState<{ readonly value: T | null; readonly busy: boolean; readonly error: string | null }>({ value: null, busy: false, error: null });
  const live = useRef(true);
  /** Bumped by every request and every unmount: only the latest request's answer is shown. */
  const seq = useRef(0);
  const run = useCallback(async (commit: () => Promise<T>, failure = 'Not saved') => {
    const id = ++seq.current;
    const current = () => live.current && id === seq.current;
    setState((state) => ({ ...state, busy: true, error: null }));
    try {
      const value = await commit();
      if (current()) setState({ value, busy: false, error: null });
      return true;
    } catch (error) {
      if (current()) setState((state) => ({ ...state, busy: false, error: `${failure}: ${messageOf(error)}` }));
      return false;
    }
  }, []);
  const first = useRef(read);
  useEffect(() => {
    live.current = true;
    void run(first.current, 'Could not read');
    return () => {
      live.current = false;
      seq.current += 1;
    };
  }, [run]);
  return { ...state, run };
}

/** The owner's edit of a saved value; a new saved value (a load, a save) replaces it. */
export function useDraft<T>(saved: T): [T, (next: T) => void] {
  const [draft, setDraft] = useState(saved);
  const [shown, setShown] = useState(saved);
  if (shown !== saved) {
    setShown(saved);
    setDraft(saved);
  }
  return [draft, setDraft];
}
