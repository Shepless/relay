import { useCallback, useRef, useState, type PointerEvent, type ReactNode } from 'react';
import { cn } from '../../ui/cn';
import { IconButton } from './Button';

type Point = { x: number; y: number };
type View = { zoom: number; pan: Point };
const initial: View = { zoom: 1, pan: { x: 0, y: 0 } };
const minZoom = 0.25;
const maxZoom = 8;

export function clampZoom(zoom: number) {
  return Math.min(maxZoom, Math.max(minZoom, zoom));
}

// One notch is typically 100 pixels or three lines. Limit even a page to one
// notch, and make opposite wheel movements cancel at any magnification.
export function wheelZoomFactor(deltaY: number, deltaMode = 0) {
  const notches = deltaMode === 1 ? deltaY / 3 : deltaMode === 2 ? deltaY : deltaY / 100;
  return 1.12 ** -Math.max(-1, Math.min(1, notches));
}

export function zoomAroundPoint(view: View, targetZoom: number, anchor: Point, destination = anchor): View {
  const zoom = clampZoom(targetZoom);
  const ratio = zoom / view.zoom;
  return {
    zoom,
    pan: {
      x: destination.x - (anchor.x - view.pan.x) * ratio,
      y: destination.y - (anchor.y - view.pan.y) * ratio,
    },
  };
}

function midpoint(a: Point, b: Point): Point {
  return { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
}

export function pinchStep(view: View, a: Point, b: Point, nextA: Point, nextB: Point): View {
  const before = Math.hypot(a.x - b.x, a.y - b.y);
  const after = Math.hypot(nextA.x - nextB.x, nextA.y - nextB.y);
  const factor = before && after ? after / before : 1;
  return zoomAroundPoint(view, view.zoom * factor, midpoint(a, b), midpoint(nextA, nextB));
}

function localPoint(element: HTMLElement, event: { clientX: number; clientY: number }): Point {
  const rect = element.getBoundingClientRect();
  return { x: event.clientX - rect.left, y: event.clientY - rect.top };
}

export function useZoomPan() {
  const [view, setView] = useState(initial);
  const surface = useRef<HTMLDivElement | null>(null);
  const pointers = useRef(new Map<number, Point>());
  const pinchStart = useRef<{ view: View; a: Point; b: Point } | null>(null);

  const ref = useCallback((element: HTMLDivElement | null) => {
    if (!element) return;
    surface.current = element;
    const wheel = (event: WheelEvent) => {
      event.preventDefault();
      const anchor = localPoint(element, event);
      const { deltaMode, deltaY } = event;
      const factor = wheelZoomFactor(deltaY, deltaMode);
      setView(current => zoomAroundPoint(current, current.zoom * factor, anchor));
    };
    element.addEventListener('wheel', wheel, { passive: false });
    return () => {
      element.removeEventListener('wheel', wheel);
      pointers.current.clear();
      pinchStart.current = null;
      surface.current = null;
    };
  }, []);

  function scale(factor: number) {
    const element = surface.current;
    if (!element) return;
    const center = { x: element.clientWidth / 2, y: element.clientHeight / 2 };
    setView(current => zoomAroundPoint(current, current.zoom * factor, center));
  }

  function onPointerDown(event: PointerEvent<HTMLDivElement>) {
    if (event.button !== 0 || pointers.current.size >= 2) return;
    event.currentTarget.setPointerCapture?.(event.pointerId);
    pointers.current.set(event.pointerId, localPoint(event.currentTarget, event));
    const [a, b] = pointers.current.values();
    if (a && b) pinchStart.current = { view, a, b };
  }

  function onPointerMove(event: PointerEvent<HTMLDivElement>) {
    const active = pointers.current;
    const previous = active.get(event.pointerId);
    if (!previous) return;
    const next = localPoint(event.currentTarget, event);
    active.set(event.pointerId, next);
    const start = pinchStart.current;
    if (start) {
      // Measure from the start so clamping between finger events cannot change the final scale.
      const [a, b] = active.values();
      if (a && b) setView(pinchStep(start.view, start.a, start.b, a, b));
    } else {
      setView(current => zoomAroundPoint(current, current.zoom, previous, next));
    }
  }

  function finish(event: PointerEvent<HTMLDivElement>) {
    if (!pointers.current.delete(event.pointerId)) return;
    pinchStart.current = null;
    const target = event.currentTarget;
    if (target.hasPointerCapture?.(event.pointerId)) target.releasePointerCapture(event.pointerId);
  }

  return {
    ...view,
    reset: () => setView(initial),
    zoomIn: () => scale(1.25),
    zoomOut: () => scale(1 / 1.25),
    surfaceProps: { ref, onPointerDown, onPointerMove, onPointerUp: finish, onPointerCancel: finish, onLostPointerCapture: finish },
  };
}

type Controller = ReturnType<typeof useZoomPan>;

export function ZoomPanControls({ controller }: { controller: Controller }) {
  const { zoom, zoomOut, zoomIn, reset } = controller;
  return (
    <div role="group" aria-label="Zoom" className="flex items-center gap-1 pointer-coarse:gap-3">
      <IconButton size="sm" label="Zoom out" icon="minus" disabled={zoom <= minZoom} onClick={zoomOut} />
      <span className="w-11 text-center text-xs tabular-nums">{Math.round(zoom * 100)}%</span>
      <IconButton size="sm" label="Zoom in" icon="plus" disabled={zoom >= maxZoom} onClick={zoomIn} />
      <IconButton size="sm" label="Reset" icon="rotate-ccw" onClick={reset} />
    </div>
  );
}

/** Share the controller with ZoomPanControls in a header or enable floating controls here. */
export function ZoomPanSurface({ controller, floatingControls = false, className, children }: {
  controller: Controller;
  floatingControls?: boolean;
  className?: string;
  children: ReactNode;
}) {
  const { pan, zoom, surfaceProps } = controller;
  return (
    <div className={cn('relative size-full min-h-0 min-w-0', className)}>
      <div {...surfaceProps} className="absolute inset-0 cursor-grab touch-none overflow-hidden select-none active:cursor-grabbing"
        onDragStart={event => event.preventDefault()}>
        <div className="size-full origin-top-left" style={{ transform: `translate(${pan.x}px, ${pan.y}px) scale(${zoom})` }}>
          {children}
        </div>
      </div>
      {floatingControls && (
        <div className="absolute right-3 bottom-3 rounded-full border border-border bg-popover/90 p-1.5 shadow-sm">
          <ZoomPanControls controller={controller} />
        </div>
      )}
    </div>
  );
}
