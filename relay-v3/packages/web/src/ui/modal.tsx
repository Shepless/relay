import * as DialogPrimitive from '@radix-ui/react-dialog';
import { XIcon } from 'lucide-react';
import type { ReactNode } from 'react';
import { cn } from './cn';

/** `full` fills the viewport (file, HTML and image previews); `dialog` is a centred card for forms and confirmations. */
type ModalSize = 'full' | 'dialog';

const CONTENT: Readonly<Record<ModalSize, string>> = {
  full: 'inset-0 bg-background',
  dialog: 'top-1/2 left-1/2 max-h-[85vh] w-[calc(100vw-2rem)] max-w-lg -translate-x-1/2 -translate-y-1/2 overflow-hidden rounded-xl border bg-popover text-popover-foreground shadow-2xl',
};

/**
 * A modal: a compact header (title, a screen-reader description, the caller's controls and Close) over a body that
 * fills the rest. Esc or Close dismisses it; it opens and closes with the shared `overlay-motion`.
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
          className="overlay-motion fixed inset-0 z-50 bg-black/50 data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=open]:animate-in data-[state=open]:fade-in-0"
        />
        <DialogPrimitive.Content
          data-slot="modal"
          data-size={size}
          className={cn(
            'overlay-motion fixed z-50 flex flex-col outline-none data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=open]:animate-in data-[state=open]:fade-in-0',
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
