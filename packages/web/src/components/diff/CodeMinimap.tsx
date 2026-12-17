import { memo, useLayoutEffect, useRef, type PointerEvent, type RefObject } from 'react';
import type { DiffFileData } from './diff-state';

// Sheet rows and hunk headers each occupy one line on desktop. Batch the
// strokes by tone so scrolling never needs to render a node per line.
const Density = memo(function Density({ file }: { file: DiffFileData }) {
  const bars = { context: '', add: '', del: '' };
  const markers = { add: '', del: '' };
  let row = 0;
  for (const hunk of file.hunks) {
    row++;
    for (const { text, kind } of hunk.lines) {
      const start = Math.min(60, text.search(/\S/));
      if (start >= 0) bars[kind] += `M${start + 2} ${row + 0.5}H${Math.min(74, text.trimEnd().length + 2)}`;
      if (kind !== 'context') markers[kind] += `M76 ${row + 0.5}h4`;
      row++;
    }
  }
  return (
    <svg viewBox={`0 0 80 ${row}`} preserveAspectRatio="none" className="size-full" stroke="currentColor">
      <path className="text-muted-foreground/60" d={bars.context} vectorEffect="non-scaling-stroke" />
      {(['add', 'del'] as const).map(kind => (
        <g key={kind} className={kind === 'add' ? 'text-add' : 'text-del'}>
          <path d={bars[kind]} vectorEffect="non-scaling-stroke" />
          <path d={markers[kind]} strokeWidth={3} vectorEffect="non-scaling-stroke" />
        </g>
      ))}
    </svg>
  );
});

export function CodeMinimap({ file, scroll }: { file: DiffFileData; scroll: RefObject<HTMLDivElement | null> }) {
  const thumb = useRef<HTMLDivElement>(null);
  const grab = useRef<number | null>(null);
  useLayoutEffect(() => {
    const pane = scroll.current!;
    const slider = thumb.current!;
    const sync = () => {
      const height = pane.scrollHeight || 1;
      slider.style.height = `${100 * pane.clientHeight / height}%`;
      slider.style.top = `${100 * pane.scrollTop / height}%`;
    };
    sync();
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(sync);
    observer?.observe(pane);
    pane.addEventListener('scroll', sync);
    return () => {
      observer?.disconnect();
      pane.removeEventListener('scroll', sync);
    };
  }, [scroll, file]);

  function seek(event: PointerEvent<HTMLDivElement>) {
    const pane = scroll.current!;
    const track = event.currentTarget.getBoundingClientRect();
    if (grab.current === null || !track.height) return;
    const top = (event.clientY - track.top - grab.current) / track.height * pane.scrollHeight;
    pane.scrollTop = Math.max(0, Math.min(pane.scrollHeight - pane.clientHeight, top));
  }

  return (
    <div aria-hidden="true" className="relative hidden w-20 shrink-0 cursor-pointer touch-none select-none bg-card md:block"
      onPointerDown={event => {
        if (event.button !== 0) return;
        const rect = thumb.current!.getBoundingClientRect();
        grab.current = event.target === thumb.current ? event.clientY - rect.top : rect.height / 2;
        event.currentTarget.setPointerCapture(event.pointerId);
        seek(event);
      }}
      onPointerMove={event => { if (grab.current !== null) seek(event); }}
      onLostPointerCapture={() => { grab.current = null; }}>
      <Density file={file} />
      <div ref={thumb} className="absolute inset-x-0 cursor-grab rounded-sm bg-foreground/15 hover:bg-foreground/20 active:cursor-grabbing" />
    </div>
  );
}
