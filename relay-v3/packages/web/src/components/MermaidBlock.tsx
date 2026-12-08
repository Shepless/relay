import { Maximize2, Minus, Plus, RotateCcw } from 'lucide-react';
import { memo, useEffect, useRef, useState, type PointerEvent } from 'react';
import { Button } from '../ui/button';
import { cn } from '../ui/cn';
import { Modal } from '../ui/modal';
import { BlockFrame } from './CodeBlock';
import { readThemeTokens, seriesColors } from './InlineHtmlPreview';

type Mermaid = (typeof import('mermaid'))['default'];

/**
 * The diagram library, fetched the first time a diagram is drawn and never before: a reply without one never pays for it.
 * A failed fetch is forgotten, so the next diagram tries again.
 */
let library: Promise<Mermaid> | undefined;
const loadMermaid = () =>
  (library ??= import('mermaid').then(
    (module) => module.default,
    (error: unknown) => {
      library = undefined;
      throw error;
    },
  ));

/** Leaves out every unset variable, so a token missing from the page falls back to Mermaid's own dark default. */
const present = (variables: Record<string, string | undefined>): Record<string, string> =>
  Object.fromEntries(Object.entries(variables).filter((entry): entry is [string, string] => entry[1] !== undefined));

/**
 * Mermaid's theme variables, read from Relay's live tokens so a diagram follows the chosen tint and highlight: flowcharts
 * and the like on Relay's surfaces, and xychart, pie and quadrant charts in its categorical series palette.
 */
function themeVariables(): Record<string, unknown> {
  const t = readThemeTokens();
  const series = seriesColors(t);
  const pies = Object.fromEntries(series.map((color, at) => [`pie${at + 1}`, color]));
  const xyChart = present({
    backgroundColor: t.background,
    titleColor: t.foreground,
    dataLabelColor: t.foreground,
    legendTextColor: t.foreground,
    xAxisLabelColor: t['muted-foreground'],
    xAxisTitleColor: t.foreground,
    xAxisTickColor: t.border,
    xAxisLineColor: t.border,
    yAxisLabelColor: t['muted-foreground'],
    yAxisTitleColor: t.foreground,
    yAxisTickColor: t.border,
    yAxisLineColor: t.border,
    plotColorPalette: series.length > 0 ? series.join(', ') : undefined,
  });
  return {
    darkMode: 'true',
    ...present({
      background: t.background,
      primaryColor: t.card,
      primaryTextColor: t.foreground,
      primaryBorderColor: t.primary,
      secondaryColor: t.secondary,
      tertiaryColor: t.muted,
      lineColor: t['muted-foreground'],
      textColor: t.foreground,
      mainBkg: t.card,
      nodeBorder: t.primary,
      clusterBkg: t.muted,
      clusterBorder: t.border,
      noteBkgColor: t.secondary,
      noteTextColor: t.foreground,
      fontFamily: t['font-sans-face'],
      // Slices are parted by the page colour, and labelled in it too: the series colours are light enough to carry dark text.
      pieStrokeColor: t.background,
      pieOuterStrokeColor: t.border,
      pieTitleTextColor: t.foreground,
      pieSectionTextColor: t.background,
      pieLegendTextColor: t.foreground,
      quadrant1Fill: t.card,
      quadrant2Fill: t.secondary,
      quadrant3Fill: t.muted,
      quadrant4Fill: t.accent,
      quadrant1TextFill: t.foreground,
      quadrant2TextFill: t.foreground,
      quadrant3TextFill: t.foreground,
      quadrant4TextFill: t.foreground,
      quadrantPointFill: t.primary,
      quadrantPointTextFill: t.foreground,
      quadrantXAxisTextFill: t['muted-foreground'],
      quadrantYAxisTextFill: t['muted-foreground'],
      quadrantInternalBorderStrokeFill: t.border,
      quadrantExternalBorderStrokeFill: t.border,
      quadrantTitleFill: t.foreground,
    }),
    ...pies,
    ...(Object.keys(xyChart).length > 0 && { xyChart }),
  };
}

let drawn = 0;

/**
 * Draws `source` as SVG with `securityLevel: 'strict'` (no scripts, no clicks, labels sanitised); rejects on a syntax
 * error. `suppressErrorRendering` stops Mermaid appending its own error SVG to `document.body`: Relay shows the fallback.
 */
async function drawDiagram(source: string): Promise<string> {
  const mermaid = await loadMermaid();
  mermaid.initialize({ startOnLoad: false, securityLevel: 'strict', suppressErrorRendering: true, theme: 'base', themeVariables: themeVariables() });
  const { svg } = await mermaid.render(`relay-mermaid-${++drawn}`, source);
  return svg;
}

type Drawing = { readonly source: string; readonly svg: string | null };
type View = 'diagram' | 'code';

/**
 * A closed ```` ```mermaid ```` fence in the code frame (an open one is still a code block): drawn as a diagram, with a
 * Diagram/Code toggle and Expand, which opens it full screen to zoom and pan. While loading, or when Mermaid cannot read it, the
 * source shows as code; a syntax error says "Diagram could not be drawn". Memoised, so a reply streaming below never redraws it.
 */
export const MermaidBlock = memo(function MermaidBlock({ text }: { readonly text: string }) {
  const [drawing, setDrawing] = useState<Drawing | null>(null);
  const [view, setView] = useState<View>('diagram');
  const [expanded, setExpanded] = useState(false);
  useEffect(() => {
    let current = true;
    drawDiagram(text).then(
      (svg) => current && setDrawing({ source: text, svg }),
      () => current && setDrawing({ source: text, svg: null }),
    );
    return () => {
      current = false;
    };
  }, [text]);
  const result = drawing?.source === text ? drawing : null;
  const svg = result?.svg ?? null;
  const showDiagram = svg !== null && view === 'diagram';
  const title = (
    <span className="flex min-w-0 items-center gap-2">
      <span className="font-mono">mermaid</span>
      {svg !== null && <ViewToggle view={view} onView={setView} />}
      {result !== null && svg === null && <span className="truncate text-warning">Diagram could not be drawn</span>}
    </span>
  );
  return (
    <BlockFrame
      title={title}
      actions={
        svg !== null && (
          <Button variant="ghost" onClick={() => setExpanded(true)} className="h-6 gap-1 px-1.5 text-[11px] font-normal text-muted-foreground [&_svg]:size-3">
            <Maximize2 /> Expand
          </Button>
        )
      }
    >
      {showDiagram ? (
        <div role="img" aria-label="Diagram" className="overflow-x-auto p-3 [&_svg]:mx-auto" dangerouslySetInnerHTML={{ __html: svg }} />
      ) : (
        <pre className="overflow-x-auto px-3 py-2.5 font-mono text-xs leading-relaxed">
          <code>{text}</code>
        </pre>
      )}
      {svg !== null && <DiagramModal svg={svg} open={expanded} onOpenChange={setExpanded} />}
    </BlockFrame>
  );
});

const ZOOM_STEP = 1.25;
const ZOOM_MIN = 0.25;
const ZOOM_MAX = 8;
const clampZoom = (zoom: number) => Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, zoom));

/** A drawn diagram full screen: zoom in, out or back to fit from the header, and drag to pan. */
function DiagramModal({ svg, open, onOpenChange }: { readonly svg: string; readonly open: boolean; readonly onOpenChange: (open: boolean) => void }) {
  const [zoom, setZoom] = useState(1);
  const [pan, setPan] = useState({ x: 0, y: 0 });
  const drag = useRef<{ readonly x: number; readonly y: number } | null>(null);
  const reset = () => {
    setZoom(1);
    setPan({ x: 0, y: 0 });
  };
  // Closing forgets the view and any drag, so the diagram always reopens fitted and still.
  const close = (next: boolean) => {
    if (!next) {
      reset();
      drag.current = null;
    }
    onOpenChange(next);
  };
  const grab = (event: PointerEvent) => {
    if (event.button !== 0) return;
    drag.current = { x: event.clientX, y: event.clientY };
  };
  const release = () => {
    drag.current = null;
  };
  const move = (event: PointerEvent) => {
    if (drag.current === null) return;
    const from = drag.current;
    drag.current = { x: event.clientX, y: event.clientY };
    setPan((at) => ({ x: at.x + event.clientX - from.x, y: at.y + event.clientY - from.y }));
  };
  const control = 'size-7 text-muted-foreground';
  const actions = (
    <>
      <Button variant="ghost" size="icon" aria-label="Zoom out" onClick={() => setZoom((at) => clampZoom(at / ZOOM_STEP))} className={control}>
        <Minus />
      </Button>
      <span className="w-12 text-center text-xs text-muted-foreground tabular-nums">{Math.round(zoom * 100)}%</span>
      <Button variant="ghost" size="icon" aria-label="Zoom in" onClick={() => setZoom((at) => clampZoom(at * ZOOM_STEP))} className={control}>
        <Plus />
      </Button>
      <Button variant="ghost" size="icon" aria-label="Reset zoom" onClick={reset} className={control}>
        <RotateCcw />
      </Button>
    </>
  );
  return (
    <Modal open={open} onOpenChange={close} title="Diagram" description="A diagram from this chat; drag to pan" actions={actions}>
      <div
        className="flex min-h-0 flex-1 cursor-grab touch-none items-center justify-center overflow-hidden select-none active:cursor-grabbing"
        onPointerDown={grab}
        onPointerMove={move}
        onPointerUp={release}
        onPointerCancel={release}
        onPointerLeave={release}
      >
        <div
          role="img"
          aria-label="Expanded diagram"
          className="w-full shrink-0 origin-center p-4 [&_svg]:mx-auto [&_svg]:max-h-[calc(100vh-5rem)]"
          style={{ transform: `translate(${pan.x}px, ${pan.y}px) scale(${zoom})` }}
          dangerouslySetInnerHTML={{ __html: svg }}
        />
      </div>
    </Modal>
  );
}

const VIEWS: readonly { readonly view: View; readonly label: string }[] = [
  { view: 'diagram', label: 'Diagram' },
  { view: 'code', label: 'Code' },
];

function ViewToggle({ view, onView }: { readonly view: View; readonly onView: (view: View) => void }) {
  return (
    <span className="flex items-center gap-0.5">
      {VIEWS.map((option) => (
        <button
          key={option.view}
          type="button"
          aria-pressed={view === option.view}
          onClick={() => onView(option.view)}
          className={cn(
            'rounded px-1.5 py-0.5 outline-none hover:bg-accent hover:text-foreground focus-visible:ring-[3px] focus-visible:ring-ring/50',
            view === option.view && 'bg-accent text-foreground',
          )}
        >
          {option.label}
        </button>
      ))}
    </span>
  );
}
