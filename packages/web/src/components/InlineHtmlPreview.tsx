import { Code2, Eye, Maximize2, Monitor, Smartphone } from 'lucide-react';
import { useMemo, useState, type ReactNode } from 'react';
import { TINTS, type Tint } from '../styles/theme';
import { Card } from '../ui/card';
import { cn } from '../ui/cn';
import { Modal } from '../ui/modal';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '../ui/select';
import { CodeBlock } from './CodeBlock';
import { TINT_LABELS } from './ThemeControls';

type View = 'preview' | 'code';
type Device = 'desktop' | 'mobile';

/** What a page preview shows: the page or its code, at desktop or phone (390 px) width, on which dark tint. */
interface PreviewOptions {
  readonly view: View;
  readonly device: Device;
  readonly tint: Tint;
}

/** The app's own tint (the default when `<html>` carries none or an unknown one). */
const appTint = (): Tint => TINTS.find((tint) => tint === document.documentElement.dataset['tint']) ?? 'original';

/** Where every preview opens: the page, at desktop width, on the app's own tint. */
export const openPreview = (): PreviewOptions => ({ view: 'preview', device: 'desktop', tint: appTint() });

/**
 * A page Lead wrote, live in the chat: run in an `<iframe sandbox="allow-scripts">`, so its scripts run with an opaque
 * origin and can reach neither Relay nor its cookies. Preview or its code, at desktop or phone width, on any tint, or
 * expanded to a full-screen modal with its own toolbar in the header, opening on the preview as the card shows it.
 */
export function InlineHtmlPreview({ html }: { readonly html: string }) {
  const [options, setOptions] = useState(openPreview);
  const [expanded, setExpanded] = useState(false);
  const [modalOptions, setModalOptions] = useState(options);
  const expand = () => {
    setModalOptions({ ...options, view: 'preview' });
    setExpanded(true);
  };
  return (
    <Card className="gap-0 overflow-hidden py-0">
      <div className="flex flex-wrap items-center gap-1 border-b bg-muted/40 px-2 py-1.5">
        <PreviewToolbar value={options} onChange={setOptions} />
        <div className="flex-1" />
        <button type="button" aria-label="Expand" onClick={expand} className={TOGGLE}>
          <Maximize2 /> <span className="hidden sm:inline">Expand</span>
        </button>
      </div>
      <Body html={html} options={options} fill={false} />
      <Modal
        open={expanded}
        onOpenChange={setExpanded}
        title="Preview"
        description="A page from this chat, run sandboxed"
        actions={<PreviewToolbar value={modalOptions} onChange={setModalOptions} />}
      >
        <Body html={html} options={modalOptions} fill />
      </Modal>
    </Card>
  );
}

const TINT_OPTIONS = TINTS.map((tint) => [tint, TINT_LABELS[tint]] as const);

/**
 * Relay's one responsive preview toolbar: Preview | Code and, on the preview, Desktop | Mobile (390 px) and the dark
 * tint the page is drawn in. The caller lays it out (a card bar, a modal header) and shows the page with `HtmlFrame`.
 */
export function PreviewToolbar({ value, onChange }: { readonly value: PreviewOptions; readonly onChange: (value: PreviewOptions) => void }) {
  return (
    <>
      <Segmented label="View" value={value.view} onChange={(view) => onChange({ ...value, view })} options={[['preview', <Eye key="i" />, 'Preview'], ['code', <Code2 key="i" />, 'Code']]} />
      {value.view === 'preview' && (
        <>
          <Segmented
            label="Width"
            value={value.device}
            onChange={(device) => onChange({ ...value, device })}
            options={[['desktop', <Monitor key="i" />, 'Desktop'], ['mobile', <Smartphone key="i" />, 'Mobile 390px']]}
          />
          <Select value={value.tint} onValueChange={(picked) => onChange({ ...value, tint: TINTS.find((tint) => tint === picked) ?? value.tint })}>
            <SelectTrigger size="sm" aria-label="Tint" className="h-7 gap-1 px-2 text-xs data-[size=sm]:h-7">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {TINT_OPTIONS.map(([tint, label]) => (
                <SelectItem key={tint} value={tint}>
                  {label}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </>
      )}
    </>
  );
}

/** The page or its code: a 20 rem preview (code at its own height) in the card, or filling the modal when `fill`. */
function Body({ html, options, fill }: { readonly html: string; readonly options: PreviewOptions; readonly fill: boolean }) {
  const fills = 'min-h-0 flex-1';
  return options.view === 'preview' ? (
    <HtmlFrame html={html} device={options.device} tint={options.tint} title="Inline preview" className={fill ? fills : 'h-80'} />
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
 * Relay's live theme tokens, read once from the root element so a page or diagram follows the chosen tint and highlight;
 * `tint` reads another tint's instead (with the app's highlight). A token that is missing (never in the app, but
 * possible in a bare page) is left out.
 */
export function readThemeTokens(tint?: Tint): ThemeTokens {
  const root = document.documentElement;
  const shown = root.dataset['tint'];
  // tokens.css keys each tint on `:root[data-tint]`, so another tint is read by putting it on the root for this one
  // synchronous style read; the app's own is back before anything can paint.
  if (tint !== undefined && tint !== shown) root.dataset['tint'] = tint;
  try {
    const css = getComputedStyle(root);
    const tokens: Partial<Record<ThemeToken, string>> = {};
    for (const name of THEME_TOKENS) {
      const value = css.getPropertyValue(`--${name}`).trim();
      if (value !== '') tokens[name] = value;
    }
    return tokens;
  } finally {
    if (shown === undefined) delete root.dataset['tint'];
    else root.dataset['tint'] = shown;
  }
}

/** The series colours present, in order. */
export const seriesColors = (tokens: ThemeTokens): string[] => SERIES.flatMap((name) => tokens[name] ?? []);

const HTML_TAG = /<html\b[^>]*>/i;
/** The parser keeps the first of duplicate attributes, so the page's own `data-tint`/`data-theme` go before Relay's are added. */
const TINT_ATTRIBUTE = /\s+data-(?:tint|theme)(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]*))?/gi;

/** `html` whose `<html>` tag (added after a leading doctype when it has none) carries `tint` as `data-tint` and `data-theme`. */
function withTintedRoot(html: string, tint: Tint): string {
  const attributes = ` data-tint="${tint}" data-theme="${tint}"`;
  const root = HTML_TAG.exec(html);
  if (root !== null) {
    const tag = root[0].replace(TINT_ATTRIBUTE, '');
    return html.slice(0, root.index) + tag.slice(0, 5) + attributes + tag.slice(5) + html.slice(root.index + root[0].length);
  }
  const doctype = /^\s*<!doctype[^>]*>/i.exec(html)?.[0] ?? '';
  return `${doctype}<html${attributes}>${html.slice(doctype.length)}`;
}

/**
 * `html` in `tint`, with Relay's tokens and dark defaults ahead of its own styles: before `</head>`, else just inside
 * `<html>` (so a doctype keeps standards mode). The tokens sit on `:root[data-tint]` so they outrank the bare `:root`
 * fallbacks a mock-up declares for standalone viewing (and the toolbar's tint shows), while the page's own tint-keyed
 * rules still win by source order; the base defaults keep zero specificity through `:where()`.
 */
function themedPage(html: string, tokens: ThemeTokens, tint: Tint): string {
  const variables = Object.entries(tokens).map(([name, value]) => `--${name}:${value};`).join('');
  const style = `<style data-relay-theme>:root[data-tint]{color-scheme:dark;${variables}}:where(html,body){background:var(--background);color:var(--foreground);font-family:var(--font-sans-face)}</style>`;
  const page = withTintedRoot(html, tint);
  const head = page.search(/<\/head\s*>/i);
  if (head !== -1) return page.slice(0, head) + style + page.slice(head);
  const root = HTML_TAG.exec(page);
  const at = root === null ? 0 : root.index + root[0].length; // never null: withTintedRoot always leaves one
  return page.slice(0, at) + style + page.slice(at);
}

/**
 * A page in Relay's theme (`tint`'s tokens, else the app's), run from `srcDoc` in an `<iframe sandbox="allow-scripts">`:
 * its scripts run with an opaque origin, never under the file route's own `sandbox` CSP (which would block them). The
 * frame itself is resized, so the page's own media queries answer to the width shown.
 */
export function HtmlFrame({
  html,
  device,
  tint,
  title,
  className,
}: {
  readonly html: string;
  readonly device: Device;
  readonly tint: Tint;
  readonly title: string;
  readonly className: string;
}) {
  const page = useMemo(() => themedPage(html, readThemeTokens(tint), tint), [html, tint]);
  return (
    <div className={cn('flex justify-center bg-background', className)}>
      <iframe
        title={title}
        data-tint={tint}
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
