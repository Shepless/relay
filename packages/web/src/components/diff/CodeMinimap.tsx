import { useEffect, useLayoutEffect, useRef, type PointerEvent, type RefObject } from 'react';
import type { DiffFileData } from './diff-state';
import type { Syntax } from './highlight';

interface Overview {
  file: DiffFileData;
  syntax?: Syntax | undefined;
}

function paint(canvas: HTMLCanvasElement, file: DiffFileData, syntax: Syntax | undefined) {
  if (!canvas.clientWidth || !canvas.clientHeight) return;
  const ctx = canvas.getContext('2d');
  if (!ctx) return;
  const ratio = window.devicePixelRatio || 1;
  canvas.width = Math.round(canvas.clientWidth * ratio);
  canvas.height = Math.round(canvas.clientHeight * ratio);
  const style = getComputedStyle(canvas);
  const tones = {
    add: style.getPropertyValue('--add'),
    del: style.getPropertyValue('--del'),
    context: style.getPropertyValue('--muted-foreground'),
  };
  const step = canvas.height / file.hunks.reduce((n, hunk) => n + hunk.lines.length + 1, 0);
  const unit = canvas.width / 80;
  const thickness = Math.max(1, Math.min(Math.round(step), Math.round(2 * ratio)));
  const drawTokens = (tokens: readonly { content: string; color?: string }[], y: number, fallback: string) => {
    let x = 2;
    for (const { content, color } of tokens) {
      if (x >= 74) break;
      ctx.fillStyle = color ?? fallback;
      for (const run of content.slice(0, 74 - x).matchAll(/\S+/g)) {
        ctx.fillRect((x + run.index) * unit, y - Math.floor(thickness / 2), run[0].length * unit, thickness);
      }
      x += content.length;
    }
  };

  let row = 0;
  for (const hunk of file.hunks) {
    row++; // Reserve the hunk header's line.
    for (const line of hunk.lines) {
      const y = Math.floor((row + 0.5) * step);
      const tokens = syntax?.get(line) ?? [{ content: line.text, color: tones[line.kind] }];
      drawTokens(tokens, y, tones.context);
      if (line.kind !== 'context') {
        ctx.fillStyle = tones[line.kind];
        ctx.fillRect(76 * unit, Math.floor(row * step), 4 * unit, Math.max(1, Math.ceil(step)));
      }
      row++;
    }
  }
}

function Density({ file, syntax }: Overview) {
  const ref = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    const canvas = ref.current!;
    const draw = () => paint(canvas, file, syntax);
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(draw);
    if (observer) observer.observe(canvas);
    else draw();
    window.addEventListener('resize', draw);
    return () => {
      observer?.disconnect();
      window.removeEventListener('resize', draw);
    };
  }, [file, syntax]);
  return <canvas ref={ref} className="absolute inset-0 size-full" />;
}

export function CodeMinimap({ file, scroll, syntax }: Overview & { scroll: RefObject<HTMLDivElement | null> }) {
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
      <Density file={file} syntax={syntax} />
      <div ref={thumb} className="absolute inset-x-0 cursor-grab rounded-sm bg-foreground/15 hover:bg-foreground/20 active:cursor-grabbing" />
    </div>
  );
}
