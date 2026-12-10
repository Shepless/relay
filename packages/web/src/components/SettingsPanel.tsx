// The parts every Project settings panel is made of: the titled card, its Save, its error line, and the hooks that
// read a value from the server and keep the owner's unsaved edit of it.
import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { Button } from '../ui/button';
import { Card } from '../ui/card';

export const messageOf = (failure: unknown): string => (failure instanceof Error ? failure.message : String(failure));
export const filled = (text: string | undefined): boolean => (text ?? '').trim() !== '';

/** A titled card; `description` sits under the title, `aside` right of it (a Save, a badge, a link). */
export function Panel({ title, description, aside, children }: { readonly title: string; readonly description?: string; readonly aside?: ReactNode; readonly children: ReactNode }) {
  return (
    <Card role="region" aria-label={title} className="gap-0 overflow-hidden py-0">
      <div className="flex min-w-0 items-center gap-3 px-3.5 py-3.5 sm:px-5">
        <div className="flex min-w-0 flex-1 flex-col gap-0.5">
          <h2 className="text-sm font-semibold">{title}</h2>
          {description !== undefined && <p className="text-xs text-muted-foreground">{description}</p>}
        </div>
        {aside}
      </div>
      {children}
    </Card>
  );
}

const Skeleton = () => <div className="h-6 w-32 animate-pulse rounded bg-muted" />;
/** What stands in a control's place before its value is read: a grey bar, or nothing once the read failed (its error says why). */
export const waiting = (remote: { readonly busy: boolean }) => (remote.busy ? <Skeleton /> : null);
export const Failure = ({ text }: { readonly text: string | null }) => (text === null ? null : <p role="alert" className="border-t px-3.5 py-3 text-sm text-destructive sm:px-5">{text}</p>);
export const Saving = ({ dirty, busy, onSave }: { readonly dirty: boolean; readonly busy: boolean; readonly onSave: () => void }) => (
  <Button size="sm" disabled={!dirty || busy} onClick={onSave}>{busy ? 'Saving…' : 'Save'}</Button>
);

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
