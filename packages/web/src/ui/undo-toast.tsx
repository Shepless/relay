import { useEffect } from 'react';
import { Button } from './button';
import { cn } from './cn';
import { floatingSurface } from './popover';

/** How long an Undo toast stays before it lets the change stand. */
const UNDO_MS = 6_000;

/**
 * `Removed "Review"` with Undo, for the last change only; it lets the change stand (`onExpire`) after `UNDO_MS`. The caller
 * places it (`className`) and keys it by change, so a newer one restarts the wait.
 */
export function UndoToast({ text, onUndo, onExpire, className }: { readonly text: string; readonly onUndo: () => void; readonly onExpire: () => void; readonly className?: string }) {
  useEffect(() => {
    const timer = setTimeout(onExpire, UNDO_MS);
    return () => clearTimeout(timer);
  }, [onExpire]);
  return (
    <div role="status" className={cn(floatingSurface, 'flex max-w-[calc(100vw-1.5rem)] items-center gap-3 rounded-md border px-3 py-2 text-sm', className)}>
      <span className="min-w-0 truncate">{text}</span>
      <Button type="button" size="sm" variant="outline" onClick={onUndo}>Undo</Button>
    </div>
  );
}
