import { Code2, Eye, Maximize2, Monitor, Smartphone } from 'lucide-react';
import { useMemo, useState, type ReactNode } from 'react';
import { Card } from '../ui/card';
import { cn } from '../ui/cn';
import { Modal } from '../ui/modal';
import { CodeBlock } from './CodeBlock';

type View = 'preview' | 'code';
type Device = 'desktop' | 'mobile';

/**
 * A page Lead wrote, live in the chat: run in an `<iframe sandbox="allow-scripts">`, so its scripts run with an opaque
 * origin and can reach neither Relay nor its cookies. Preview or its code, at desktop or phone width, or expanded to a
 * full-screen modal with its own toggles in the header, opening on the preview at the card's width.
 */
export function InlineHtmlPreview({ html }: { readonly html: string }) {
  const [view, setView] = useState<View>('preview');
  const [device, setDevice] = useState<Device>('desktop');
  const [expanded, setExpanded] = useState(false);
  const [modalView, setModalView] = useState<View>('preview');
  const [modalDevice, setModalDevice] = useState<Device>('desktop');
  const expand = () => {
    setModalView('preview');
    setModalDevice(device);
    setExpanded(true);
  };
  return (
    <Card className="gap-0 overflow-hidden py-0">
      <div className="flex flex-wrap items-center gap-1 border-b bg-muted/40 px-2 py-1.5">
        <Toggles view={view} onView={setView} device={device} onDevice={setDevice} />
        <div className="flex-1" />
        <button type="button" aria-label="Expand" onClick={expand} className={TOGGLE}>
          <Maximize2 /> <span className="hidden sm:inline">Expand</span>
        </button>
      </div>
      <Body html={html} view={view} device={device} fill={false} />
      <Modal
        open={expanded}
        onOpenChange={setExpanded}
        title="Preview"
        description="A page from this chat, run sandboxed"
        actions={<Toggles view={modalView} onView={setModalView} device={modalDevice} onDevice={setModalDevice} />}
      >
        <Body html={html} view={modalView} device={modalDevice} fill />
      </Modal>
    </Card>
  );
}

function Toggles({
  view,
  onView,
  device,
  onDevice,
}: {
  readonly view: View;
  readonly onView: (view: View) => void;
  readonly device: Device;
  readonly onDevice: (device: Device) => void;
}) {
  return (
    <>
      <Segmented label="View" value={view} onChange={onView} options={[['preview', <Eye key="i" />, 'Preview'], ['code', <Code2 key="i" />, 'Code']]} />
      {view === 'preview' && (
        <Segmented label="Width" value={device} onChange={onDevice} options={[['desktop', <Monitor key="i" />, 'Desktop'], ['mobile', <Smartphone key="i" />, 'Mobile']]} />
      )}
    </>
  );
}

/** The page or its code: a 20 rem preview (code at its own height) in the card, or filling the modal when `fill`. */
function Body({ html, view, device, fill }: { readonly html: string; readonly view: View; readonly device: Device; readonly fill: boolean }) {
  const fills = 'min-h-0 flex-1';
  return view === 'preview' ? (
    <HtmlFrame html={html} device={device} title="Inline preview" className={fill ? fills : 'h-80'} />
  ) : (
    <CodeBlock lang="html" text={html} className={cn('rounded-none border-0', fill && `${fills} overflow-auto`)} />
  );
}

const SERIES = ['series-1', 'series-2', 'series-3', 'series-4', 'series-5', 'series-6', 'series-7', 'series-8'] as const;
/** The tokens a page or chart may draw with: Relay's surfaces, text, states, faces, radius and the categorical series. */
const THEME_TOKENS = [
  'background', 'foreground', 'card', 'popover', 'secondary', 'muted', 'muted-foreground', 'accent', 'border', 'input',
  'primary', 'primary-foreground', 'destructive', 'warning', 'success', 'info', 'font-sans-face', 'font-mono-face', 'radius',
  ...SERIES,
] as const;
type ThemeToken = (typeof THEME_TOKENS)[number];
type ThemeTokens = Readonly<Partial<Record<ThemeToken, string>>>;

/**
 * Relay's live theme tokens, read once from the root element so a page or diagram follows the chosen tint and highlight.
 * A token that is missing (never in the app, but possible in a bare page) is left out.
 */
export function readThemeTokens(): ThemeTokens {
  const css = getComputedStyle(document.documentElement);
  const tokens: Partial<Record<ThemeToken, string>> = {};
  for (const name of THEME_TOKENS) {
    const value = css.getPropertyValue(`--${name}`).trim();
    if (value !== '') tokens[name] = value;
  }
  return tokens;
}

/** The series colours present, in order. */
export const seriesColors = (tokens: ThemeTokens): string[] => SERIES.flatMap((name) => tokens[name] ?? []);

/**
 * `html` with Relay's tokens and dark defaults ahead of its own styles: before `</head>`, else after a leading doctype
 * (so the page keeps standards mode), else first. `:where()` gives every rule zero specificity, so the page's own wins.
 */
function themedPage(html: string, tokens: ThemeTokens): string {
  const variables = Object.entries(tokens).map(([name, value]) => `--${name}:${value};`).join('');
  const style = `<style data-relay-theme>:where(:root){color-scheme:dark;${variables}}:where(html,body){background:var(--background);color:var(--foreground);font-family:var(--font-sans-face)}</style>`;
  const head = html.search(/<\/head\s*>/i);
  if (head !== -1) return html.slice(0, head) + style + html.slice(head);
  const doctype = /^\s*<!doctype[^>]*>/i.exec(html)?.[0] ?? '';
  return doctype + style + html.slice(doctype.length);
}

/**
 * A page in Relay's theme, run from `srcDoc` in an `<iframe sandbox="allow-scripts">`: its scripts run with an opaque
 * origin, never under the file route's own `sandbox` CSP (which would block them).
 */
export function HtmlFrame({ html, device = 'desktop', title, className }: { readonly html: string; readonly device?: Device; readonly title: string; readonly className: string }) {
  const page = useMemo(() => themedPage(html, readThemeTokens()), [html]);
  return (
    <div className={cn('flex justify-center bg-background', className)}>
      <iframe
        title={title}
        sandbox="allow-scripts"
        srcDoc={page}
        className={cn('h-full border-0 bg-background', device === 'mobile' ? 'w-[390px] max-w-full border-x' : 'w-full')}
      />
    </div>
  );
}

const TOGGLE =
  'inline-flex h-7 items-center gap-1.5 rounded-md px-2 text-xs text-muted-foreground outline-none hover:text-foreground focus-visible:ring-[3px] focus-visible:ring-ring/50 aria-checked:bg-background aria-checked:text-foreground aria-checked:shadow-xs [&_svg]:size-3.5';

function Segmented<T extends string>({
  label,
  value,
  onChange,
  options,
}: {
  readonly label: string;
  readonly value: T;
  readonly onChange: (value: T) => void;
  readonly options: readonly (readonly [T, ReactNode, string])[];
}) {
  return (
    <div role="radiogroup" aria-label={label} className="flex rounded-md bg-muted p-0.5">
      {options.map(([option, icon, text]) => (
        <button key={option} type="button" role="radio" aria-checked={option === value} onClick={() => onChange(option)} className={TOGGLE}>
          {icon} {text}
        </button>
      ))}
    </div>
  );
}
