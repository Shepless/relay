import type { ReactNode } from 'react';
import { Button } from '../relay/Button';
import { cn } from '../../ui/cn';

/** A line saying what a panel, sheet or screen is doing or why it has nothing: reading, failed (with a retry) or empty. */
export function ReportNote({ children, onRetry }: { readonly children: ReactNode; readonly onRetry?: () => void }) {
  return (
    <div role={onRetry === undefined ? 'status' : 'alert'} className={cn('small flex flex-wrap items-center gap-3 px-4 py-3', onRetry === undefined ? 'text-muted-foreground' : 'text-destructive')}>
      <p className="m-0 min-w-0 break-words">{children}</p>
      {onRetry !== undefined && <Button size="sm" onClick={onRetry}>Retry</Button>}
    </div>
  );
}
