// The hooks every settings form is built on: read a value from the server and keep the owner's unsaved edit of it.
import { useCallback, useEffect, useRef, useState } from 'react';
import { messageOf } from '../transport/error';

export const filled = (text: string | undefined): boolean => (text ?? '').trim() !== '';

/** A refusal as it was thrown, with what was being done; `<OwnerSurface variant="inline" {...failed} />` words it and folds the raw text away. */
interface RemoteFailure {
  readonly prefix: string;
  readonly failure: unknown;
}

export interface Remote<T> {
  /** What the server last answered; null while it is read. */
  readonly value: T | null;
  readonly busy: boolean;
  readonly failed: RemoteFailure | null;
  /** `failed` as one plain sentence, for places that show only a line of text. */
  readonly error: string | null;
  /** Sends a change; its answer becomes the value, a refusal keeps the value and says why. Resolves to whether it went through. */
  readonly run: (commit: () => Promise<T>, failure?: string) => Promise<boolean>;
}

/** A value read once from the server and changed only by an explicit action, so the screen never shows what was not confirmed. */
export function useRemote<T>(read: () => Promise<T>): Remote<T> {
  const [state, setState] = useState<{ readonly value: T | null; readonly busy: boolean; readonly failed: RemoteFailure | null }>({ value: null, busy: false, failed: null });
  const live = useRef(true);
  /** Bumped by every request and every unmount: only the latest request's answer is shown. */
  const seq = useRef(0);
  const run = useCallback(async (commit: () => Promise<T>, failure = 'Not saved') => {
    const id = ++seq.current;
    const current = () => live.current && id === seq.current;
    setState((state) => ({ ...state, busy: true, failed: null }));
    try {
      const value = await commit();
      if (current()) setState({ value, busy: false, failed: null });
      return true;
    } catch (error) {
      if (current()) setState((state) => ({ ...state, busy: false, failed: { prefix: failure, failure: error } }));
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
  const { failed } = state;
  return { ...state, error: failed === null ? null : `${failed.prefix}: ${messageOf(failed.failure)}`, run };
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
