import { memo, useEffect, useState } from 'react';
import { cn } from '../ui/cn';
import { CopyFrame } from './CodeBlock';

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

/** Mermaid's theme variables, read from Relay's live tokens so a diagram follows the chosen tint and highlight. */
function themeVariables(): Record<string, string> {
  const css = getComputedStyle(document.documentElement);
  const token = (name: string) => css.getPropertyValue(`--${name}`).trim();
  const variables = {
    darkMode: 'true',
    background: token('background'),
    primaryColor: token('card'),
    primaryTextColor: token('foreground'),
    primaryBorderColor: token('primary'),
    secondaryColor: token('secondary'),
    tertiaryColor: token('muted'),
    lineColor: token('muted-foreground'),
    textColor: token('foreground'),
    mainBkg: token('card'),
    nodeBorder: token('primary'),
    clusterBkg: token('muted'),
    clusterBorder: token('border'),
    noteBkgColor: token('secondary'),
    noteTextColor: token('foreground'),
    fontFamily: token('font-sans-face'),
  };
  // A token missing (never in the app, but possible in a bare page) is left to Mermaid's own dark default.
  return Object.fromEntries(Object.entries(variables).filter(([, value]) => value !== ''));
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
 * Diagram/Code toggle and Copy, which copies the source. While loading, or when Mermaid cannot read it, the
 * source shows as code; a syntax error says "Diagram could not be drawn". Memoised, so a reply streaming below never redraws it.
 */
export const MermaidBlock = memo(function MermaidBlock({ text }: { readonly text: string }) {
  const [drawing, setDrawing] = useState<Drawing | null>(null);
  const [view, setView] = useState<View>('diagram');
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
    <CopyFrame title={title} text={text} label="Copy code">
      {showDiagram ? (
        <div role="img" aria-label="Diagram" className="overflow-x-auto p-3 [&_svg]:mx-auto" dangerouslySetInnerHTML={{ __html: svg }} />
      ) : (
        <pre className="overflow-x-auto px-3 py-2.5 font-mono text-xs leading-relaxed">
          <code>{text}</code>
        </pre>
      )}
    </CopyFrame>
  );
});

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
