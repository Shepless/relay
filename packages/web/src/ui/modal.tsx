import * as DialogPrimitive from '@radix-ui/react-dialog';
import { XIcon } from 'lucide-react';
import type { ReactNode } from 'react';
import { Button } from './button';
import { cn } from './cn';

/** `full` fills the viewport (file, HTML and image previews); `dialog` is a centred card for forms and confirmations. */
type ModalSize = 'full' | 'dialog';

const CONTENT: Readonly<Record<ModalSize, string>> = {
  full: 'inset-0 bg-background',
  dialog: 'top-1/2 left-1/2 max-h-[85vh] w-[calc(100vw-2rem)] max-w-lg -translate-x-1/2 -translate-y-1/2 overflow-hidden rounded-xl border bg-popover text-popover-foreground shadow-2xl',
};

/**
 * A modal: a compact header (title, a screen-reader description, the caller's controls and Close) over a body that
 * fills the rest. Esc or Close dismisses it; it fades in and out with the shared opacity-only `motion-fade`.
 */
export function Modal({
  open,
  onOpenChange,
  title,
  description,
  actions,
  children,
  size = 'full',
}: {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly title: string;
  readonly description: string;
  readonly actions?: ReactNode;
  readonly children: ReactNode;
  readonly size?: ModalSize;
}) {
  return (
    <DialogPrimitive.Root open={open} onOpenChange={onOpenChange}>
      <DialogPrimitive.Portal>
        <DialogPrimitive.Overlay
          data-slot="modal-overlay"
          className="motion-fade fixed inset-0 z-50 bg-black/50"
        />
        <DialogPrimitive.Content
          data-slot="modal"
          data-size={size}
          className={cn(
            'motion-fade fixed z-50 flex flex-col outline-none',
            CONTENT[size],
          )}
        >
          <header className="flex min-h-11 shrink-0 flex-wrap items-center gap-2 border-b px-3 py-1.5">
            <DialogPrimitive.Title className="text-sm font-semibold text-foreground">{title}</DialogPrimitive.Title>
            <DialogPrimitive.Description className="sr-only">{description}</DialogPrimitive.Description>
            <div className="flex min-w-0 flex-1 flex-wrap items-center gap-1">{actions}</div>
            <DialogPrimitive.Close className="inline-flex size-7 items-center justify-center rounded-md text-muted-foreground outline-none hover:text-foreground focus-visible:ring-[3px] focus-visible:ring-ring/50">
              <XIcon className="size-4" />
              <span className="sr-only">Close</span>
            </DialogPrimitive.Close>
          </header>
          <div className={cn('flex min-h-0 flex-1 flex-col', size === 'dialog' && 'overflow-y-auto')}>{children}</div>
        </DialogPrimitive.Content>
      </DialogPrimitive.Portal>
    </DialogPrimitive.Root>
  );
}

interface ConfirmModalProps {
  readonly open: boolean;
  readonly title: string;
  readonly message: string;
  readonly action: string;
  readonly onConfirm: () => void;
  readonly onCancel: () => void;
}

/** Asks before a change that loses something (deleting, resetting, dropping unsaved edits); Cancel has the focus first. */
export function ConfirmModal({ open, title, message, action, onConfirm, onCancel }: ConfirmModalProps) {
  return (
    <Modal size="dialog" open={open} onOpenChange={(next) => !next && onCancel()} title={title} description={message}>
      <div role="alertdialog" aria-label={title} className="flex flex-col gap-4 p-4">
        <p className="text-sm">{message}</p>
        <div className="flex justify-end gap-2">
          <Button autoFocus variant="outline" size="sm" onClick={onCancel}>Cancel</Button>
          <Button variant="destructive" size="sm" onClick={onConfirm}>{action}</Button>
        </div>
      </div>
    </Modal>
  );
}
