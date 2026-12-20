import * as DialogPrimitive from '@radix-ui/react-dialog';
import { XIcon } from 'lucide-react';
import type { ComponentProps, ReactNode } from 'react';
import { Button } from './button';
import { cn } from './cn';
import { floatingSurface } from './popover';

/**
 * `full` fills the viewport (file, HTML and image previews); `dialog` is a centred card for forms and confirmations;
 * `settings` and `settings-wide` are System settings' card, centred on the available workspace from `md` up
 * (and full-viewport below it).
 */
type ModalSize = 'full' | 'dialog' | 'settings' | 'settings-wide';

const SETTINGS_CARD =
  'inset-0 overflow-hidden md:inset-auto md:top-1/2 md:left-[calc((100%+var(--workspace-left))/2)] md:h-[calc(100%-3rem)] md:w-[calc(100%-var(--workspace-left)-3rem)] md:-translate-x-1/2 md:-translate-y-1/2 md:rounded-lg md:border';

const CONTENT: Readonly<Record<ModalSize, string>> = {
  full: 'inset-0 bg-background',
  dialog: 'top-1/2 left-1/2 max-h-[85vh] w-[calc(100vw-2rem)] max-w-lg -translate-x-1/2 -translate-y-1/2 overflow-hidden rounded-lg border',
  settings: `${SETTINGS_CARD} md:max-w-[55rem]`,
  'settings-wide': `${SETTINGS_CARD} md:max-w-[75rem]`,
};

export function ModalTitle(props: ComponentProps<typeof DialogPrimitive.Title>) {
  return <DialogPrimitive.Title {...props} />;
}

export function ModalDescription(props: ComponentProps<typeof DialogPrimitive.Description>) {
  return <DialogPrimitive.Description {...props} />;
}

export function ModalClose(props: ComponentProps<typeof DialogPrimitive.Close>) {
  return <DialogPrimitive.Close {...props} />;
}

/** The standard header (a title, a screen-reader description, the caller's controls and Close), or the caller's own, which then renders the title, description and Close itself. */
type ModalHeading =
  | { readonly title: string; readonly description: string; readonly actions?: ReactNode; readonly header?: undefined }
  | { readonly header: Exclude<ReactNode, undefined>; readonly title?: undefined; readonly description?: undefined; readonly actions?: undefined };

type ModalProps = ModalHeading & {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly children: ReactNode;
  readonly size?: ModalSize;
  readonly onPointerDownOutside?: ComponentProps<typeof DialogPrimitive.Content>['onPointerDownOutside'];
  readonly onCloseAutoFocus?: ComponentProps<typeof DialogPrimitive.Content>['onCloseAutoFocus'];
};

function StandardHeader({ title, description, actions }: { readonly title: string; readonly description: string; readonly actions: ReactNode }) {
  return (
    <header className="flex min-h-11 shrink-0 flex-wrap items-center gap-2 border-b px-3 py-1.5">
      <ModalTitle className="text-sm font-semibold text-foreground">{title}</ModalTitle>
      <ModalDescription className="sr-only">{description}</ModalDescription>
      <div className="flex min-w-0 flex-1 flex-wrap items-center gap-1">{actions}</div>
      <ModalClose className="inline-flex size-7 cursor-pointer touch-target pointer-coarse:size-8 items-center justify-center rounded-sm text-muted-foreground hover:bg-secondary hover:text-foreground focus-visible:outline-2 focus-visible:outline-primary">
        <XIcon className="size-4" />
        <span className="sr-only">Close</span>
      </ModalClose>
    </header>
  );
}

/**
 * A modal: a compact header (title, a screen-reader description, the caller's controls and Close) over a body that
 * fills the rest. Esc or Close dismisses it; it fades in and out with the shared opacity-only `motion-fade`.
 */
export function Modal({ open, onOpenChange, children, size = 'full', onPointerDownOutside, onCloseAutoFocus, ...heading }: ModalProps) {
  return (
    <DialogPrimitive.Root open={open} onOpenChange={onOpenChange}>
      <DialogPrimitive.Portal>
        <DialogPrimitive.Overlay
          data-slot="modal-overlay"
          className={cn('motion-fade fixed inset-0 z-50 bg-black/50', (size === 'settings' || size === 'settings-wide') && 'left-[var(--workspace-left)]')}
        />
        <DialogPrimitive.Content
          data-slot="modal"
          data-size={size}
          onPointerDownOutside={onPointerDownOutside}
          onCloseAutoFocus={onCloseAutoFocus}
          className={cn(
            'motion-fade fixed z-50 flex flex-col outline-none',
            size !== 'full' && floatingSurface,
            CONTENT[size],
          )}
        >
          {heading.header === undefined ? <StandardHeader title={heading.title} description={heading.description} actions={heading.actions} /> : heading.header}
          <div className={cn('flex min-h-0 flex-1 flex-col', size === 'dialog' && 'overflow-y-auto')}>{children}</div>
        </DialogPrimitive.Content>
      </DialogPrimitive.Portal>
    </DialogPrimitive.Root>
  );
}

interface ConfirmModalProps {
  readonly open: boolean;
  readonly title: string;
  readonly message: ReactNode;
  readonly action: string;
  /** Defaults to true (solid red); pass false for a non-destructive primary confirmation. */
  readonly destructive?: boolean | undefined;
  readonly onConfirm: () => void;
  readonly onCancel: () => void;
}

/** Asks before a change that loses something (deleting, resetting, dropping unsaved edits); Cancel has the focus first. */
export function ConfirmModal({ open, title, message, action, destructive = true, onConfirm, onCancel }: ConfirmModalProps) {
  return (
    <Modal size="dialog" open={open} onOpenChange={(next) => !next && onCancel()} title={title} description={typeof message === 'string' ? message : title}>
      <div role="alertdialog" aria-label={title} className="flex flex-col gap-4 p-4">
        {typeof message === 'string' ? <p className="text-sm">{message}</p> : <div className="text-sm">{message}</div>}
        <div className="flex justify-end gap-2">
          <Button autoFocus variant="outline" size="sm" onClick={onCancel}>Cancel</Button>
          <Button variant={destructive ? 'destructive' : 'primary'} size="sm" onClick={onConfirm}>{action}</Button>
        </div>
      </div>
    </Modal>
  );
}
