import { XIcon } from 'lucide-react';
import type { ReactNode } from 'react';
import { Button } from './button';
import { cn } from './cn';

/**
 * A message pinned above the screen's bottom edge, kept until acted on or dismissed; an error is announced as an alert.
 * The screen that owns the message renders it, so it outlives a tab change within that screen.
 */
export function Toast({ tone = 'neutral', action, onDismiss, children }: { readonly tone?: 'neutral' | 'error'; readonly action?: ReactNode; readonly onDismiss: () => void; readonly children: ReactNode }) {
  return (
    <div role={tone === 'error' ? 'alert' : 'status'} className="fixed bottom-[max(1rem,env(safe-area-inset-bottom))] left-1/2 z-[60] flex max-w-[calc(100vw-1.5rem)] -translate-x-1/2 items-center gap-3 rounded-md border bg-popover px-3 py-2 text-sm shadow-md">
      <span className={cn('min-w-0', tone === 'error' ? 'break-words text-destructive' : 'truncate')}>{children}</span>
      {action}
      <Button size="icon-sm" variant="ghost" aria-label="Dismiss" className="size-7 shrink-0 cursor-pointer" onClick={onDismiss}><XIcon /></Button>
    </div>
  );
}
