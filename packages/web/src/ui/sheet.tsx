import * as SheetPrimitive from '@radix-ui/react-dialog';
import { useCallback, useEffect, useRef, type ComponentProps, type PointerEvent as ReactPointerEvent } from 'react';
import { flushSync } from 'react-dom';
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

const BOTTOM_DISMISS_RATIO = 0.5;
const DISMISS_DISTANCE_PX = 84;
const FLICK_MIN_DISTANCE_PX = 24;
const FLICK_VELOCITY_PX_PER_MS = 0.55;
const BOTTOM_FLICK_MIN_DISTANCE_PX = 32;
/** Only movement this recent counts towards a bottom sheet's release velocity. */
const VELOCITY_WINDOW_MS = 100;
/** A flick shortens the exit to match its speed, but never below this. */
const FLICK_MIN_GLIDE_MS = 80;
const AXIS_LOCK_PX = 6;
const SNAP_BACK_CLEAR_MS = 280;
const FALLBACK_OPEN_MS = 260;
const FALLBACK_SHEET_EXTENT_PX = 320;
const FALLBACK_CLOSE_MS = 220;
const DISMISS_TIMEOUT_BUFFER_MS = 40;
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
  /** Read once at pointerdown, so a move never forces layout. */
  readonly extent: number;
  locked: boolean;
  /** Moves applied since the lock. */
  moves: number;
  /** Recent positions, oldest first, trimmed to `VELOCITY_WINDOW_MS`. */
  samples: DragSample[];
}

interface DragSample {
  readonly time: number;
  readonly offset: number;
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
  overlay.style.animation = '';
  overlay.style.visibility = '';
}

/** The drawer's content, faded apart from its opaque surface; a modal has none. */
function findSheetInner(el: HTMLElement | null): HTMLElement | null {
  return el?.querySelector<HTMLElement>(':scope > [data-slot="sheet-inner"]') ?? null;
}

function clearSheetMotion(el: HTMLDivElement | null, overlay?: HTMLElement | null) {
  if (el) {
    const inner = findSheetInner(el);
    if (inner) {
      inner.style.opacity = '';
      inner.style.transition = '';
    }
    el.style.transform = '';
    el.style.transition = '';
    el.style.animation = '';
    el.style.visibility = '';
    el.style.opacity = '';
  }
  clearOverlayMotion(overlay ?? findSheetOverlay(el));
}

/**
 * Settles a still-running open slide/fade so the inline drag transform/opacity win at once (`backwards` fill leaves no
 * effect once finished). Finishing rather than setting inline `animation: none` matters twice over: clearing `none`
 * while open would replay the open keyframes after every snap-back, and leaving it set would make Radix Presence read
 * `animationName: none` on a later close and unmount without the close slide.
 */
function settleOpenAnimations(el: HTMLElement, overlay: HTMLElement | null) {
  for (const node of [el, overlay, findSheetInner(el)]) {
    if (!node) continue;
    for (const animation of node.getAnimations?.() ?? []) animation.finish();
  }
}

function parseDurationMs(raw: string): number | null {
  const value = raw.trim().toLowerCase();
  if (!value) return null;
  const isMs = value.endsWith('ms');
  if (!isMs && !value.endsWith('s')) return null;
  const n = Number.parseFloat(value.slice(0, isMs ? -2 : -1));
  return Number.isFinite(n) && n >= 0 ? (isMs ? n : n * 1000) : null;
}

function readToken(el: HTMLElement, name: string): string {
  return window.getComputedStyle?.(el).getPropertyValue(name).trim() ?? '';
}

function readDurationMs(el: HTMLElement, token: '--overlay-open' | '--overlay-close'): number {
  if (window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) return 0;
  return parseDurationMs(readToken(el, token)) ?? (token === '--overlay-open' ? FALLBACK_OPEN_MS : FALLBACK_CLOSE_MS);
}

function sheetExtent(edge: SwipeEdge, el: HTMLElement): number {
  const rect = el.getBoundingClientRect();
  const extent = edge === 'left' ? rect.width : rect.height;
  return extent > 0 ? extent : FALLBACK_SHEET_EXTENT_PX;
}

function dismissDurationMs(el: HTMLElement, distance: number, extent: number, flickVelocity: number): number {
  const baseMs = readDurationMs(el, '--overlay-close');
  if (baseMs === 0) return 0;
  const remaining = Math.min(1, Math.max(0, (extent - distance) / extent));
  const scaledMs = Math.round(baseMs * remaining);
  if (flickVelocity < FLICK_VELOCITY_PX_PER_MS) return scaledMs;
  return Math.min(scaledMs, Math.max(FLICK_MIN_GLIDE_MS, Math.round((extent - distance) / flickVelocity)));
}

function sheetDragOpacity(offset: number, extent: number): string {
  const progress = Math.min(1, Math.max(0, Math.abs(offset) / extent));
  return String(Number((1 - progress).toFixed(3)));
}

/** Content fades from 1 to this as its drawer leaves; matches `sheet-content-out` in tokens.css. */
const INNER_MIN_OPACITY = 0.1;

function innerDragOpacity(offset: number, extent: number): string {
  const progress = Math.min(1, Math.max(0, Math.abs(offset) / extent));
  return String(Number((1 - (1 - INNER_MIN_OPACITY) * progress).toFixed(3)));
}

function applyDragStyles(el: HTMLDivElement, overlay: HTMLElement | null, edge: SwipeEdge, offset: number, extent: number) {
  el.style.transition = 'none';
  el.style.transform = swipeTransform(edge, offset);
  const inner = findSheetInner(el);
  if (inner) {
    inner.style.transition = 'none';
    inner.style.opacity = innerDragOpacity(offset, extent);
  }
  if (overlay) {
    overlay.style.transition = 'none';
    overlay.style.opacity = sheetDragOpacity(offset, extent);
  }
}

interface Glide {
  readonly transform: string;
  /** `null` leaves the scrim alone. */
  readonly opacity: string | null;
  readonly innerOpacity: string;
  readonly durationMs: number;
  readonly cssDuration: string;
  readonly ease: '--ease-drawer-open' | '--ease-drawer-close';
  readonly timeoutMs: number;
}

/**
 * Glides the sheet and scrim from their current inline styles to the target and calls `done` once, returning the cancel.
 * The target is written inline at once, so cancelling a finished glide changes nothing on screen. WAAPI needs no forced
 * reflow to pin its first frame; a CSS transition stands in where `animate` is missing.
 */
function startGlide(el: HTMLDivElement, overlay: HTMLElement | null, glide: Glide, done: () => void): () => void {
  const scrim = glide.opacity === null ? null : overlay;
  const animations: Animation[] = [];
  const onEnd = (event: TransitionEvent) => {
    if (event.target === el && event.propertyName === 'transform') done();
  };
  const move = (node: HTMLElement, property: 'transform' | 'opacity', from: string, to: string) => {
    if (typeof node.animate !== 'function') {
      node.style.transition = `${property} ${glide.cssDuration} var(${glide.ease})`;
      node.style[property] = to;
      return;
    }
    const easing = readToken(el, glide.ease) || 'ease';
    node.style.transition = 'none';
    node.style[property] = to;
    animations.push(node.animate([{ [property]: from }, { [property]: to }], { duration: glide.durationMs, easing, fill: 'forwards' }));
  };
  move(el, 'transform', el.style.transform || 'translate3d(0, 0, 0)', glide.transform);
  if (scrim && glide.opacity !== null) move(scrim, 'opacity', scrim.style.opacity || '1', glide.opacity);
  const inner = findSheetInner(el);
  if (inner) move(inner, 'opacity', inner.style.opacity || '1', glide.innerOpacity);
  const [first] = animations;
  if (first) first.onfinish = done;
  else el.addEventListener('transitionend', onEnd);
  const timer = window.setTimeout(done, glide.timeoutMs);
  return () => {
    window.clearTimeout(timer);
    el.removeEventListener('transitionend', onEnd);
    for (const animation of animations) {
      animation.onfinish = null;
      animation.cancel();
    }
  };
}

/** Keeps a dismissed sheet and its scrim unseen until Radix removes them, without the close keyframes replaying. */
function hideDismissed(el: HTMLElement, overlay: HTMLElement | null, transform: string) {
  el.style.transform = transform;
  for (const node of overlay ? [el, overlay] : [el]) {
    node.style.transition = '';
    node.style.animation = 'none';
    node.style.visibility = 'hidden';
    node.style.opacity = '0';
  }
}

/** Undoes `hideDismissed` after a refused close, at the offset it was hidden at and with the scrim still clear. */
function revealRefused(el: HTMLElement, overlay: HTMLElement | null) {
  el.style.opacity = '';
  for (const node of overlay ? [el, overlay] : [el]) {
    node.style.animation = '';
    node.style.visibility = '';
  }
  // Giving the keyframes their name back restarts them, so finish them before the snap-back glide.
  settleOpenAnimations(el, overlay);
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

function recordSample(drag: SheetDrag, offset: number) {
  const time = performance.now();
  drag.moves += 1;
  drag.samples = [...drag.samples.filter((sample) => time - sample.time <= VELOCITY_WINDOW_MS), { time, offset }];
}

/**
 * Downward speed at release, over the recent unbroken run of downward movement: an earlier slow drag does not dilute a
 * closing flick, a finger that rested reads as still, and one that turned back up reads as 0. With at most one move
 * there is no run to measure, so the whole gesture's average stands in.
 */
function releaseVelocity(drag: SheetDrag, offset: number): number {
  const now = performance.now();
  const last = drag.samples.at(-1);
  if (last && offset < last.offset) return 0;
  if (drag.moves <= 1) return offset / Math.max(1, now - drag.startTime);
  let from: DragSample = { time: now, offset };
  for (let index = drag.samples.length - 1; index >= 0; index -= 1) {
    const sample = drag.samples[index]!;
    if (now - sample.time > VELOCITY_WINDOW_MS || sample.offset > from.offset) break;
    from = sample;
  }
  return (offset - from.offset) / Math.max(1, now - from.time);
}

function shouldDismissSheet(edge: SwipeEdge, distance: number, velocity: number, extent: number): boolean {
  const fast = velocity >= FLICK_VELOCITY_PX_PER_MS;
  if (edge === 'bottom') return distance >= extent * BOTTOM_DISMISS_RATIO || (fast && distance >= BOTTOM_FLICK_MIN_DISTANCE_PX);
  return distance >= DISMISS_DISTANCE_PX || (fast && distance >= FLICK_MIN_DISTANCE_PX);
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
  // True only while an exit glide is pending; a new pointerdown must not cancel it, or the modal would stay open
  // fully translated with a transparent scrim, blocking all interaction.
  const dismissingRef = useRef(false);
  // The node a swipe closed: its hidden styles must outlive the detach, or it would flash back before removal.
  const dismissedRef = useRef<HTMLElement | null>(null);

  const clearReset = useCallback(() => {
    cleanupRef.current?.();
    cleanupRef.current = null;
    dismissingRef.current = false;
  }, []);

  // React nulls refs before useEffect cleanup on unmount, so clear inline styles and pending timers as the node detaches.
  const setContentRef = useCallback((el: HTMLDivElement | null) => {
    if (el === null && contentRef.current !== null) {
      clearReset();
      if (dismissedRef.current !== contentRef.current) clearSheetMotion(contentRef.current, overlayRef.current);
      overlayRef.current = null;
    }
    contentRef.current = el;
    if (el !== null) overlayRef.current = findSheetOverlay(el);
  }, [clearReset]);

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
    if (dismissedRef.current === el) revealRefused(el, overlay);
    dismissedRef.current = null;
    const durationMs = readDurationMs(el, '--overlay-open');
    if (durationMs === 0) {
      clearSheetMotion(el, overlay);
      return;
    }
    const scrimDirty = overlay !== null && (overlay.style.opacity !== '' || overlay.style.transition !== '');
    const glide: Glide = { transform: 'translate3d(0, 0, 0)', opacity: scrimDirty ? '1' : null, innerOpacity: '1', durationMs, cssDuration: 'var(--overlay-open)', ease: '--ease-drawer-open', timeoutMs: SNAP_BACK_CLEAR_MS };
    cleanupRef.current = startGlide(el, overlay, glide, () => {
      clearReset();
      clearSheetMotion(el, overlay);
    });
  }, [clearReset]);

  const dismiss = (el: HTMLDivElement | null, overlay: HTMLElement | null, swipeEdge: SwipeEdge, offset: number, extent: number, flickVelocity: number) => {
    clearReset();
    if (!el) {
      onOpenChange?.(false);
      return;
    }
    const transform = swipeTransform(swipeEdge, swipeEdge === 'left' ? -extent : extent);
    const finalize = () => {
      clearReset();
      // Already closed another way mid-glide (Escape, parent): Radix owns the exit now; never close twice.
      if (el.dataset.state !== 'open') return;
      dismissedRef.current = el;
      hideDismissed(el, overlay, transform);
      // A glide ends just before the frame's rAF callbacks, but React would commit the close in a later task, so the
      // check below would take every accepted close for a refused one. Commit it now.
      flushSync(() => onOpenChange?.(false));
      if (!el.isConnected || el.dataset.state !== 'open') return;
      // A controlled parent may refuse the close (e.g. a dirty-form guard); re-check before the next frame paints.
      const frame = window.requestAnimationFrame(() => {
        cleanupRef.current = null;
        if (el.isConnected && el.dataset.state === 'open') snapBack(el);
      });
      cleanupRef.current = () => window.cancelAnimationFrame(frame);
    };
    const durationMs = dismissDurationMs(el, Math.abs(offset), extent, flickVelocity);
    if (durationMs === 0) {
      finalize();
      return;
    }
    const glide: Glide = { transform, opacity: '0', innerOpacity: String(INNER_MIN_OPACITY), durationMs, cssDuration: `${durationMs}ms`, ease: '--ease-drawer-close', timeoutMs: durationMs + DISMISS_TIMEOUT_BUFFER_MS };
    cleanupRef.current = startGlide(el, overlay, glide, finalize);
    dismissingRef.current = true;
  };

  const onPointerDown = (event: ReactPointerEvent<HTMLElement>) => {
    const el = contentRef.current;
    if (!edge || !el || dragRef.current !== null || dismissingRef.current || event.button > 0) return;
    // React bubbles a portalled child sheet's pointerdown up through this sheet's handlers; only the sheet that really
    // contains the target in the DOM may start a drag, or it would steal the child's pointer capture.
    if (!(event.target instanceof Node) || !el.contains(event.target)) return;
    // The bottom sheet head captures at once (skipping buttons/inputs). Non-header content and the left drawer only
    // capture once a drag locks past AXIS_LOCK_PX; a still tap never locks and keeps its click.
    const { start, locked } = canStartDrag(edge, event, el);
    if (!start) return;
    clearReset();
    overlayRef.current = findSheetOverlay(el);
    dragRef.current = { pointerId: event.pointerId, startX: event.clientX, startY: event.clientY, startTime: performance.now(), target: event.target, extent: sheetExtent(edge, el), locked, moves: 0, samples: [] };
    dragRef.current.samples.push({ time: dragRef.current.startTime, offset: 0 });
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
    if (drag.moves === 0) settleOpenAnimations(el, overlay);
    const offset = swipeOffset(edge, drag, event);
    recordSample(drag, offset);
    applyDragStyles(el, overlay, edge, offset, drag.extent);
  };

  const finishDrag = (event: ReactPointerEvent<HTMLElement>, cancelled: boolean) => {
    const drag = dragRef.current;
    if (!edge || !drag || drag.pointerId !== event.pointerId) return;
    dragRef.current = null;
    if (!drag.locked) return;
    releasePointer(event.currentTarget, event.pointerId);
    const el = contentRef.current;
    const overlay = overlayRef.current ?? findSheetOverlay(el);
    if (!cancelled && release(el, overlay, edge, drag, swipeOffset(edge, drag, event))) return;
    if (el && hasPendingMotion(el, overlay)) snapBack(el);
  };

  /** True when the release closes the sheet; otherwise it rests where the finger let go, ready to snap back. */
  const release = (el: HTMLDivElement | null, overlay: HTMLElement | null, swipeEdge: SwipeEdge, drag: SheetDrag, offset: number): boolean => {
    // Both glides start from the inline position, so put it where the finger let go.
    if (drag.moves > 0 && el) applyDragStyles(el, overlay, swipeEdge, offset, drag.extent);
    const distance = Math.abs(offset);
    const velocity = swipeEdge === 'bottom' ? releaseVelocity(drag, offset) : distance / Math.max(1, performance.now() - drag.startTime);
    if (!shouldDismissSheet(swipeEdge, distance, velocity, drag.extent)) return false;
    dismiss(el, overlay, swipeEdge, offset, drag.extent, swipeEdge === 'bottom' ? velocity : 0);
    return true;
  };

  const dragProps = edge ? {
    onPointerDown,
    onPointerMove,
    onPointerUp: (event: ReactPointerEvent<HTMLElement>) => finishDrag(event, false),
    onPointerCancel: (event: ReactPointerEvent<HTMLElement>) => finishDrag(event, true),
  } : {};

  return { contentRef: setContentRef, dragProps };
}
