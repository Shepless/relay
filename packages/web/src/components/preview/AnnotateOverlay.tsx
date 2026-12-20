import { useEffect, useState, type PointerEvent } from 'react';
import { cn } from '../../ui/cn';
import { IconButton } from '../relay/Button';
import { Icon } from '../relay/Icon';
import { SegmentedControl } from '../relay/SegmentedControl';
import { StatusDot } from '../relay/Status';
import type { AnnotateSession, Pin } from './useAnnotation';

/** Temporary local tool union until Slice 2 removes Pick | Box UI state. */
export type Tool = 'pick' | 'box';

/** A drag shorter than this on either side is a stray tap, not a box. */
const MIN_BOX = 8;

/** What the owner can use now: without the Dev Bridge only the box works, so a pick request falls back to it. */
const effectiveTool = (tool: Tool, connected: boolean): Tool => (connected ? tool : 'box');

/** Pick element | Draw box. Pick is disabled while the Dev Bridge is off; each segment is named for assistive tech even when only its icon shows. */
export function ToolSwitch({ tool, connected, onChange, size }: { readonly tool: Tool; readonly connected: boolean; readonly onChange: (tool: Tool) => void; readonly size: 'sm' | 'md'; }) {
  return (
    <SegmentedControl
      aria-label="Annotation tool"
      size={size}
      value={effectiveTool(tool, connected)}
      onValueChange={(next) => onChange(next === 'pick' ? 'pick' : 'box')}
      items={[
        { value: 'pick', disabled: !connected, label: <><Icon name="mouse-pointer" size={14} /><span className="sr-only">Pick element</span></> },
        { value: 'box', label: <><Icon name="box-select" size={14} /><span className="sr-only">Draw box</span></> },
      ]}
    />
  );
}

/** The Dev Bridge's state as a dot, named once for assistive tech. */
export function BridgeDot({ connected }: { readonly connected: boolean }) {
  const label = connected ? 'Dev bridge connected' : 'Dev bridge off';
  return <span role="img" aria-label={label} title={label}><StatusDot tone={connected ? 'completed' : 'archived'} /></span>;
}

interface Draft {
  readonly x: number;
  readonly y: number;
  readonly x2: number;
  readonly y2: number;
}

const boxOf = (draft: Draft) => ({ x: Math.min(draft.x, draft.x2), y: Math.min(draft.y, draft.y2), width: Math.abs(draft.x2 - draft.x), height: Math.abs(draft.y2 - draft.y) });

const labelOf = (pin: Pin): string => pin.selector ?? `box ${Math.round(pin.rect.width)} × ${Math.round(pin.rect.height)}`;

/** One numbered pin and the outline of what it marks; the pin is the only part that takes the pointer. */
function PinMark({ pin, phone, selected, onSelect }: { readonly pin: Pin; readonly phone: boolean; readonly selected: boolean; readonly onSelect: () => void }) {
  const { x, y, width, height } = pin.rect;
  return (
    <div className="pointer-events-none absolute" style={{ left: x, top: y, width, height }}>
      <div className={cn('absolute inset-0 rounded-sm border-2 border-dashed border-primary bg-primary/10', selected && 'bg-primary/20')} />
      <button
        type="button"
        aria-label={`Pin ${pin.n}, ${labelOf(pin)}`}
        aria-pressed={selected}
        onClick={onSelect}
        className={cn('pointer-events-auto absolute top-0 left-0 grid -translate-x-1/2 -translate-y-1/2 place-items-center rounded-full bg-primary text-xs font-medium text-primary-foreground tabular-nums focus-visible:outline-2 focus-visible:outline-ring', phone ? 'size-7' : 'size-6', selected && 'ring-2 ring-ring')}
      >
        {pin.n}
      </button>
      {pin.mode === 'box' ? (
        <span className="caption absolute top-full left-0 mt-1 rounded-sm bg-card px-1.5 py-0.5 whitespace-nowrap tabular-nums text-foreground shadow-sm">{Math.round(width)} × {Math.round(height)}</span>
      ) : (
        <span className="code absolute top-full left-0 mt-1 max-w-full truncate rounded-sm bg-card px-1.5 py-0.5 text-foreground shadow-sm">{pin.selector ?? 'element'}</span>
      )}
    </div>
  );
}

/** Dev Bridge state and what it caught, in one line (the floating pill's text). */
function BridgeLine({ session }: { readonly session: AnnotateSession }) {
  if (!session.connected) return <span className="caption truncate">Dev Bridge off · draw boxes</span>;
  const errors = session.consoleErrors.length + session.networkErrors.length;
  return (
    <span className="caption flex min-w-0 items-center gap-1 truncate">
      <span className="truncate">Dev bridge{session.route === null ? '' : ` · ${session.route}`}</span>
      {errors > 0 ? <span className="shrink-0 text-destructive">· {errors} {errors === 1 ? 'error' : 'errors'}</span> : null}
    </span>
  );
}

interface OverlayProps {
  readonly session: AnnotateSession;
  readonly tool: Tool;
  readonly onTool: (tool: Tool) => void;
  /** Why the last send failed. */
  readonly error: string | null;
}

/**
 * The layer over the framed page: drag out a box (any page) or, with the Dev Bridge on, click an element; each becomes a
 * numbered pin. It fills the frame, so a pin's coordinates are the page's own viewport coordinates.
 */
export function AnnotateOverlay({ session, tool: chosenTool, onTool, error }: OverlayProps) {
  const { annotation, connected, phone, setPicker, onExit } = session;
  const tool = effectiveTool(chosenTool, connected);
  const [draft, setDraft] = useState<Draft | null>(null);
  // the picker listens inside the page only while it is the chosen tool and another pin fits, and is switched off when
  // the layer goes; a full set would otherwise leave it highlighting and swallowing clicks that place() drops
  const picking = tool === 'pick' && !annotation.full;
  useEffect(() => {
    setPicker(picking);
    return () => setPicker(false);
  }, [picking, setPicker]);
  const at = (event: PointerEvent) => {
    const bounds = annotation.surface.current?.getBoundingClientRect();
    return { x: event.clientX - (bounds?.left ?? 0), y: event.clientY - (bounds?.top ?? 0) };
  };
  const down = (event: PointerEvent) => {
    event.currentTarget.setPointerCapture?.(event.pointerId);
    const point = at(event);
    setDraft({ ...point, x2: point.x, y2: point.y });
  };
  const move = (event: PointerEvent) => {
    const point = at(event);
    setDraft((now) => (now === null ? now : { ...now, x2: point.x, y2: point.y }));
  };
  const up = (event: PointerEvent) => {
    if (draft === null) return;
    const point = at(event);
    const rect = boxOf({ ...draft, x2: point.x, y2: point.y });
    setDraft(null);
    if (rect.width >= MIN_BOX && rect.height >= MIN_BOX) annotation.place({ mode: 'box', rect, selector: null, text: null });
  };
  const live = draft === null ? null : boxOf(draft);
  return (
    <div ref={annotation.surface} data-annotate-surface className="pointer-events-none absolute inset-0 z-10 overflow-hidden">
      {tool === 'box' && !annotation.full ? (
        <div data-annotate-capture className="pointer-events-auto absolute inset-0 cursor-crosshair touch-none" onPointerDown={down} onPointerMove={move} onPointerUp={up} onPointerCancel={() => setDraft(null)} />
      ) : null}
      {annotation.pins.map((pin) => (
        <PinMark key={pin.n} pin={pin} phone={phone} selected={annotation.selected === pin.n} onSelect={() => annotation.select(pin.n)} />
      ))}
      {live === null ? null : <div className="pointer-events-none absolute rounded-sm border-2 border-dashed border-primary bg-primary/10" style={{ left: live.x, top: live.y, width: live.width, height: live.height }} />}
      {phone ? null : (
        <div role="toolbar" aria-label="Annotate mode" className="pointer-events-auto absolute top-3 left-1/2 z-10 flex max-w-[calc(100%-2rem)] -translate-x-1/2 items-center gap-2 rounded-full border border-primary/45 bg-card py-1 pr-1 pl-2 shadow-lg">
          <ToolSwitch tool={chosenTool} connected={connected} onChange={onTool} size="sm" />
          <BridgeDot connected={connected} />
          <BridgeLine session={session} />
          <IconButton icon="x" label="Exit annotate" size="sm" onClick={onExit} />
        </div>
      )}
      {/* on a phone the pin sheet owns the bottom edge (and stacks above this layer), so the error sits at the top */}
      {error === null ? null : <p role="alert" className={cn('small pointer-events-auto absolute z-10 rounded-md border border-destructive/45 bg-card px-3 py-2 text-destructive shadow-lg', phone ? 'inset-x-3 top-3' : 'bottom-3 left-3')}>{error}</p>}
    </div>
  );
}
