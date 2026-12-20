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
const FALLBACK_SHEET_EXTENT_PX = 320;
const HEADER_DRAG_IGNORE = 'button, a, input, textarea, select, [role="button"]';
const TEXT_FIELD_IGNORE = 'input, textarea, select, [contenteditable="true"], [contenteditable=""]';
// A pannable canvas (the Workflows editor's ReactFlow) owns its own drags; a sheet must never capture them.
const PAN_SURFACE_IGNORE = '.react-flow';

interface SheetDrag {
  readonly pointerId: number;
  readonly startX: number;
  readonly startY: number;
  readonly startTime: number;
  readonly target: EventTarget | null;
  locked: boolean;
  moved: boolean;
}

function matchesSelector(target: EventTarget | null, selector: string): boolean {
  return target instanceof Element && target.closest(selector) !== null;
}

function hasScrolledAncestor(target: EventTarget | null, boundary: HTMLElement): boolean {
  let node = target instanceof Element ? target : null;
  while (node && node !== boundary) {
    if (node.scrollTop > 0) return true;
    node = node.parentElement;
  }
  return boundary.scrollTop > 0;
}

function findSheetOverlay(el: HTMLElement | null): HTMLElement | null {
  if (!el) return null;
  let sibling = el.previousElementSibling;
  while (sibling) {
    if (sibling instanceof HTMLElement && (sibling.dataset.slot === 'sheet-overlay' || sibling.dataset.slot === 'modal-overlay')) return sibling;
    sibling = sibling.previousElementSibling;
  }
  return null;
}

function clearOverlayMotion(overlay: HTMLElement | null) {
  if (!overlay) return;
  overlay.style.opacity = '';
  overlay.style.transition = '';
}

function clearSheetMotion(el: HTMLDivElement | null, overlay?: HTMLElement | null) {
  if (el) {
    el.style.transform = '';
    el.style.transition = '';
  }
  clearOverlayMotion(overlay ?? findSheetOverlay(el));
}

function releaseForDismiss(el: HTMLDivElement | null, overlay: HTMLElement | null) {
  // Keep dragged transform/opacity so the from-less close keyframes glide on from the release state.
  if (el) el.style.transition = '';
  if (overlay) overlay.style.transition = '';
}

/**
 * Settles a still-running open slide/fade so the inline drag transform/opacity win at once (`backwards` fill leaves no
 * effect once finished). Finishing rather than setting inline `animation: none` matters twice over: clearing `none`
 * while open would replay the open keyframes after every snap-back, and leaving it set would make Radix Presence read
 * `animationName: none` on a later close and unmount without the close slide.
 */
function settleOpenAnimations(el: HTMLElement, overlay: HTMLElement | null) {
  for (const node of overlay ? [el, overlay] : [el]) {
    for (const animation of node.getAnimations?.() ?? []) animation.finish();
  }
}

function sheetDragOpacity(edge: SwipeEdge, el: HTMLElement, offset: number): string {
  const rect = el.getBoundingClientRect();
  const extent = edge === 'left' ? rect.width : rect.height;
  const range = extent > 0 ? extent : FALLBACK_SHEET_EXTENT_PX;
  const progress = Math.min(1, Math.max(0, Math.abs(offset) / range));
  return String(Number((1 - progress).toFixed(3)));
}

function applyDragStyles(el: HTMLDivElement, overlay: HTMLElement | null, edge: SwipeEdge, offset: number) {
  el.style.transition = 'none';
  el.style.transform = swipeTransform(edge, offset);
  if (overlay) {
    overlay.style.transition = 'none';
    overlay.style.opacity = sheetDragOpacity(edge, el, offset);
  }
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

function tryLockVerticalDown(drag: SheetDrag, event: ReactPointerEvent<HTMLElement>, el: HTMLElement): 'locked' | 'pending' | 'abort' {
  const absX = Math.abs(event.clientX - drag.startX);
  const dy = event.clientY - drag.startY;
  const absY = Math.abs(dy);
  if (absX < AXIS_LOCK_PX && absY < AXIS_LOCK_PX) return 'pending';
  if (dy <= 0 || absX >= absY || hasScrolledAncestor(drag.target, el) || hasScrolledAncestor(event.target, el)) return 'abort';
  drag.locked = true;
  capturePointer(event.currentTarget, event.pointerId);
  return 'locked';
}

function canStartDrag(edge: SwipeEdge, event: ReactPointerEvent<HTMLElement>, el: HTMLElement): { readonly start: boolean; readonly locked: boolean } {
  if (edge === 'bottom' && matchesSelector(event.target, '[data-slot="sheet-head"]')) {
    return { start: !matchesSelector(event.target, HEADER_DRAG_IGNORE), locked: true };
  }
  if (matchesSelector(event.target, TEXT_FIELD_IGNORE) || matchesSelector(event.target, PAN_SURFACE_IGNORE)) return { start: false, locked: false };
  if (edge === 'bottom' && hasScrolledAncestor(event.target, el)) return { start: false, locked: false };
  return { start: true, locked: false };
}

function hasPendingMotion(el: HTMLDivElement, overlay: HTMLElement | null): boolean {
  const sheetDirty = el.style.transform !== '' || el.style.transition !== '';
  const overlayDirty = overlay !== null && (overlay.style.opacity !== '' || overlay.style.transition !== '');
  return sheetDirty || overlayDirty;
}

export function useSheetSwipe(edge: SwipeEdge | null, onOpenChange: ((open: boolean) => void) | undefined) {
  const contentRef = useRef<HTMLDivElement | null>(null);
  const overlayRef = useRef<HTMLElement | null>(null);
  const dragRef = useRef<SheetDrag | null>(null);
  const cleanupRef = useRef<(() => void) | null>(null);

  const clearReset = useCallback(() => {
    cleanupRef.current?.();
    cleanupRef.current = null;
  }, []);

  // React nulls refs before useEffect cleanup on unmount, so clear inline styles as the node detaches.
  const setContentRef = useCallback((el: HTMLDivElement | null) => {
    if (el === null && contentRef.current !== null) {
      clearSheetMotion(contentRef.current, overlayRef.current);
      overlayRef.current = null;
    }
    contentRef.current = el;
    if (el !== null) overlayRef.current = findSheetOverlay(el);
  }, []);

  useEffect(() => {
    if (!edge) {
      dragRef.current = null;
      clearReset();
      clearSheetMotion(contentRef.current, overlayRef.current);
    }
    return () => {
      dragRef.current = null;
      clearReset();
      clearSheetMotion(contentRef.current, overlayRef.current);
    };
  }, [edge, clearReset]);

  const snapBack = useCallback((el: HTMLDivElement) => {
    clearReset();
    const overlay = overlayRef.current ?? findSheetOverlay(el);
    overlayRef.current = overlay;
    el.style.transition = 'transform var(--overlay-open) var(--ease-drawer-open)';
    el.style.transform = 'translate3d(0, 0, 0)';
    if (overlay && (overlay.style.opacity !== '' || overlay.style.transition !== '')) {
      overlay.style.transition = 'opacity var(--overlay-open) var(--ease-drawer-open)';
      overlay.style.opacity = '1';
    }
    const finish = () => {
      clearReset();
      clearSheetMotion(el, overlay);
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

  const dismiss = (el: HTMLDivElement | null, overlay: HTMLElement | null) => {
    clearReset();
    releaseForDismiss(el, overlay);
    onOpenChange?.(false);
    if (!el) return;
    // A controlled parent may refuse the close (e.g. a dirty-form guard); re-check before the next frame paints.
    const frame = window.requestAnimationFrame(() => {
      cleanupRef.current = null;
      if (el.isConnected && el.dataset.state === 'open') snapBack(el);
    });
    cleanupRef.current = () => window.cancelAnimationFrame(frame);
  };

  const onPointerDown = (event: ReactPointerEvent<HTMLElement>) => {
    const el = contentRef.current;
    if (!edge || !el || dragRef.current !== null || event.button > 0) return;
    // React bubbles a portalled child sheet's pointerdown up through this sheet's handlers; only the sheet that really
    // contains the target in the DOM may start a drag, or it would steal the child's pointer capture.
    if (!(event.target instanceof Node) || !el.contains(event.target)) return;
    // The bottom sheet head captures at once (skipping buttons/inputs). Non-header content and the left drawer only
    // capture once a drag locks past AXIS_LOCK_PX; a still tap never locks and keeps its click.
    const { start, locked } = canStartDrag(edge, event, el);
    if (!start) return;
    clearReset();
    overlayRef.current = findSheetOverlay(el);
    dragRef.current = { pointerId: event.pointerId, startX: event.clientX, startY: event.clientY, startTime: performance.now(), target: event.target, locked, moved: false };
    if (locked) capturePointer(event.currentTarget, event.pointerId);
  };

  const onPointerMove = (event: ReactPointerEvent<HTMLElement>) => {
    const drag = dragRef.current;
    const el = contentRef.current;
    if (!edge || !drag || drag.pointerId !== event.pointerId || !el) return;
    if (!drag.locked) {
      const lock = edge === 'left' ? tryLockHorizontal(drag, event) : tryLockVerticalDown(drag, event, el);
      if (lock === 'abort') dragRef.current = null;
      if (lock !== 'locked') return;
    }
    const overlay = overlayRef.current ?? findSheetOverlay(el);
    overlayRef.current = overlay;
    if (!drag.moved) {
      drag.moved = true;
      settleOpenAnimations(el, overlay);
    }
    applyDragStyles(el, overlay, edge, swipeOffset(edge, drag, event));
  };

  const finishDrag = (event: ReactPointerEvent<HTMLElement>, cancelled: boolean) => {
    const drag = dragRef.current;
    if (!edge || !drag || drag.pointerId !== event.pointerId) return;
    dragRef.current = null;
    if (!drag.locked) return;
    releasePointer(event.currentTarget, event.pointerId);
    const el = contentRef.current;
    const overlay = overlayRef.current ?? findSheetOverlay(el);
    const distance = cancelled ? 0 : Math.abs(swipeOffset(edge, drag, event));
    if (!cancelled && shouldDismissSheet(distance, performance.now() - drag.startTime)) {
      dismiss(el, overlay);
      return;
    }
    if (el && hasPendingMotion(el, overlay)) snapBack(el);
  };

  const dragProps = edge ? {
    onPointerDown,
    onPointerMove,
    onPointerUp: (event: ReactPointerEvent<HTMLElement>) => finishDrag(event, false),
    onPointerCancel: (event: ReactPointerEvent<HTMLElement>) => finishDrag(event, true),
  } : {};

  return { contentRef: setContentRef, dragProps };
}
