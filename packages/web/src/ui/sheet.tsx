import * as SheetPrimitive from '@radix-ui/react-dialog';
import { XIcon } from 'lucide-react';
import type { ComponentProps } from 'react';
import { cn } from './cn';

export function Sheet(props: ComponentProps<typeof SheetPrimitive.Root>) {
  return <SheetPrimitive.Root data-slot="sheet" {...props} />;
}

export function SheetTrigger(props: ComponentProps<typeof SheetPrimitive.Trigger>) {
  return <SheetPrimitive.Trigger data-slot="sheet-trigger" {...props} />;
}

/** A bottom sheet: full width, up to 92% of the screen tall, rounded at the top. */
const BOTTOM_SHEET = 'inset-x-0 bottom-0 top-auto w-full max-h-[92vh] overflow-y-auto rounded-t-lg border-t';

/**
 * Below `md` every side is the one bottom sheet (callers scope their widths to `md:` so they never fight it); from
 * `md` up, `right` and `left` are side drawers. Motion for each is in tokens.css, keyed on `data-side`.
 */
const SIDES = {
  right: 'max-md:inset-x-0 max-md:bottom-0 max-md:top-auto max-md:w-full max-md:max-h-[92vh] max-md:overflow-y-auto max-md:rounded-t-lg max-md:border-t max-md:pb-[env(safe-area-inset-bottom)] md:inset-y-0 md:right-0 md:h-full md:w-3/4 md:max-w-md md:border-l',
  left: 'max-md:inset-x-0 max-md:bottom-0 max-md:top-auto max-md:w-full max-md:max-h-[92vh] max-md:overflow-y-auto max-md:rounded-t-lg max-md:border-t max-md:pb-[env(safe-area-inset-bottom)] md:inset-y-0 md:left-0 md:h-full md:w-3/4 md:max-w-sm md:border-r',
  bottom: `${BOTTOM_SHEET} pb-[max(1rem,env(safe-area-inset-bottom))]`,
} as const;

export function SheetClose(props: ComponentProps<typeof SheetPrimitive.Close>) {
  return <SheetPrimitive.Close data-slot="sheet-close" {...props} />;
}

export function SheetContent({
  className,
  children,
  side = 'right',
  hideClose = false,
  ...props
}: ComponentProps<typeof SheetPrimitive.Content> & {
  readonly side?: keyof typeof SIDES;
  /** A sheet that lays out its own close control (`SheetClose`) leaves out the default corner one. */
  readonly hideClose?: boolean;
}) {
  return (
    <SheetPrimitive.Portal>
      <SheetPrimitive.Overlay
        data-slot="sheet-overlay"
        className="motion-fade fixed inset-0 z-50 bg-black/55"
      />
      <SheetPrimitive.Content
        data-slot="sheet-content"
        data-side={side}
        className={cn(
          'motion-sheet fixed z-50 flex flex-col gap-4 bg-background shadow-lg',
          SIDES[side],
          className,
        )}
        {...props}
      >
        {children}
        {!hideClose && (
          <SheetPrimitive.Close className="absolute top-4 right-4 rounded-sm opacity-70 transition-opacity outline-none hover:opacity-100 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary disabled:pointer-events-none">
            <XIcon className="size-4" />
            <span className="sr-only">Close</span>
          </SheetPrimitive.Close>
        )}
      </SheetPrimitive.Content>
    </SheetPrimitive.Portal>
  );
}

export function SheetHeader({ className, ...props }: ComponentProps<'div'>) {
  return <div data-slot="sheet-header" className={cn('flex flex-col gap-1.5 p-4', className)} {...props} />;
}

export function SheetTitle({ className, ...props }: ComponentProps<typeof SheetPrimitive.Title>) {
  return <SheetPrimitive.Title data-slot="sheet-title" className={cn('font-semibold text-foreground', className)} {...props} />;
}

export function SheetDescription({ className, ...props }: ComponentProps<typeof SheetPrimitive.Description>) {
  return <SheetPrimitive.Description data-slot="sheet-description" className={cn('text-sm text-muted-foreground', className)} {...props} />;
}
