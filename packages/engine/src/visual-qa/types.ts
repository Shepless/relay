// The Visual QA contract: what a run is asked for, what it captures and finds, and the narrow browser seam
// (`BrowserDriver` -> `BrowserPage`) the runner drives, so tests swap in a fake and production speaks CDP.

/** The fixed capture sizes: a laptop and a 390px phone. */
export const VIEWPORTS = {
  desktop: { width: 1280, height: 800, mobile: false },
  mobile: { width: 390, height: 844, mobile: true },
} as const;

export type ViewportName = keyof typeof VIEWPORTS;
/** A capture size; wider than the two fixed ones so a preview can be shown at the size the owner annotated it. */
export interface Viewport { readonly width: number; readonly height: number; readonly mobile: boolean }

/** The `<html>` attribute a tint is set on. */
export const TINT_ATTRS = ['data-tint', 'data-theme'] as const;
export type TintAttr = (typeof TINT_ATTRS)[number];

export const QA_ISSUE_KINDS = [
  'horizontal_overflow', 'zero_height_container', 'clipped_overlay', 'fixed_vh_overlay', 'broken_image',
  'page_error', 'console_error',
] as const;
type QaIssueKind = (typeof QA_ISSUE_KINDS)[number];

/** One problem found; `viewport`/`tint` are null for page-wide errors not tied to one capture. */
export interface QaIssue {
  readonly kind: QaIssueKind;
  readonly viewport: ViewportName | null;
  readonly tint: string | null;
  /** A short CSS-like path to the element, empty for page-wide issues. */
  readonly selector: string;
  readonly detail: string;
}

/** A layout issue as the in-page audit reports it, before it is tagged with its capture. */
export interface AuditFinding {
  readonly kind: QaIssueKind;
  readonly selector: string;
  readonly detail: string;
}

/** A script error or `console.error` the page raised. */
export interface PageErrorEntry {
  readonly kind: 'page_error' | 'console_error';
  readonly detail: string;
}

/** A request the page made that failed (HTTP status 400 or more). */
export interface NetworkErrorEntry {
  readonly status: number;
  readonly url: string;
  readonly method: string;
}

export interface VisualQaRequest {
  /** A project `.html` file (relative to `root`) or a loopback `http(s)://` URL. */
  readonly target: string;
  /** The project folder static HTML must live inside. */
  readonly root: string;
  /** Where the PNGs are written. */
  readonly outDir: string;
  /** Names the PNGs (sanitised); defaults to the target's file name or host. */
  readonly title?: string;
  readonly viewports?: readonly ViewportName[];
  readonly tints?: readonly string[];
  readonly tintAttr?: TintAttr;
  readonly fullPage?: boolean;
  readonly waitForSelector?: string;
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
}

export interface VisualQaCapture {
  readonly viewport: ViewportName;
  readonly tint: string | null;
  /** Absolute path of the PNG written. */
  readonly file: string;
}

export type VisualQaErrorCode = 'browser_unavailable' | 'invalid_request' | 'capture_failed';

export type VisualQaResult =
  | { readonly ok: true; readonly captures: readonly VisualQaCapture[]; readonly issues: readonly QaIssue[] }
  | { readonly ok: false; readonly error: VisualQaErrorCode; readonly detail: string };

/** What a page shows: HTML set as the document's content, or a loopback URL navigated to. */
export type PageSource = { readonly kind: 'html'; readonly html: string } | { readonly kind: 'url'; readonly url: string };

/** One open browser tab; `close()` is idempotent and always tears the browser down. */
export interface BrowserPage {
  setViewport(viewport: Viewport): Promise<void>;
  load(source: PageSource): Promise<void>;
  /** Evaluates `expression` in the page, awaiting a returned promise, and returns its JSON value. */
  evaluate(expression: string): Promise<unknown>;
  screenshot(fullPage: boolean): Promise<Buffer>;
  /** The errors raised since the last call. */
  drainErrors(): readonly PageErrorEntry[];
  /** The failed requests (status >= 400) since the last call, when the page watches the network. */
  drainNetworkErrors?(): readonly NetworkErrorEntry[];
  close(): Promise<void>;
}

/** What a browser may reach beyond the network fence: nothing (static HTML) or one exact loopback `host:port` (a preview). */
export interface BrowserOpenOptions {
  readonly allowHost?: string;
}

export interface BrowserDriver {
  /** A fresh page, or why no browser can be started. */
  open(signal: AbortSignal, options?: BrowserOpenOptions): Promise<BrowserPage | { readonly unavailable: string }>;
}
