import * as DialogPrimitive from '@radix-ui/react-dialog';
import { useEffect, type ReactNode } from 'react';
import { cn } from '../../ui/cn';

interface FullScreenStageProps {
  /** Closed, the stage is transparent to layout and its children keep their place, so a frame inside never reloads on open. */
  readonly open: boolean;
  /** The one 48px bar along the top while open: close, tools, send. */
  readonly bar: ReactNode;
  /** Optional strip under the canvas while open. */
  readonly footer?: ReactNode;
  readonly onClose: () => void;
  readonly label: string;
  /**
   * Renders into a Radix Dialog portal above any open sheet (nothing renders while closed): `aria-modal`, a focus trap, and
   * Escape closes only the topmost layer, never one a child already handled (`defaultPrevented`).
   */
  readonly portal?: boolean;
  readonly children: ReactNode;
}

/**
 * A full-screen takeover above the shell's bars (`fixed inset-0 z-30`): one bar, a full-bleed canvas and an optional
 * footer. Escape closes it. The tree is the same open or closed, so only classes change when it opens.
 */
export function FullScreenStage({ open, bar, footer, onClose, label, portal = false, children }: FullScreenStageProps) {
  useEffect(() => {
    if (!open || portal) return undefined;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !event.defaultPrevented) onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, portal, onClose]);
  if (portal) {
    return (
      <DialogPrimitive.Root open={open} onOpenChange={(next) => !next && onClose()}>
        <DialogPrimitive.Portal>
          <DialogPrimitive.Content aria-label={label} aria-modal="true" aria-describedby={undefined} className="fixed inset-0 z-50 flex flex-col bg-background outline-none">
            <DialogPrimitive.Title className="sr-only">{label}</DialogPrimitive.Title>
            <div className="flex h-12 shrink-0 items-center gap-2 border-b border-border px-2">{bar}</div>
            <div className="relative flex min-h-0 flex-1 flex-col">{children}</div>
            {footer ? <div className="shrink-0 border-t border-border">{footer}</div> : null}
          </DialogPrimitive.Content>
        </DialogPrimitive.Portal>
      </DialogPrimitive.Root>
    );
  }
  return (
    <div role={open ? 'dialog' : undefined} aria-label={open ? label : undefined} aria-modal={open ? false : undefined} className={cn(open ? 'fixed inset-0 z-30 flex flex-col bg-background' : 'contents')}>
      {open ? <div className="flex h-12 shrink-0 items-center gap-2 border-b border-border px-2">{bar}</div> : null}
      <div className={cn(open ? 'relative min-h-0 flex-1' : 'contents')}>{children}</div>
      {open && footer ? <div className="shrink-0 border-t border-border">{footer}</div> : null}
    </div>
  );
}
