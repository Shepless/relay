// Looks at a running web preview in the engine's own headless Chromium: the text of a page, a screenshot of it, or a
// screenshot with the owner's numbered callouts drawn over it by an injected SVG (so no image library is needed). Each
// runs on the one browser queue Visual QA uses, against a loopback upstream only, and says so (never throws) when no
// Chromium can start, so the caller can fall back to plain HTTP.
import { mkdir, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { SETTLE_SCRIPT } from './audit-script';
import { allowHostOf, cdpBrowserDriver } from './cdp';
import { runSerialized } from './runner';
import { VIEWPORTS, type BrowserDriver, type BrowserPage, type NetworkErrorEntry, type PageErrorEntry, type Viewport } from './types';

const QA_DIR = 'qa';
const LOAD_TIMEOUT_MS = 60_000;
const MAX_TEXT_CHARS = 32_000;
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]']);

const INSPECT_VIEWPORTS = {
  desktop: VIEWPORTS.desktop,
  tablet: { width: 768, height: 1024, mobile: false },
  mobile: VIEWPORTS.mobile,
} as const satisfies Record<string, Viewport>;
export type InspectViewport = keyof typeof INSPECT_VIEWPORTS;

/** What went wrong on the page while it was looked at. */
interface PageProblems {
  readonly consoleErrors: readonly string[];
  readonly pageErrors: readonly string[];
  readonly networkErrors: readonly string[];
}

interface PreviewSnapshot extends PageProblems {
  readonly url: string;
  readonly title: string;
  readonly snapshot: string;
  readonly mode: 'cdp';
}

interface PreviewScreenshot extends PageProblems {
  /** Relative to the records folder, e.g. `qa/preview-home-desktop-1.png`. */
  readonly path: string;
  readonly url: string;
  readonly viewport: InspectViewport;
  readonly width: number;
  readonly height: number;
}

/** One callout over the page, in the page's CSS pixels from the viewport's top-left. */
interface Callout {
  readonly n: number;
  readonly rect: { readonly x: number; readonly y: number; readonly width: number; readonly height: number };
}

interface AnnotatedShot {
  readonly route: string;
  readonly viewport: { readonly width: number; readonly height: number };
  readonly scrollY?: number;
  readonly pins: readonly Callout[];
}

/** An annotated capture, or why there is none (no Chromium to take it). */
type AnnotatedResult =
  | { readonly screenshotPath: string; readonly absolutePath: string; readonly fallbackReason: null }
  | { readonly screenshotPath: null; readonly absolutePath: null; readonly fallbackReason: string };

export interface InspectOptions {
  readonly driver?: BrowserDriver;
  readonly now?: () => number;
}

/** The URL of `path` on `upstream`, refused unless both are loopback and the path stays on that origin. */
function pageUrl(upstream: string, path = '/'): string {
  const base = new URL(upstream);
  if ((base.protocol !== 'http:' && base.protocol !== 'https:') || !LOOPBACK_HOSTS.has(base.hostname)) {
    throw new Error('Only a loopback preview can be inspected');
  }
  const url = new URL(path.startsWith('/') ? path : `/${path}`, base);
  if (url.origin !== base.origin) throw new Error(`"${path}" leaves the preview`);
  return url.href;
}

/** A file-name-safe stem of a page's path. */
function slug(path: string): string {
  return path.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'home';
}

const messageOf = (entries: readonly PageErrorEntry[], kind: PageErrorEntry['kind']): string[] => entries.filter((entry) => entry.kind === kind).map((entry) => entry.detail);
const networkLine = ({ status, method, url }: NetworkErrorEntry): string => `${status} ${method} ${url}`;

function problemsOf(page: BrowserPage): PageProblems {
  const entries = page.drainErrors();
  return {
    consoleErrors: messageOf(entries, 'console_error'),
    pageErrors: messageOf(entries, 'page_error'),
    networkErrors: (page.drainNetworkErrors?.() ?? []).map(networkLine),
  };
}

type Unavailable = { readonly unavailable: string };

/** Runs `work` on a freshly opened page in the browser queue's turn; the page is always closed. */
function withPage<T>(driver: BrowserDriver, viewport: Viewport, url: string, work: (page: BrowserPage) => Promise<T>): Promise<T | Unavailable> {
  return runSerialized(async () => {
    const signal = AbortSignal.timeout(LOAD_TIMEOUT_MS);
    const opened = await driver.open(signal, { allowHost: allowHostOf(new URL(url)) });
    if ('unavailable' in opened) return opened;
    try {
      await opened.setViewport(viewport);
      await opened.load({ kind: 'url', url });
      await opened.evaluate(SETTLE_SCRIPT);
      return await work(opened);
    } finally {
      await opened.close();
    }
  });
}

/** The visible text, title and errors of one page of the preview; `{ unavailable }` when no Chromium can start. */
export async function inspectPreviewSnapshot(
  upstream: string, input: { readonly path?: string; readonly viewport?: InspectViewport }, { driver = cdpBrowserDriver() }: InspectOptions = {},
): Promise<PreviewSnapshot | Unavailable> {
  const target = pageUrl(upstream, input.path);
  return withPage(driver, INSPECT_VIEWPORTS[input.viewport ?? 'desktop'], target, async (page) => {
    const read = await page.evaluate('({ title: document.title, text: document.body ? document.body.innerText : "", path: location.pathname + location.search })') as
      { title?: unknown; text?: unknown; path?: unknown };
    return {
      url: target, title: String(read.title ?? ''), snapshot: String(read.text ?? '').slice(0, MAX_TEXT_CHARS), mode: 'cdp' as const, ...problemsOf(page),
    };
  });
}

/** Writes `png` into `<recordsDir>/qa/<name>` all at once, so a reader never sees half a file. */
async function keepPng(recordsDir: string, name: string, png: Buffer): Promise<{ path: string; absolute: string }> {
  const folder = join(recordsDir, QA_DIR);
  await mkdir(folder, { recursive: true });
  const absolute = join(folder, name);
  await writeFile(`${absolute}.tmp`, png);
  await rename(`${absolute}.tmp`, absolute);
  return { path: `${QA_DIR}/${name}`, absolute };
}

/** The largest live capture kept, in bytes. */
const MAX_CLIENT_SHOT_BYTES = 2_500_000;
const IMAGE_DATA_URL = /^data:image\/(png|jpeg);base64,/;
const MAGIC = { png: [0x89, 0x50, 0x4e, 0x47], jpeg: [0xff, 0xd8, 0xff] } as const;

/** A live capture the owner's browser took (a `data:image/png|jpeg;base64,` URL) kept in `<recordsDir>/qa/`; null when it is not a sound image within the size bound, so the headless capture takes over. */
export async function saveClientAnnotatedScreenshot(
  recordsDir: string, dataUrl: string, { now = Date.now }: Pick<InspectOptions, 'now'> = {},
): Promise<{ screenshotPath: string; absolutePath: string } | null> {
  const prefix = IMAGE_DATA_URL.exec(dataUrl);
  if (prefix === null || dataUrl.length - prefix[0].length > Math.ceil((MAX_CLIENT_SHOT_BYTES * 4) / 3) + 4) return null;
  const bytes = Buffer.from(dataUrl.slice(prefix[0].length), 'base64');
  const kind = prefix[1] === 'png' ? 'png' : 'jpeg';
  if (bytes.length === 0 || bytes.length > MAX_CLIENT_SHOT_BYTES || !MAGIC[kind].every((byte, index) => bytes[index] === byte)) return null;
  const kept = await keepPng(recordsDir, `annotate-${now()}.png`, bytes);
  return { screenshotPath: kept.path, absolutePath: kept.absolute };
}

/** A screenshot of one page of the preview, kept in `<recordsDir>/qa/`; `{ unavailable }` when no Chromium can start. */
export async function capturePreviewScreenshot(
  upstream: string, recordsDir: string, input: { readonly path?: string; readonly viewport?: InspectViewport; readonly fullPage?: boolean },
  { driver = cdpBrowserDriver(), now = Date.now }: InspectOptions = {},
): Promise<PreviewScreenshot | Unavailable> {
  const target = pageUrl(upstream, input.path);
  const viewport = input.viewport ?? 'desktop';
  const size = INSPECT_VIEWPORTS[viewport];
  const shot = await withPage(driver, size, target, async (page) => ({ png: await page.screenshot(input.fullPage === true), ...problemsOf(page) }));
  if ('unavailable' in shot) return shot;
  const { png, ...problems } = shot;
  const kept = await keepPng(recordsDir, `preview-${slug(input.path ?? '/')}-${viewport}-${now()}.png`, png);
  return { path: kept.path, url: target, viewport, width: size.width, height: size.height, ...problems };
}

/** Draws each callout as a box with a numbered badge, over everything, without catching a click. The colours are the preview-annotation marks', fixed so a shot reads the same on any page. */
function overlayScript(pins: readonly Callout[], scrollY: number): string {
  return `(() => {
  window.scrollTo(0, ${JSON.stringify(scrollY)});
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('style', 'position:fixed;inset:0;width:100vw;height:100vh;z-index:2147483647;pointer-events:none');
  for (const { n, rect } of ${JSON.stringify(pins)}) {
    const box = document.createElementNS(ns, 'rect');
    for (const [key, value] of Object.entries({ x: rect.x, y: rect.y, width: rect.width, height: rect.height, fill: 'rgba(155,133,208,0.12)', stroke: '#9b85d0', 'stroke-width': 2 })) box.setAttribute(key, String(value));
    const badge = document.createElementNS(ns, 'circle');
    for (const [key, value] of Object.entries({ cx: rect.x, cy: rect.y, r: 12, fill: '#9b85d0', stroke: '#ffffff', 'stroke-width': 2 })) badge.setAttribute(key, String(value));
    const label = document.createElementNS(ns, 'text');
    for (const [key, value] of Object.entries({ x: rect.x, y: rect.y + 4.5, 'text-anchor': 'middle', 'font-size': 13, 'font-weight': 700, 'font-family': 'sans-serif', fill: '#191919' })) label.setAttribute(key, String(value));
    label.textContent = String(n);
    svg.append(box, badge, label);
  }
  document.documentElement.append(svg);
  return new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve(true))));
})()`;
}

/** The preview's `route` at the size the owner annotated it, with their callouts drawn on, kept in `<recordsDir>/qa/`. */
export async function captureAnnotatedScreenshot(
  upstream: string, recordsDir: string, input: AnnotatedShot, { driver = cdpBrowserDriver(), now = Date.now }: InspectOptions = {},
): Promise<AnnotatedResult> {
  const target = pageUrl(upstream, input.route);
  const viewport = { width: input.viewport.width, height: input.viewport.height, mobile: input.viewport.width <= 480 };
  const shot = await withPage(driver, viewport, target, async (page) => {
    await page.evaluate(overlayScript(input.pins, input.scrollY ?? 0));
    return page.screenshot(false);
  });
  if ('unavailable' in shot) return { screenshotPath: null, absolutePath: null, fallbackReason: shot.unavailable };
  const kept = await keepPng(recordsDir, `annotate-${now()}.png`, shot);
  return { screenshotPath: kept.path, absolutePath: kept.absolute, fallbackReason: null };
}
