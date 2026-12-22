import * as DialogPrimitive from '@radix-ui/react-dialog';
import type { ComponentProps, ReactNode } from 'react';
import { Icon } from '../components/relay/Icon';
import { useBackDismiss } from '../layouts/nav';
import { Button } from './button';
import { cn } from './cn';
import { useIsOpen } from './presence';
import { useSheetSwipe } from './sheet';
import { BELOW_MD, useMediaQuery } from './use-media-query';

/**
 * `full` fills the viewport (file, HTML and image previews); `dialog` is a centred window card for forms and confirmations
 * (a draggable rounded-top bottom sheet below `md`);
 * `settings` and `settings-wide` are System settings' window card, centred on the available workspace from `md` up
 * (and a 94dvh rounded-top draggable bottom sheet below it).
 */
type ModalSize = 'full' | 'dialog' | 'settings' | 'settings-wide';

const SETTINGS_CARD =
  'inset-x-0 bottom-0 top-auto h-[94dvh] w-full overflow-hidden rounded-t-lg border border-b-0 border-raised-edge bg-background pb-[env(safe-area-inset-bottom)] shadow-window md:inset-y-6 md:right-6 md:left-[calc(var(--workspace-left)+1.5rem)] md:mx-auto md:h-auto md:w-auto md:rounded-lg md:border-b md:pb-0 md:transition-[max-width] md:duration-[var(--overlay-open)] md:ease-[var(--ease-modal-in)]';

const CONTENT: Readonly<Record<ModalSize, string>> = {
  full: 'inset-0 bg-background',
  dialog: 'inset-4 m-auto h-fit max-h-[85dvh] w-[calc(100vw-2rem)] max-w-lg overflow-hidden rounded-lg border border-raised-edge bg-background shadow-window max-md:inset-x-0 max-md:bottom-0 max-md:top-auto max-md:m-0 max-md:max-h-[94dvh] max-md:w-full max-md:max-w-none max-md:rounded-b-none max-md:border-b-0 max-md:pb-[env(safe-area-inset-bottom)]',
  settings: `${SETTINGS_CARD} md:max-w-[55rem]`,
  'settings-wide': `${SETTINGS_CARD} md:max-w-[77.5rem]`,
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

/** The standard header (an optional icon, a title over an optional subtitle, a screen-reader description, the caller's controls and Close), or the caller's own, which then renders the title, description and Close itself. */
type ModalHeading =
  | { readonly title: string; readonly description: string; readonly icon?: ReactNode; readonly subtitle?: ReactNode; readonly actions?: ReactNode; readonly header?: undefined }
  | { readonly header: Exclude<ReactNode, undefined>; readonly title?: undefined; readonly description?: undefined; readonly icon?: undefined; readonly subtitle?: undefined; readonly actions?: undefined };

type ModalProps = ModalHeading & {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly children: ReactNode;
  readonly size?: ModalSize;
  /** A bar held below the scrolling body (`dialog`), for the actions that must stay reachable. */
  readonly footer?: ReactNode;
  readonly onPointerDownOutside?: ComponentProps<typeof DialogPrimitive.Content>['onPointerDownOutside'];
  readonly onCloseAutoFocus?: ComponentProps<typeof DialogPrimitive.Content>['onCloseAutoFocus'];
};

type StandardHeaderProps = Pick<Extract<ModalHeading, { readonly title: string }>, 'title' | 'description' | 'icon' | 'subtitle' | 'actions'> & {
  /** A `full` window reaches the top of the screen, so its header clears a standalone PWA's status bar. */
  readonly safeTop: boolean;
};

/** One row that never wraps: the title block gives way (truncating), the actions and Close keep their width. */
function StandardHeader({ title, description, icon, subtitle, actions, safeTop }: StandardHeaderProps) {
  const hasActions = actions !== undefined && actions !== null && actions !== false;
  return (
    <header
      className={cn(
        'flex shrink-0 flex-nowrap items-center gap-2 border-b border-hairline px-4',
        safeTop ? 'min-h-[calc(3rem+env(safe-area-inset-top))] pt-[env(safe-area-inset-top)] md:min-h-[calc(3.25rem+env(safe-area-inset-top))]' : 'min-h-12 md:min-h-13',
      )}
    >
      {icon}
      <div className="min-w-0 flex-1">
        <ModalTitle className="truncate text-sm font-semibold text-foreground">{title}</ModalTitle>
        {subtitle === undefined ? null : <div data-slot="modal-subtitle" className="truncate font-mono text-xs text-muted-foreground">{subtitle}</div>}
      </div>
      <ModalDescription className="sr-only">{description}</ModalDescription>
      {hasActions && (
        <>
          <div data-slot="modal-actions" className="flex shrink-0 items-center justify-end gap-1">{actions}</div>
          <span aria-hidden className="h-4 w-px shrink-0 bg-hairline" />
        </>
      )}
      <ModalClose className="inline-flex size-7 shrink-0 cursor-pointer touch-target pointer-coarse:size-8 items-center justify-center rounded-sm text-muted-foreground hover:bg-secondary hover:text-foreground focus-visible:outline-2 focus-visible:outline-primary">
        <Icon name="x" size={16} />
        <span className="sr-only">Close</span>
      </ModalClose>
    </header>
  );
}

/** Back closes a phone's full-screen viewer only: the card sizes include the URL-backed Settings and Add project. */
function useViewerBackDismiss(open: boolean, phone: boolean, size: ModalSize, onOpenChange: (open: boolean) => void): void {
  useBackDismiss(open && phone && size === 'full', () => onOpenChange(false));
}

/**
 * A modal window: a compact single-row header over a body that fills the rest. Esc or Close dismisses it; `full` fades with `motion-fade`, while cards use `motion-modal` (and,
 * below `md`, dialogs and settings cards become draggable bottom sheets).
 */
export function Modal({ open: wanted, onOpenChange, children, size = 'full', footer, onPointerDownOutside, onCloseAutoFocus, ...heading }: ModalProps) {
  const isSettings = size === 'settings' || size === 'settings-wide';
  const isDialog = size === 'dialog';
  const open = useIsOpen(wanted);
  const phone = useMediaQuery(BELOW_MD);
  useViewerBackDismiss(open, phone, size, onOpenChange);
  const { contentRef, dragProps } = useSheetSwipe((isSettings || isDialog) && phone ? 'bottom' : null, onOpenChange);
  const head = heading.header === undefined ? <StandardHeader {...heading} safeTop={size === 'full'} /> : heading.header;
  return (
    <DialogPrimitive.Root open={open} onOpenChange={onOpenChange}>
      <DialogPrimitive.Portal>
        <DialogPrimitive.Overlay
          data-slot="modal-overlay"
          className={cn(
            'motion-fade fixed inset-0 z-50 bg-black/48 backdrop-blur-[3px]',
            isSettings && 'left-[var(--workspace-left)]',
          )}
        />
        <DialogPrimitive.Content
          ref={contentRef}
          {...dragProps}
          data-slot="modal"
          data-size={size}
          onPointerDownOutside={onPointerDownOutside}
          onCloseAutoFocus={onCloseAutoFocus}
          className={cn(
            size === 'full' ? 'motion-fade' : 'motion-modal',
            'fixed z-50 flex flex-col outline-none',
            CONTENT[size],
          )}
        >
          {isDialog ? (
            <div data-slot="sheet-head" className="flex shrink-0 flex-col">
              <span aria-hidden className="mx-auto mt-2 h-1 w-9 rounded-full bg-selected md:hidden" />
              {head}
            </div>
          ) : head}
          <div className={cn('flex min-h-0 flex-1 flex-col', isDialog && 'overflow-y-auto overscroll-contain')}>{children}</div>
          {footer === undefined ? null : <footer className="flex shrink-0 items-center gap-2 border-t border-hairline px-4 py-3 max-md:pb-5 md:justify-end">{footer}</footer>}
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
