import { XIcon } from 'lucide-react';
import type { ReactNode } from 'react';
import { Button } from './button';
import { cn } from './cn';
import { floatingSurface } from './popover';

/**
 * A message pinned above the screen's bottom edge, kept until acted on or dismissed; an error is announced as an alert.
 * The screen that owns the message renders it, so it outlives a tab change within that screen.
 */
export function Toast({ tone = 'neutral', wrap = false, action, onDismiss, children }: { readonly tone?: 'neutral' | 'error'; /** Lets a long neutral message run over several lines instead of cutting it off. */ readonly wrap?: boolean; readonly action?: ReactNode; readonly onDismiss: () => void; readonly children: ReactNode }) {
  return (
    <div role={tone === 'error' ? 'alert' : 'status'} className={cn(floatingSurface, 'fixed bottom-[max(1rem,env(safe-area-inset-bottom))] left-1/2 z-[60] flex max-w-[calc(100vw-1.5rem)] -translate-x-1/2 items-center gap-3 rounded-md border px-3 py-2 text-sm')}>
      <span className={cn('min-w-0', tone === 'error' ? 'wrap-anywhere text-destructive' : wrap ? 'wrap-anywhere' : 'truncate')}>{children}</span>
      {action}
      <Button size="icon-sm" variant="ghost" aria-label="Dismiss" onClick={onDismiss}><XIcon /></Button>
    </div>
  );
}
