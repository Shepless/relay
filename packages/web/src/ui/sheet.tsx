import * as SheetPrimitive from '@radix-ui/react-dialog';
import { useCallback, useEffect, useRef, type ComponentProps, type PointerEvent as ReactPointerEvent } from 'react';
import { cn } from './cn';
import { floatingSurface } from './popover';

export function Sheet(props: ComponentProps<typeof SheetPrimitive.Root>) {
  return <SheetPrimitive.Root data-slot="sheet" {...props} />;
}

/** A bottom sheet: full width, up to 90% of the screen tall, rounded at the top. */
const BOTTOM_SHEET = 'inset-x-0 bottom-0 top-auto w-full max-h-[90dvh] overflow-y-auto rounded-t-lg border-t';

/**
 * Below `md` `right` and `bottom` are the one bottom sheet (callers scope their widths to `md:` so they never fight it); from
 * `md` up, `right` is a side drawer. `left` is a full-height slide-over drawer at every width. Motion for each is in tokens.css, keyed on `data-side`.
 */
const SIDES = {
  right: 'max-md:inset-x-0 max-md:bottom-0 max-md:top-auto max-md:w-full max-md:max-h-[90dvh] max-md:overflow-y-auto max-md:rounded-t-lg max-md:border-t max-md:pb-[env(safe-area-inset-bottom)] md:inset-y-0 md:right-0 md:h-full md:w-3/4 md:max-w-md md:border-l',
  left: 'inset-y-0 left-0 h-full w-[min(20rem,calc(100vw-3.5rem))] border-r pb-[env(safe-area-inset-bottom)]',
  bottom: `${BOTTOM_SHEET} pb-[max(1rem,env(safe-area-inset-bottom))]`,
} as const;

export function SheetClose(props: ComponentProps<typeof SheetPrimitive.Close>) {
  return <SheetPrimitive.Close data-slot="sheet-close" {...props} />;
}

/** The drawer shell: scrim, docked panel and motion. It draws no chrome of its own; `relay/Sheet` lays out the header and its close. */
export function SheetContent({ className, children, side = 'right', ...props }: ComponentProps<typeof SheetPrimitive.Content> & { readonly side?: keyof typeof SIDES }) {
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
          floatingSurface,
          'motion-sheet bg-background supports-[backdrop-filter]:bg-background fixed z-50 flex flex-col gap-4',
          SIDES[side],
          className,
        )}
        {...props}
      >
        {children}
      </SheetPrimitive.Content>
    </SheetPrimitive.Portal>
  );
}

export function SheetTitle({ className, ...props }: ComponentProps<typeof SheetPrimitive.Title>) {
  return <SheetPrimitive.Title data-slot="sheet-title" className={cn('font-semibold text-foreground', className)} {...props} />;
}

type SwipeEdge = 'bottom' | 'left';

const DISMISS_DISTANCE_PX = 84;
const FLICK_MIN_DISTANCE_PX = 24;
const FLICK_VELOCITY_PX_PER_MS = 0.55;
const AXIS_LOCK_PX = 6;
const SNAP_BACK_CLEAR_MS = 280;
const INTERACTIVE_DRAG_IGNORE = 'button, a, input, textarea, select, [role="button"]';

interface SheetDrag {
  readonly pointerId: number;
  readonly startX: number;
  readonly startY: number;
  readonly startTime: number;
  locked: boolean;
}

function isInteractiveDragTarget(target: EventTarget | null): boolean {
  return target instanceof Element && target.closest(INTERACTIVE_DRAG_IGNORE) !== null;
}

function clearSheetMotion(el: HTMLDivElement | null) {
  if (!el) return;
  el.style.transform = '';
  el.style.transition = '';
}

function capturePointer(target: HTMLElement, pointerId: number) {
  try {
    target.setPointerCapture?.(pointerId);
  } catch {
    // Synthetic pointers in tests or cancelled touches have no active pointer capture handle.
  }
}

function releasePointer(target: HTMLElement, pointerId: number) {
  try {
    if (target.hasPointerCapture?.(pointerId)) target.releasePointerCapture(pointerId);
  } catch {
    // Browser may already have released capture before pointerup/pointercancel.
  }
}

function shouldDismissSheet(distance: number, elapsedMs: number): boolean {
  return distance >= DISMISS_DISTANCE_PX || (distance >= FLICK_MIN_DISTANCE_PX && distance / Math.max(1, elapsedMs) >= FLICK_VELOCITY_PX_PER_MS);
}

function swipeOffset(edge: SwipeEdge, drag: SheetDrag, event: ReactPointerEvent<HTMLElement>): number {
  return edge === 'left' ? Math.min(0, event.clientX - drag.startX) : Math.max(0, event.clientY - drag.startY);
}

function swipeTransform(edge: SwipeEdge, offset: number): string {
  return edge === 'left' ? `translate3d(${offset}px, 0, 0)` : `translate3d(0, ${offset}px, 0)`;
}

function tryLockHorizontal(drag: SheetDrag, event: ReactPointerEvent<HTMLElement>): 'locked' | 'pending' | 'abort' {
  const absX = Math.abs(event.clientX - drag.startX);
  const absY = Math.abs(event.clientY - drag.startY);
  if (absX < AXIS_LOCK_PX && absY < AXIS_LOCK_PX) return 'pending';
  if (absY >= absX) return 'abort';
  drag.locked = true;
  capturePointer(event.currentTarget, event.pointerId);
  return 'locked';
}

export function useSheetSwipe(edge: SwipeEdge | null, onOpenChange: ((open: boolean) => void) | undefined) {
  const contentRef = useRef<HTMLDivElement | null>(null);
  const dragRef = useRef<SheetDrag | null>(null);
  const cleanupRef = useRef<(() => void) | null>(null);

  const clearReset = useCallback(() => {
    cleanupRef.current?.();
    cleanupRef.current = null;
  }, []);

  // React nulls refs before useEffect cleanup on unmount, so clear inline styles as the node detaches.
  const setContentRef = useCallback((el: HTMLDivElement | null) => {
    if (el === null && contentRef.current !== null) clearSheetMotion(contentRef.current);
    contentRef.current = el;
  }, []);

  useEffect(() => {
    if (!edge) {
      dragRef.current = null;
      clearReset();
      clearSheetMotion(contentRef.current);
    }
    return () => {
      dragRef.current = null;
      clearReset();
      clearSheetMotion(contentRef.current);
    };
  }, [edge, clearReset]);

  const snapBack = useCallback((el: HTMLDivElement) => {
    clearReset();
    el.style.transition = 'transform var(--overlay-open) var(--ease-drawer-open)';
    el.style.transform = 'translate3d(0, 0, 0)';
    const finish = () => {
      clearReset();
      clearSheetMotion(el);
    };
    const onEnd = (event: TransitionEvent) => {
      if (event.target === el && event.propertyName === 'transform') finish();
    };
    const timer = window.setTimeout(finish, SNAP_BACK_CLEAR_MS);
    el.addEventListener('transitionend', onEnd);
    cleanupRef.current = () => {
      window.clearTimeout(timer);
      el.removeEventListener('transitionend', onEnd);
    };
  }, [clearReset]);

  const onPointerDown = (event: ReactPointerEvent<HTMLElement>) => {
    if (!edge || dragRef.current !== null || event.button > 0) return;
    // The bottom handle captures at once, so its buttons must be skipped. The left drawer is mostly buttons and only
    // captures once a drag locks horizontally past AXIS_LOCK_PX; a still tap never locks and keeps its click.
    const locked = edge === 'bottom';
    if (locked && isInteractiveDragTarget(event.target)) return;
    clearReset();
    dragRef.current = { pointerId: event.pointerId, startX: event.clientX, startY: event.clientY, startTime: performance.now(), locked };
    if (locked) capturePointer(event.currentTarget, event.pointerId);
  };

  const onPointerMove = (event: ReactPointerEvent<HTMLElement>) => {
    const drag = dragRef.current;
    const el = contentRef.current;
    if (!edge || !drag || drag.pointerId !== event.pointerId || !el) return;
    if (!drag.locked) {
      const lock = tryLockHorizontal(drag, event);
      if (lock === 'abort') dragRef.current = null;
      if (lock !== 'locked') return;
    }
    el.style.transition = 'none';
    el.style.transform = swipeTransform(edge, swipeOffset(edge, drag, event));
  };

  const finishDrag = (event: ReactPointerEvent<HTMLElement>, cancelled: boolean) => {
    const drag = dragRef.current;
    if (!edge || !drag || drag.pointerId !== event.pointerId) return;
    dragRef.current = null;
    if (!drag.locked) return;
    releasePointer(event.currentTarget, event.pointerId);
    const el = contentRef.current;
    const distance = cancelled ? 0 : Math.abs(swipeOffset(edge, drag, event));
    if (!cancelled && shouldDismissSheet(distance, performance.now() - drag.startTime)) {
      // Keep the dragged offset: the from-less `sheet-out-*` keyframes play on from it, and setContentRef clears it on unmount.
      clearReset();
      onOpenChange?.(false);
      return;
    }
    if (el && (el.style.transform !== '' || el.style.transition !== '')) snapBack(el);
  };

  const dragProps = edge ? {
    onPointerDown,
    onPointerMove,
    onPointerUp: (event: ReactPointerEvent<HTMLElement>) => finishDrag(event, false),
    onPointerCancel: (event: ReactPointerEvent<HTMLElement>) => finishDrag(event, true),
  } : {};

  return { contentRef: setContentRef, dragProps };
}
