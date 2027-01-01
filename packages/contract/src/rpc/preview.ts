import { previewAdapterKind, previewCapabilities, previewConfig, previewSurface, STACK_ICON_KEYS } from '../preview-config';
import { array, boolean, branded, discriminated, literal, nullable, number, object, oneOf, optional, string } from '../schema';
import { count, done, limit, name, none, procedure, sessionId, timestamp } from './common';

/** Omit the session for the main project preview. */
export const previewSlot = { sessionId: optional(sessionId) };
const runState = oneOf(['stopped', 'starting', 'running', 'failed']);
/**
 * A branch checked out in one of the project's worktree folders; `branch` is null for a detached checkout. A slice's
 * worktree also names its `sliceId` (a prefix when only the branch name told) and `label`, the subject of its newest commit.
 */
const target = object({ branch: nullable(name), path: name, sliceId: optional(name), label: optional(name) });
/** Starting may name the branch/worktree to run (null: the project's own checkout); omitted, the one last used. */
const startOptions = { target: optional(nullable(target)) };
const int = number({ integer: true });
/** The most text one `stdin` write carries. */
const STDIN_MAX_CHARS = 4_096;
const stdinText = branded(`text of at most ${STDIN_MAX_CHARS} characters`, (value: string): value is string => value.length <= STDIN_MAX_CHARS);

/** One service of the running preview, with what its adapter knows of it. */
const service = object({
  name,
  state: runState,
  port: optional(nullable(count)),
  pid: optional(nullable(count)),
  exitCode: optional(nullable(int)),
  /** The service the page is shown from. */
  entry: optional(boolean()),
  detail: optional(nullable(string())),
});

/** One service, process, Compose file or command the repository scan found, drawn with the brand icon of its stack. */
const detectedItem = object({
  id: name,
  name,
  framework: string(),
  stackIcon: oneOf(STACK_ICON_KEYS),
  /** Relative to the checkout; empty for its root. */
  cwd: string(),
  command: string(),
  /** `'auto'` when the host hands the service `$PORT`; null when it has none. */
  port: nullable(string()),
  role: oneOf(['http_entry', 'process', 'compose', 'console']),
  detail: string(),
});

/** What one annotation may carry: callouts over a page, or lines of a console's output. */
export const ANNOTATE_LIMITS = { pins: 20, consoleLines: 200 } as const;
const MAX_PINS = ANNOTATE_LIMITS.pins;
/** Page sizes the annotation overlay is captured at, in CSS pixels; Chromium's own capture ceiling is 16,384, and a narrow Device Mode pane is not clamped up. */
const pageSize = number({ integer: true, min: 1, max: 16_384 });
const rectNumber = number({ min: 0, max: 100_000 });

/** The most characters a live page capture's data URL carries: 2.5 MB of image as base64, plus its prefix. */
const SCREENSHOT_DATA_URL_MAX_CHARS = 3_500_000;
const screenshotDataUrl = branded(`data URL of at most ${SCREENSHOT_DATA_URL_MAX_CHARS} characters`, (value: string): value is string => value.length <= SCREENSHOT_DATA_URL_MAX_CHARS);

/** One numbered callout the owner drew on the page: an element or a free box, with a category and a note. */
const pin = object({
  n: number({ integer: true, min: 1, max: MAX_PINS }),
  mode: oneOf(['element', 'box']),
  category: oneOf(['layout', 'bug', 'performance', 'copy']),
  note: string(),
  selector: optional(nullable(string())),
  text: optional(nullable(string())),
  rect: object({ x: rectNumber, y: rectNumber, width: rectNumber, height: rectNumber }),
});

/** The owner's own annotation of a web page (callouts over a screenshot) or of a console preview's output (a line range), sent to the workspace chat or Lead. */
const annotation = discriminated(
  'kind',
  object({
    ...previewSlot,
    kind: literal('web'),
    route: string(),
    viewport: object({ width: pageSize, height: pageSize }),
    scrollY: optional(count),
    target: optional(nullable(string())),
    /** One to `ANNOTATE_LIMITS.pins`; the engine refuses any other count. */
    pins: array(pin),
    consoleErrors: optional(array(string())),
    networkErrors: optional(array(string())),
    /** The framed page as the Dev Bridge saw it live, callouts drawn on; the engine keeps it when it is a sound PNG/JPEG; without one the pins go on without a screenshot. */
    screenshotDataUrl: optional(screenshotDataUrl),
  }),
  object({
    ...previewSlot,
    kind: literal('console'),
    fromLine: number({ integer: true, min: 1 }),
    toLine: number({ integer: true, min: 1 }),
    /** At most `ANNOTATE_LIMITS.consoleLines`; the engine refuses more. */
    lines: array(string()),
    tag: oneOf(['bug', 'performance', 'question', 'note']),
    note: string(),
    command: optional(string()),
    target: optional(nullable(string())),
    exitCode: optional(nullable(int)),
  }),
);

/** The host's Preview Browser for a web preview: whether it can be opened at all (and why not), is closed, starting or open. */
const previewBrowser = object({ state: oneOf(['unavailable', 'closed', 'launching', 'open']), reason: nullable(string()) });

/** The running product preview: its state, surface, services, logs and saved configuration. */
export const PREVIEW_PROCEDURES = {
  'preview.status': procedure(
    object(previewSlot),
    object({
      state: runState,
      /** How the preview is shown, and what its adapter can do. */
      surface: previewSurface,
      capabilities: previewCapabilities,
      /** What the preview runs; null while none is saved (a project not set up yet). */
      config: nullable(previewConfig),
      url: nullable(name),
      /** Where the preview is (or would be) shown, known even while stopped; null when only a running one has an address. */
      publicUrl: optional(nullable(name)),
      pinned: boolean(),
      services: array(service),
      /** The adapter the preview runs (or will start) with. */
      adapter: previewAdapterKind,
      /** The branch/worktree shown; null when it is the project's own checkout. */
      target: nullable(target),
      /** Every branch/worktree the preview can be started on. */
      targets: array(target),
      startedAt: optional(nullable(timestamp)),
      lastExitCode: optional(nullable(int)),
      lastError: optional(nullable(string())),
      /** The steps of a start under way (install, build, boot), as an adapter reports them. */
      steps: optional(array(object({ label: string(), state: oneOf(['done', 'running', 'failed']), durationMs: optional(nullable(count)) }))),
      /** Whether an external preview's provider can be reached. */
      externalAvailable: optional(boolean()),
      /** Whether the checkout the running preview was started on has new commits since (e.g. a slice merged): it shows the old source until restarted. */
      sourceUpdated: optional(boolean()),
      /** The host Preview Browser; omitted for console and external previews and for adapters that serve no page over HTTP. */
      browser: optional(previewBrowser),
    }),
  ),
  'preview.logs': procedure(object({ ...previewSlot, service: optional(name), lines: optional(limit) }), object({ lines: array(string()) })),
  'preview.control': procedure(
    discriminated(
      'action',
      // `args` run a console preview's command with these arguments, this once
      object({ ...previewSlot, action: literal('start'), ...startOptions, args: optional(array(string())) }),
      // `onlyOn`: stop only a preview showing this worktree folder (a hand-off or discard), leaving any other one running
      object({ ...previewSlot, action: literal('stop'), onlyOn: optional(name) }),
      object({ ...previewSlot, action: literal('restart'), ...startOptions, args: optional(array(string())) }),
      object({ ...previewSlot, action: literal('rebuild'), ...startOptions }),
      object({ ...previewSlot, action: literal('refresh') }),
      object({ ...previewSlot, action: literal('restartService'), service: name }),
      /** "Keep running": a pinned preview is never stopped for being idle. */
      object({ ...previewSlot, action: literal('pin'), pinned: boolean() }),
      object({ ...previewSlot, action: literal('stdin'), data: stdinText }),
      object({ ...previewSlot, action: literal('clearLogs') }),
      object({ ...previewSlot, action: literal('openBrowser') }),
      object({ ...previewSlot, action: literal('closeBrowser') }),
    ),
    done,
  ),
  /** Saves what the preview runs, and with `startNew` starts it afresh with that. */
  'preview.configure': procedure(object({ config: previewConfig, startNew: boolean() }), done),
  /** Reads the checkout's manifests for what it runs and the `PreviewConfig` that would run it; null when nothing is recognised. */
  'preview.detect': procedure(
    none,
    object({
      /** The manifest the first item was found in, e.g. `package.json`; `none` when nothing was recognised. */
      source: string(),
      detectedAt: timestamp,
      items: array(detectedItem),
      suggested: nullable(previewConfig),
    }),
  ),
  /** Captures the owner's callouts over the page (web) or takes their console line range, and sends it to the selected workspace chat or, by default, Lead. Served by the engine. */
  'preview.annotate': procedure(annotation, object({ sessionId, screenshotPath: nullable(name), messageSent: boolean() })),
} as const;
