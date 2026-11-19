import { useEffect, useRef, useState, type PointerEvent as ReactPointerEvent, type ReactNode } from 'react';
import { fitTo, zoomAt, type Look, type Placed, type PlacedGroup } from './layout';
import { Icon } from '../ui';

/**
 * A canvas of boxes and arrows, placed by `layoutGraph` or `layoutGroups`. Drag the background to move around, scroll or
 * pinch to zoom, and use the buttons to zoom or to fit the whole picture. Each box is drawn by the
 * caller; clicking one picks it. Boxes are not moved by hand: where they sit says what follows what.
 */
export function Graph<N, G = never>({ placed, groups = [], picked, onPick, render, renderGroup, label, wheel = 'ctrl' }: { placed: Placed<N>; groups?: PlacedGroup<G>[]; picked?: string; onPick(id: string): void; render(data: N): ReactNode; renderGroup?(data: G): ReactNode; label: string; /** 'zoom': the wheel zooms (a canvas that is the whole page). 'ctrl': the wheel scrolls the page as usual, and zooms with Ctrl or a pinch (a canvas inside a longer page). */ wheel?: 'zoom' | 'ctrl' }) {
  const box = useRef<HTMLDivElement>(null);
  const [look, setLook] = useState<Look>({ x: 0, y: 0, k: 1 });
  const [dragging, setDragging] = useState(false);
  const drag = useRef<{ x: number; y: number; moved: boolean } | undefined>(undefined);
  // (a drag that ends on a box must not also pick that box)
  const dragged = useRef(false);
  const boxSize = () => ({ width: box.current?.clientWidth ?? 0, height: box.current?.clientHeight ?? 0 });
  const fit = () => setLook(fitTo(placed, boxSize()));

  // Fits the picture when it first appears and when its shape changes (a box added, the direction turned)
  useEffect(fit, [placed.width, placed.height]);

  // The wheel zooms towards the pointer. Listened to directly: only then can the page be kept from scrolling.
  useEffect(() => {
    const element = box.current;
    if (!element) {
      return;
    }
    const onWheel = (event: WheelEvent) => {
      // (a pinch arrives as a wheel with Ctrl held)
      if (wheel !== 'zoom' && !event.ctrlKey && !event.metaKey) {
        return;
      }
      event.preventDefault();
      const bounds = element.getBoundingClientRect();
      const point = { x: event.clientX - bounds.left, y: event.clientY - bounds.top };
      // A pinch (or Ctrl and the wheel) zooms; two fingers or a plain wheel also zooms, as on a map
      setLook((current) => zoomAt(current, point, Math.exp(-event.deltaY * (event.ctrlKey ? 0.01 : 0.0015))));
    };
    element.addEventListener('wheel', onWheel, { passive: false });
    return () => element.removeEventListener('wheel', onWheel);
  }, [wheel]);

  const down = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) {
      return;
    }
    drag.current = { x: event.clientX, y: event.clientY, moved: false };
    dragged.current = false;
  };
  const up = () => {
    drag.current = undefined;
    setDragging(false);
    // (the click that ends a drag is swallowed where it lands; after that a box answers the keyboard again)
    setTimeout(() => (dragged.current = false), 0);
  };
  const move = (event: ReactPointerEvent<HTMLDivElement>) => {
    const from = drag.current;
    if (!from) {
      return;
    }
    // (the button was let go somewhere the canvas could not see: the drag is over)
    if (!(event.buttons & 1)) {
      return up();
    }
    const dx = event.clientX - from.x;
    const dy = event.clientY - from.y;
    if (!from.moved && Math.abs(dx) + Math.abs(dy) < 4) {
      return;
    }
    if (!from.moved) {
      from.moved = true;
      dragged.current = true;
      setDragging(true);
      event.currentTarget.setPointerCapture(event.pointerId);
    }
    drag.current = { x: event.clientX, y: event.clientY, moved: true };
    setLook((current) => ({ ...current, x: current.x + dx, y: current.y + dy }));
  };
  const centre = () => ({ x: boxSize().width / 2, y: boxSize().height / 2 });

  return (
    <div className="graph-frame">
      <div ref={box} className={`graph-canvas${dragging ? ' dragging' : ''}`} role="group" aria-label={label} onPointerDown={down} onPointerMove={move} onPointerUp={up} onPointerCancel={up}>
        <div className="graph" style={{ width: placed.width, height: placed.height, transform: `translate(${look.x}px, ${look.y}px) scale(${look.k})` }}>
          {/* frames first, so the arrows are drawn over them */}
          {groups.map((group) => (
            <button type="button" key={group.id} className={`graph-group${picked === group.id ? ' picked' : ''}`} aria-pressed={picked === group.id} style={{ left: group.x, top: group.y, width: group.width, height: group.height }} onClick={() => (dragged.current ? (dragged.current = false) : onPick(group.id))}>
              {renderGroup?.(group.data)}
            </button>
          ))}
          <svg className="graph-lines" width={placed.width} height={placed.height} aria-hidden="true">
            <defs>
              {['gave', 'then', 'back', 'next'].map((kind) => (
                <marker key={kind} id={`graph-arrow-${kind}`} className={`graph-arrow kind-${kind}`} viewBox="0 0 8 8" refX="7" refY="4" markerWidth="7" markerHeight="7" orient="auto">
                  <path d="M0 0 L8 4 L0 8 z" />
                </marker>
              ))}
            </defs>
            {placed.edges.map((edge) => (
              <path key={`${edge.from}>${edge.to}`} className={`graph-line kind-${edge.kind}${picked && (edge.from === picked || edge.to === picked) ? ' picked' : ''}`} d={edge.path} markerEnd={`url(#graph-arrow-${['gave', 'then', 'back', 'next'].includes(edge.kind) ? edge.kind : 'then'})`} />
            ))}
          </svg>
          {placed.nodes.map((node) => (
            <button type="button" key={node.id} className={`graph-node${picked === node.id ? ' picked' : ''}`} aria-pressed={picked === node.id} style={{ left: node.x, top: node.y, width: node.width, height: node.height }} onClick={() => (dragged.current ? (dragged.current = false) : onPick(node.id))}>
              {render(node.data)}
            </button>
          ))}
        </div>
      </div>
      <div className="graph-tools" role="toolbar" aria-label="Zoom">
        <button type="button" className="icon-btn" title="Zoom in" aria-label="Zoom in" onClick={() => setLook((current) => zoomAt(current, centre(), 1.25))}>
          <Icon name="zoom-in" />
        </button>
        <button type="button" className="icon-btn" title="Zoom out" aria-label="Zoom out" onClick={() => setLook((current) => zoomAt(current, centre(), 0.8))}>
          <Icon name="zoom-out" />
        </button>
        <button type="button" className="icon-btn" title="Fit everything in view" aria-label="Fit everything in view" onClick={fit}>
          <Icon name="screen-full" />
        </button>
        <span className="graph-zoom">{Math.round(look.k * 100)}%</span>
      </div>
    </div>
  );
}
