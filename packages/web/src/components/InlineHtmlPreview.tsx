import { useMemo, useState } from 'react';
import { TINTS, type Tint } from '../styles/theme';
import { cn } from '../ui/cn';
import { Modal } from '../ui/modal';
import { CodeBlock } from './CodeBlock';
import { Button } from './relay/Button';
import { Icon, type IconName } from './relay/Icon';
import { Panel } from './relay/Panel';
import { VIEWPORT_WIDTHS, ViewportSwitch, type ViewportMode } from './relay/ViewportSwitch';

type View = 'preview' | 'code';

/** What a page preview shows: the page or its code, at desktop, tablet (768 px) or phone (390 px) width. */
interface PreviewOptions {
  readonly view: View;
  readonly device: ViewportMode;
}

/** The app's own tint (the default when `<html>` carries none or an unknown one). */
const appTint = (): Tint => TINTS.find((tint) => tint === document.documentElement.dataset['tint']) ?? 'original';

/** Where every preview opens: the page, at desktop width. */
export const openPreview = (): PreviewOptions => ({ view: 'preview', device: 'desktop' });

/**
 * A page Lead wrote, live in the chat: run in an `<iframe sandbox="allow-scripts">`, so its scripts run with an opaque
 * origin and can reach neither Relay nor its cookies. Preview or its code, at desktop, tablet or phone width, or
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
    <Panel>
      <div className="flex flex-wrap items-center gap-1 bg-secondary/40 px-2 py-1.5">
        <PreviewToolbar value={options} onChange={setOptions} />
        <div className="flex-1" />
        <Button variant="ghost" size="sm" icon="scan" aria-label="Expand" onClick={expand}>
          <span className="max-sm:hidden">Expand</span>
        </Button>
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
    </Panel>
  );
}

/**
 * The one responsive preview toolbar, free of anything project-specific: Preview | Code and, on the preview,
 * Desktop | Tablet | Mobile. The caller lays it out (a card bar, a modal header) and shows the page with `HtmlFrame`.
 */
export function PreviewToolbar({ value, onChange }: { readonly value: PreviewOptions; readonly onChange: (value: PreviewOptions) => void }) {
  return (
    <>
      <Segmented label="View" value={value.view} onChange={(view) => onChange({ ...value, view })} options={[['preview', 'eye', 'Preview'], ['code', 'code', 'Code']]} />
      {value.view === 'preview' && (
        <ViewportSwitch value={value.device} onValueChange={(device) => onChange({ ...value, device })} />
      )}
    </>
  );
}

/** The page or its code: a 20 rem preview (code at its own height) in the card, or filling the modal when `fill`. */
function Body({ html, options, fill }: { readonly html: string; readonly options: PreviewOptions; readonly fill: boolean }) {
  const fills = 'min-h-0 flex-1';
  return options.view === 'preview' ? (
    <HtmlFrame html={html} device={options.device} title="Inline preview" className={fill ? fills : 'h-80'} />
  ) : (
    <CodeBlock lang="html" text={html} className={cn('rounded-none border-0', fill && `${fills} overflow-auto`)} />
  );
}

const SERIES = ['series-1', 'series-2', 'series-3', 'series-4', 'series-5'] as const;
/** The tokens a page or chart may draw with: Relay's surfaces, text, states, faces, radius and the categorical series. */
const THEME_TOKENS = [
  'background', 'foreground', 'card', 'popover', 'secondary', 'muted', 'muted-foreground', 'accent', 'border', 'input',
  'primary', 'primary-foreground', 'destructive', 'warning', 'success', 'info', 'font-sans', 'font-mono', 'radius',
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
 * `html` in the app's own tint, with Relay's tokens and dark defaults ahead of its own styles: before `</head>`, else just inside
 * `<html>` (so a doctype keeps standards mode). The tokens sit on `:root[data-tint]` so they outrank the bare `:root`
 * fallbacks a mock-up declares for standalone viewing (and the toolbar's tint shows), while the page's own tint-keyed
 * rules still win by source order; the base defaults keep zero specificity through `:where()`.
 */
function themedPage(html: string, tokens: ThemeTokens): string {
  const variables = Object.entries(tokens).map(([name, value]) => `--${name}:${value};`).join('');
  const style = `<style data-relay-theme>:root[data-tint]{color-scheme:dark;${variables}}:where(html,body){background:var(--background);color:var(--foreground);font-family:var(--font-sans)}</style>`;
  const page = withTintedRoot(html, appTint());
  const head = page.search(/<\/head\s*>/i);
  if (head !== -1) return page.slice(0, head) + style + page.slice(head);
  const root = HTML_TAG.exec(page);
  const at = root === null ? 0 : root.index + root[0].length; // never null: withTintedRoot always leaves one
  return page.slice(0, at) + style + page.slice(at);
}

/**
 * Runs inside the frame: a `srcDoc` page has no URL of its own, so a bare `#hash` link would navigate the frame to
 * `about:srcdoc#…` (a blank page). It takes the click instead and scrolls to the `id`/`name` target, or to the top for `#`
 * (and for a `#top` the page never defines). Appended after the page, so a doctype stays first and the page's own markup is untouched.
 */
const ANCHOR_SCRIPT =
  '<script data-relay-anchors>document.addEventListener("click",function(e){var a=e.target.closest&&e.target.closest("a[href^=\\"#\\"]");if(!a)return;e.preventDefault();var id=a.getAttribute("href").slice(1);try{id=decodeURIComponent(id)}catch(_){}' +
  'var t=id&&(document.getElementById(id)||document.getElementsByName(id)[0]);if(t)t.scrollIntoView({behavior:"smooth"});else if(id===""||id==="top")scrollTo({top:0,behavior:"smooth"})})</script>';

/** `auto` themes Relay's own pages only, `relay` always, `none` never. */
type FrameTheme = 'auto' | 'relay' | 'none';

const ROOT_TAG_TINTED = /<html\b[^>]*\sdata-tint\b/i;

/**
 * Whether `html` takes Relay's dark tokens. `auto` themes fragments (Lead's chat snippets are written for Relay) and documents
 * that opt in with `data-tint` (a Relay mock-up); any other full `<html>` document is someone else's design and renders as written.
 */
function shouldApplyRelayTheme(html: string, theme: FrameTheme): boolean {
  if (theme !== 'auto') return theme === 'relay';
  return !HTML_TAG.test(html) || ROOT_TAG_TINTED.test(html);
}

/**
 * A page run from `srcDoc` in an `<iframe sandbox="allow-scripts">`: its scripts run with an opaque origin, never under the
 * file route's own `sandbox` CSP (which would block them). Relay's theme (inherited passively from the host's tokens) goes
 * on per `shouldApplyRelayTheme`; an untouched page sits on the browser's own document canvas. The frame itself is resized,
 * so the page's own media queries answer to the width shown.
 */
export function HtmlFrame({
  html,
  device,
  title,
  className,
  theme = 'auto',
}: {
  readonly html: string;
  readonly device: ViewportMode;
  readonly title: string;
  readonly className: string;
  readonly theme?: FrameTheme;
}) {
  const themed = shouldApplyRelayTheme(html, theme);
  const page = useMemo(() => (themed ? themedPage(html, readThemeTokens()) : html) + ANCHOR_SCRIPT, [html, themed]);
  const width = VIEWPORT_WIDTHS[device];
  return (
    <div className={cn('flex justify-center', themed ? 'bg-background' : 'bg-muted', className)}>
      <iframe
        title={title}
        sandbox="allow-scripts"
        srcDoc={page}
        style={width === null ? undefined : { maxWidth: width }}
        className={cn('h-full w-full border-0', themed && 'bg-background', width !== null && 'border-x')}
      />
    </div>
  );
}

/** Radix's ToggleGroup draws a `group`; the toolbar is a radiogroup (one choice, always), so it keeps its own roles. */
const SEGMENT =
  'inline-flex h-6 items-center gap-1.5 rounded-sm px-2 text-xs font-medium whitespace-nowrap text-muted-foreground outline-none hover:text-foreground focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-primary aria-checked:bg-foreground/[0.13] aria-checked:text-foreground';

function Segmented<T extends string>({
  label,
  value,
  onChange,
  options,
}: {
  readonly label: string;
  readonly value: T;
  readonly onChange: (value: T) => void;
  readonly options: readonly (readonly [T, IconName, string])[];
}) {
  return (
    <div role="radiogroup" aria-label={label} className="inline-flex gap-0.5 rounded-md bg-foreground/[0.06] p-0.5">
      {options.map(([option, icon, text]) => (
        <button key={option} type="button" role="radio" aria-checked={option === value} onClick={() => onChange(option)} className={SEGMENT}>
          <Icon name={icon} size={14} /> {text}
        </button>
      ))}
    </div>
  );
}
