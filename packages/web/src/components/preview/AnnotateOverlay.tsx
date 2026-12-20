import { useEffect, useState, type CSSProperties, type KeyboardEvent, type PointerEvent, type WheelEvent } from 'react';
import { cn } from '../../ui/cn';
import { Button, IconButton } from '../relay/Button';
import type { AnnotateSession, Pin } from './useAnnotation';

/** A drag shorter than this on either side is treated as a click (element pick or point pin). */
const MIN_BOX = 8;

const POP_WIDTH = 280;
const POP_HEIGHT = 112;
const POP_GAP = 10;
const POP_MARGIN = 12;
const POP_BOTTOM_CLEAR = 72;

interface Draft {
  readonly x: number;
  readonly y: number;
  readonly x2: number;
  readonly y2: number;
}

const boxOf = (draft: Draft) => ({
  x: Math.min(draft.x, draft.x2),
  y: Math.min(draft.y, draft.y2),
  width: Math.abs(draft.x2 - draft.x),
  height: Math.abs(draft.y2 - draft.y),
});

const isBox = (rect: { readonly width: number; readonly height: number }): boolean =>
  rect.width >= MIN_BOX && rect.height >= MIN_BOX;

function popoverLeft(rect: Pin['rect'], width: number): number {
  const right = rect.x + rect.width + POP_GAP;
  if (right + POP_WIDTH + POP_MARGIN <= width) return right;
  const left = rect.x - POP_WIDTH - POP_GAP;
  if (left >= POP_MARGIN) return left;
  return Math.max(POP_MARGIN, Math.min(rect.x, width - POP_WIDTH - POP_MARGIN));
}

function popoverStyle(rect: Pin['rect'], bounds: { readonly width: number; readonly height: number } | null): CSSProperties {
  if (bounds === null || bounds.width <= 0 || bounds.height <= 0) {
    return { left: Math.max(POP_MARGIN, rect.x + rect.width + POP_GAP), top: Math.max(POP_MARGIN, rect.y) };
  }
  const maxTop = Math.max(POP_MARGIN, bounds.height - POP_HEIGHT - POP_BOTTOM_CLEAR);
  return {
    left: popoverLeft(rect, bounds.width),
    top: Math.max(POP_MARGIN, Math.min(rect.y, maxTop)),
  };
}

/** One numbered pin and the outline of what it marks; no selector or dimension badges hang below it. */
function PinMark({ pin, selected, onSelect }: { readonly pin: Pin; readonly selected: boolean; readonly onSelect: () => void }) {
  const { x, y, width, height } = pin.rect;
  return (
    <div className="pointer-events-none absolute" style={{ left: x, top: y, width, height }}>
      <div
        className={cn(
          'absolute inset-0 rounded-sm bg-selection',
          selected ? 'border-[1.5px] border-solid border-primary ring-[3px] ring-primary/18' : 'border-[1.5px] border-dashed border-primary',
        )}
      />
      <button
        type="button"
        aria-label={selected ? `Pin ${pin.n}, selected` : `Pin ${pin.n}`}
        aria-pressed={selected}
        onClick={onSelect}
        className="touch-target pointer-events-auto absolute top-0 left-0 grid size-[22px] -translate-x-1/2 -translate-y-1/2 place-items-center rounded-full bg-primary text-xs font-semibold text-primary-foreground tabular-nums shadow-md ring-2 ring-foreground focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
      >
        {pin.n}
      </button>
    </div>
  );
}

interface PopoverProps {
  readonly pin: Pin;
  readonly style: CSSProperties;
  readonly onUpdate: (note: string) => void;
  readonly onRemove: () => void;
  readonly onDone: () => void;
}

/** Desktop's floating `280px` comment popover anchored beside the active pin. */
function DesktopPinPopover({ pin, style, onUpdate, onRemove, onDone }: PopoverProps) {
  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      onDone();
      return;
    }
    if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
      event.preventDefault();
      onDone();
    }
  };
  return (
    <div
      role="dialog"
      aria-modal="false"
      aria-label={`Feedback ${pin.n}`}
      style={style}
      className="pointer-events-auto absolute z-20 flex w-70 max-w-[calc(100%-24px)] flex-col gap-2 rounded-[12px] border border-raised-edge bg-composer p-2.5 text-foreground shadow-glass"
    >
      <div className="flex items-start gap-2">
        <span className="mt-0.5 grid size-5 shrink-0 place-items-center rounded-full bg-primary text-[11px] font-semibold text-primary-foreground tabular-nums">
          {pin.n}
        </span>
        <textarea
          autoFocus
          aria-label={`Feedback for pin ${pin.n}`}
          rows={2}
          placeholder="Add feedback…"
          value={pin.note}
          onChange={(event) => onUpdate(event.target.value)}
          onKeyDown={onKeyDown}
          className="min-h-[38px] min-w-0 flex-1 resize-none border-0 bg-transparent p-0.5 text-[13px] leading-[18px] text-foreground placeholder:text-muted-foreground focus-visible:outline-none"
        />
      </div>
      <div className="flex items-center gap-1">
        <span className="text-[11px] text-muted-foreground">↵ Done · ⇧↵ new line</span>
        <span className="min-w-0 flex-1" />
        <IconButton icon="trash-2" label={`Remove pin ${pin.n}`} size="sm" onClick={onRemove} />
        <Button variant="primary" size="sm" icon="check" onClick={onDone}>Done</Button>
      </div>
    </div>
  );
}

/** Tracks the surface box size so the floating popover stays clamped inside the preview pane. */
function useSurfaceBounds(session: AnnotateSession, active: boolean) {
  const [bounds, setBounds] = useState<{ readonly width: number; readonly height: number } | null>(null);
  useEffect(() => {
    const node = session.annotation.surface.current;
    if (!active || node === null) return undefined;
    const measure = () => {
      const rect = node.getBoundingClientRect();
      setBounds({ width: rect.width, height: rect.height });
    };
    measure();
    if (typeof ResizeObserver !== 'function') return undefined;
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    return () => observer.disconnect();
  }, [session.annotation.surface, active, session.annotation.selected]);
  return bounds;
}

/** True for a text field, select or rich editor, whose own Escape (clear, cancel) must not end feedback mode. */
function isEditable(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  return target.isContentEditable || target.matches('input, textarea, select');
}

/**
 * Escape collapses the open pin, then leaves feedback mode. It listens on `document` in the bubble phase: Radix layers
 * (Logs sheet, dialogs, menus) take Escape first in `document` capture and mark it handled, and FullScreenStage's
 * `window` bubble listener still runs after this one, so an open pin collapses before fullscreen closes.
 */
function useEscapeHandler(session: AnnotateSession, escapeExits: boolean) {
  const { annotation: { select, selected, surface }, onExit } = session;
  useEffect(() => {
    const onKey = (event: globalThis.KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented) return;
      if (isEditable(event.target) && !surface.current?.contains(event.target as Node)) return;
      if (selected !== null) {
        event.preventDefault();
        select(null);
      } else if (escapeExits) {
        event.preventDefault();
        onExit();
      }
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [select, selected, surface, escapeExits, onExit]);
}

interface OverlayProps {
  readonly session: AnnotateSession;
  /** False while desktop fullscreen owns Escape for exiting fullscreen before leaving feedback mode. */
  readonly escapeExits: boolean;
}

/**
 * The unified click-or-drag feedback layer over the framed page: clicking (`< 8px`) picks an element via the Dev Bridge
 * (or drops a point pin immediately/on miss); dragging (`>= 8px`) places a dashed region box.
 */
export function AnnotateOverlay({ session, escapeExits }: OverlayProps) {
  const { annotation, connected, phone, hoverAt, pickAt, scrollBy, setPicker } = session;
  const [draft, setDraft] = useState<Draft | null>(null);
  const selectedPin = annotation.pins.find((each) => each.n === annotation.selected);
  const bounds = useSurfaceBounds(session, !phone && selectedPin !== undefined);

  useEscapeHandler(session, escapeExits);

  // Keep the iframe's legacy click-swallowing picker off and clear any stale hover ring on exit or when full.
  useEffect(() => {
    setPicker(false);
    return () => hoverAt(-1, -1, true);
  }, [setPicker, hoverAt]);

  useEffect(() => {
    if (annotation.full) hoverAt(-1, -1, true);
  }, [annotation.full, hoverAt]);

  const at = (event: PointerEvent) => {
    const rect = annotation.surface.current?.getBoundingClientRect();
    return { x: event.clientX - (rect?.left ?? 0), y: event.clientY - (rect?.top ?? 0) };
  };
  const down = (event: PointerEvent) => {
    if (event.button !== 0) return;
    event.currentTarget.setPointerCapture?.(event.pointerId);
    if (connected) hoverAt(-1, -1, true);
    const point = at(event);
    setDraft({ ...point, x2: point.x, y2: point.y });
  };
  const move = (event: PointerEvent) => {
    const point = at(event);
    if (draft !== null) {
      setDraft((now) => (now === null ? now : { ...now, x2: point.x, y2: point.y }));
      return;
    }
    if (connected && !phone && event.pointerType !== 'touch') hoverAt(point.x, point.y);
  };
  const up = (event: PointerEvent) => {
    if (draft === null) return;
    const point = at(event);
    const rect = boxOf({ ...draft, x2: point.x, y2: point.y });
    setDraft(null);
    if (isBox(rect)) annotation.place({ mode: 'box', rect, selector: null, text: null });
    else if (connected) pickAt(point.x, point.y);
    else annotation.placePoint(point.x, point.y);
  };
  const onWheel = (event: WheelEvent) => {
    if (connected) scrollBy(event.deltaX, event.deltaY);
  };
  const liveBox = draft === null ? null : boxOf(draft);
  const showLive = liveBox !== null && isBox(liveBox);

  return (
    <div ref={annotation.surface} data-annotate-surface className="pointer-events-none absolute inset-0 z-10 overflow-hidden">
      {annotation.full ? null : (
        <div
          data-annotate-capture
          className="pointer-events-auto absolute inset-0 cursor-crosshair touch-none"
          onPointerDown={down}
          onPointerMove={move}
          onPointerUp={up}
          onPointerLeave={() => { if (connected) hoverAt(-1, -1, true); }}
          onPointerCancel={() => setDraft(null)}
          onWheel={onWheel}
        />
      )}
      {annotation.pins.map((pin) => (
        <PinMark key={pin.n} pin={pin} selected={annotation.selected === pin.n} onSelect={() => annotation.select(pin.n)} />
      ))}
      {showLive ? (
        <div
          className="pointer-events-none absolute rounded-sm border-[1.5px] border-dashed border-primary bg-selection"
          style={{ left: liveBox.x, top: liveBox.y, width: liveBox.width, height: liveBox.height }}
        />
      ) : null}
      {!phone && selectedPin !== undefined ? (
        <DesktopPinPopover
          key={selectedPin.n}
          pin={selectedPin}
          style={popoverStyle(selectedPin.rect, bounds)}
          onUpdate={(note) => annotation.update(selectedPin.n, { note })}
          onRemove={() => annotation.remove(selectedPin.n)}
          onDone={() => annotation.select(null)}
        />
      ) : null}
    </div>
  );
}
