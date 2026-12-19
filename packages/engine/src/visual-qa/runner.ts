// Runs one Visual QA pass: validates the target (a project .html file inside `root`, or a loopback URL), then, one run
// at a time, opens a browser page and for each viewport x tint audits the layout and writes
// `<stem>-<viewport>[-<tint>].png` into `outDir`. The page is always closed, whatever happens.
import { mkdir, readFile, realpath, stat, writeFile } from 'node:fs/promises';
import { basename, extname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { AUDIT_SCRIPT, FRAMES_SCRIPT, SETTLE_SCRIPT, tintScript, waitForScript } from './audit-script';
import { allowHostOf, cdpBrowserDriver } from './cdp';
import {
  QA_ISSUE_KINDS, TINT_ATTRS, VIEWPORTS,
  type AuditFinding, type BrowserDriver, type BrowserPage, type PageSource, type QaIssue, type TintAttr,
  type ViewportName, type VisualQaCapture, type VisualQaErrorCode, type VisualQaRequest, type VisualQaResult,
} from './types';

const MAX_CAPTURES = 12;
const DEFAULT_TIMEOUT_MS = 90_000;
const MAX_TIMEOUT_MS = 300_000;
const MAX_HTML_BYTES = 5 * 1024 * 1024;
const MAX_SELECTOR_CHARS = 500;
/** Tints become file-name parts, so they are short slugs. */
const TINT = /^[a-z0-9][a-z0-9_-]{0,31}$/i;
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]']);

/** A request refused before any browser starts; its message is shown as is. */
class RequestError extends Error {}

interface Plan {
  readonly source: PageSource;
  /** The one loopback `host:port` the browser may reach: set for URL targets only, never for static HTML. */
  readonly allowHost?: string;
  readonly stem: string;
  readonly outDir: string;
  readonly viewports: readonly ViewportName[];
  readonly tints: readonly (string | null)[];
  readonly tintAttr: TintAttr;
  readonly fullPage: boolean;
  readonly waitForSelector: string | null;
}

/** A loopback http(s) URL with no credentials; anything else (other hosts, `file:`, `data:`) is refused. */
function loopbackUrl(target: string): URL {
  let url: URL;
  try {
    url = new URL(target);
  } catch {
    throw new RequestError(`"${target}" is not a valid URL`);
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new RequestError(`Only http(s) URLs can be checked, not ${url.protocol}`);
  if (url.username !== '' || url.password !== '') throw new RequestError('URLs carrying credentials are refused');
  if (!LOOPBACK_HOSTS.has(url.hostname)) throw new RequestError('Only loopback URLs (127.0.0.1, localhost, ::1) can be checked');
  return url;
}

/** The text of a `.html` file whose real path (symlinks resolved) lies inside `root`. */
async function projectHtml(target: string, root: string): Promise<{ html: string; name: string }> {
  const realRoot = await realpath(root);
  let real: string;
  try {
    real = await realpath(resolve(realRoot, target));
  } catch {
    throw new RequestError(`${target} does not exist`);
  }
  const inside = relative(realRoot, real);
  if (inside === '' || inside === '..' || inside.startsWith(`..${sep}`) || isAbsolute(inside)) {
    throw new RequestError(`${target} is outside the project`);
  }
  if (extname(real).toLowerCase() !== '.html') throw new RequestError(`${target} is not an .html file`);
  const info = await stat(real);
  if (!info.isFile() || info.size > MAX_HTML_BYTES) throw new RequestError(`${target} is not a file of at most 5 MB`);
  return { html: await readFile(real, 'utf8'), name: basename(real, extname(real)) };
}

/** A file-name-safe stem: lowercase words joined by `-`. */
function slug(text: string): string {
  return text.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60) || 'page';
}

async function sourceOf(target: string, root: string): Promise<{ source: PageSource; name: string; allowHost?: string }> {
  if (/^[a-z][a-z0-9+.-]*:/i.test(target)) {
    const url = loopbackUrl(target);
    return { source: { kind: 'url', url: url.href }, name: `${url.hostname}${url.pathname}`, allowHost: allowHostOf(url) };
  }
  const { html, name } = await projectHtml(target, root);
  return { source: { kind: 'html', html }, name };
}

function capturesOf(request: VisualQaRequest): Pick<Plan, 'viewports' | 'tints' | 'tintAttr'> {
  const viewports = [...new Set(request.viewports ?? (['desktop', 'mobile'] as const))];
  if (viewports.length === 0 || viewports.some((name) => !Object.hasOwn(VIEWPORTS, name))) {
    throw new RequestError(`Viewports must be some of: ${Object.keys(VIEWPORTS).join(', ')}`);
  }
  const tints = [...new Set(request.tints ?? [])];
  if (tints.some((tint) => !TINT.test(tint))) throw new RequestError('Tints are 1-32 letters, digits, "-" or "_"');
  const tintAttr = request.tintAttr ?? 'data-tint';
  if (!TINT_ATTRS.includes(tintAttr)) throw new RequestError(`The tint attribute must be one of: ${TINT_ATTRS.join(', ')}`);
  const count = viewports.length * Math.max(1, tints.length);
  if (count > MAX_CAPTURES) throw new RequestError(`${count} captures asked for; at most ${MAX_CAPTURES} per run`);
  return { viewports, tints: tints.length > 0 ? tints : [null], tintAttr };
}

async function planOf(request: VisualQaRequest): Promise<Plan> {
  const captures = capturesOf(request);
  const selector = request.waitForSelector ?? null;
  if (selector !== null && (selector.trim() === '' || selector.length > MAX_SELECTOR_CHARS)) {
    throw new RequestError(`waitForSelector must be 1-${MAX_SELECTOR_CHARS} characters`);
  }
  const { source, name, allowHost } = await sourceOf(request.target, request.root);
  return {
    ...captures, source, ...(allowHost === undefined ? {} : { allowHost }), stem: slug(request.title ?? name), outDir: resolve(request.outDir),
    fullPage: request.fullPage ?? false, waitForSelector: selector,
  };
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function failure(error: VisualQaErrorCode, detail: string): VisualQaResult {
  return { ok: false, error, detail };
}

/** `work`, rejected as soon as `signal` aborts, whatever the driver does. */
function untilAborted<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((done, fail) => {
    const onAbort = () => fail(new Error(`Visual QA stopped: ${message(signal.reason)}`));
    if (signal.aborted) return onAbort();
    signal.addEventListener('abort', onAbort, { once: true });
    work.then(done, fail).finally(() => signal.removeEventListener('abort', onAbort));
  });
}

/** The well-formed findings the in-page audit returned. */
function findingsOf(value: unknown): AuditFinding[] {
  if (!Array.isArray(value)) return [];
  return value.filter((item: Partial<Record<keyof AuditFinding, unknown>> | null): item is AuditFinding => typeof item === 'object'
    && item !== null && QA_ISSUE_KINDS.some((kind) => kind === item.kind)
    && typeof item.selector === 'string' && typeof item.detail === 'string');
}

async function load(page: BrowserPage, plan: Plan, step: <T>(work: Promise<T>) => Promise<T>): Promise<void> {
  await step(page.load(plan.source));
  await step(page.evaluate(SETTLE_SCRIPT));
  if (plan.waitForSelector === null) return;
  const found = await step(page.evaluate(waitForScript(plan.waitForSelector, 10_000)));
  if (found !== true) throw new Error(`"${plan.waitForSelector}" never appeared on the page`);
}

async function shoot(page: BrowserPage, plan: Plan, signal: AbortSignal): Promise<VisualQaResult> {
  const step = <T>(work: Promise<T>) => untilAborted(work, signal);
  await mkdir(plan.outDir, { recursive: true });
  const captures: VisualQaCapture[] = [];
  const issues: QaIssue[] = [];
  for (const [index, viewport] of plan.viewports.entries()) {
    await step(page.setViewport(VIEWPORTS[viewport]));
    if (index === 0) await load(page, plan, step);
    for (const tint of plan.tints) {
      await step(page.evaluate(tint === null ? FRAMES_SCRIPT : tintScript(plan.tintAttr, tint)));
      const findings = findingsOf(await step(page.evaluate(AUDIT_SCRIPT)));
      issues.push(...findings.map((finding) => ({ ...finding, viewport, tint })));
      const file = join(plan.outDir, `${plan.stem}-${viewport}${tint === null ? '' : `-${tint}`}.png`);
      await writeFile(file, await step(page.screenshot(plan.fullPage)));
      captures.push({ viewport, tint, file });
    }
  }
  for (const { kind, detail } of page.drainErrors()) issues.push({ kind, viewport: null, tint: null, selector: '', detail });
  return { ok: true, captures, issues };
}

async function capture(plan: Plan, driver: BrowserDriver, signal: AbortSignal): Promise<VisualQaResult> {
  if (signal.aborted) return failure('capture_failed', `Visual QA stopped: ${message(signal.reason)}`);
  let opened: Awaited<ReturnType<BrowserDriver['open']>>;
  try {
    opened = await driver.open(signal, plan.allowHost === undefined ? {} : { allowHost: plan.allowHost });
  } catch (error) {
    return failure('capture_failed', message(error));
  }
  if ('unavailable' in opened) return failure('browser_unavailable', opened.unavailable);
  try {
    return await shoot(opened, plan, signal);
  } catch (error) {
    return failure('capture_failed', message(error));
  } finally {
    await opened.close();
  }
}

/** One browser per engine at a time: each run's turn comes after every run called before it (a queued run's timeout starts only at its turn). */
let tail: Promise<void> = Promise.resolve();

/** Joins the queue now, in call order; `release` frees the slot only once the run's own turn has come and gone. */
function reserveTurn(): { readonly turn: Promise<void>; readonly release: () => void } {
  let release!: () => void;
  const done = new Promise<void>((resolve) => (release = resolve));
  const turn = tail;
  tail = turn.then(() => done);
  return { turn, release };
}

/** Runs `work` in its turn on the engine's one browser queue, shared by Visual QA and preview inspection. */
export async function runSerialized<T>(work: () => Promise<T>): Promise<T> {
  const { turn, release } = reserveTurn();
  try {
    await turn;
    return await work();
  } finally {
    release();
  }
}

/** Audits and captures `request.target`; never throws, every failure is a typed result. */
export async function runVisualQa(request: VisualQaRequest, driver: BrowserDriver = cdpBrowserDriver()): Promise<VisualQaResult> {
  const { turn, release } = reserveTurn();
  try {
    let plan: Plan;
    try {
      plan = await planOf(request);
    } catch (error) {
      return failure('invalid_request', error instanceof RequestError ? error.message : `Could not read the target: ${message(error)}`);
    }
    if (request.signal) {
      try {
        // releasing while still queued is safe: `tail` waits on `turn` before `done`, so the next run still follows the in-flight one
        await untilAborted(turn, request.signal);
      } catch (error) {
        return failure('capture_failed', message(error));
      }
    } else {
      await turn;
    }
    // the timeout covers the capture itself, never the wait for the browser
    const timeoutMs = Math.min(Math.max(request.timeoutMs ?? DEFAULT_TIMEOUT_MS, 1), MAX_TIMEOUT_MS);
    const signal = AbortSignal.any([AbortSignal.timeout(timeoutMs), ...(request.signal ? [request.signal] : [])]);
    return await capture(plan, driver, signal);
  } finally {
    release();
  }
}
