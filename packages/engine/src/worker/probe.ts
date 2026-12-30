// What this machine can really do: the shared prober (`@relay-v3/storage/machine-probe`) checks the tools; this file adds
// the browser, which counts only once it has drawn a page, and keeps the answer fresh.
import { parseSemver, type WorkerAiTool, type WorkerCapabilities } from '@relay-v3/contract';
import { ENVIRONMENTS_FOLDER, notReady, probeMachineCapabilities, probeSignedIn as probeAiSignedIn, type EnvRoot, type ProbeRun } from '@relay-v3/storage/machine-probe';
import { readdir, rm } from 'node:fs/promises';
import { platform } from 'node:os';
import { join } from 'node:path';
import { prune, removeFolder } from '../execution/machine-tools';
import { cdpBrowserDriver } from '../visual-qa/cdp';
import type { BrowserDriver, BrowserPage } from '../visual-qa/types';

/** Replaced by esbuild's `define` in scripts/build.mjs; undefined when run unbundled. */
declare const __RELAY_BUILD_VERSION__: string | undefined;
/** The release this daemon was built as; none for a source build, which cannot update itself. */
const BUILD_VERSION = typeof __RELAY_BUILD_VERSION__ === 'string' && parseSemver(__RELAY_BUILD_VERSION__) ? __RELAY_BUILD_VERSION__ : undefined;

const BROWSER_TIMEOUT_MS = 60_000;
/** Old enough to probe again at the next connection, so a new tool or a one-off failure is noticed. */
const PROBE_MAX_AGE_MS = 60 * 60 * 1_000;

export type { ProbeRun };

/** Asks one AI tool, in a throwaway folder, whether it is signed in now. */
export const probeSignedIn = (tool: WorkerAiTool, run?: ProbeRun): Promise<boolean> => probeAiSignedIn(tool, run ? { run } : {});

const MARKER = 'relay-probe';
/** Clears a 3D canvas to red and reads the pixel back, so a context that exists but cannot draw does not pass. */
const WEBGL_CHECK = `(() => {
  const gl = document.createElement('canvas').getContext('webgl2') ?? document.createElement('canvas').getContext('webgl');
  if (!gl) return false;
  gl.clearColor(1, 0, 0, 1);
  gl.clear(gl.COLOR_BUFFER_BIT);
  const pixel = new Uint8Array(4);
  gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, pixel);
  return pixel[0] === 255 && pixel[3] === 255;
})()`;

type Feature = WorkerCapabilities['browser'];
async function probeWebgl(page: BrowserPage): Promise<Feature> {
  try {
    return (await page.evaluate(WEBGL_CHECK)) === true ? { ready: true } : notReady('no working 3D context');
  } catch (error) {
    return notReady(error);
  }
}

async function probeBrowser(driver: BrowserDriver): Promise<{ browser: Feature; webgl: Feature }> {
  const both = (why: unknown) => ({ browser: notReady(why), webgl: notReady(why) });
  let page: BrowserPage | undefined;
  try {
    const opened = await driver.open(AbortSignal.timeout(BROWSER_TIMEOUT_MS));
    if ('unavailable' in opened) return both(opened.unavailable);
    page = opened;
    await page.load({ kind: 'html', html: `<body>${MARKER}</body>` });
    const drew = (await page.evaluate('document.body.textContent')) === MARKER && (await page.screenshot(false)).length > 0;
    return drew ? { browser: { ready: true }, webgl: await probeWebgl(page) } : both('the browser did not draw the page');
  } catch (error) {
    return both(error);
  } finally {
    await page?.close();
  }
}

interface ProbeOptions {
  readonly run?: ProbeRun;
  readonly browser?: BrowserDriver;
  readonly platform?: NodeJS.Platform;
  /** The worker's home, whose `environments` folder holds its cached project tools. */
  readonly home?: string;
}

/** One root per project folder under `environments/`. */
async function workerEnvRoots(envs: string): Promise<EnvRoot[]> {
  const entries = await readdir(envs, { withFileTypes: true }).catch(() => []);
  return entries.filter((entry) => entry.isDirectory()).map((entry) => ({ root: join(envs, entry.name), projectId: entry.name }));
}

/**
 * At worker start: clears the flat `environments/<key>` layout older builds used (its `<key>.ready` markers and folders sit
 * directly in `environments/`), then drops every project's tool folders unused for 14 days. Needs the worker's home claimed.
 */
export async function sweepWorkerEnvironments(home: string, now: () => number = Date.now): Promise<void> {
  const envs = join(home, ENVIRONMENTS_FOLDER);
  const entries = await readdir(envs, { withFileTypes: true }).catch(() => []);
  const names = new Set(entries.map((entry) => entry.name));
  const flat = entries.filter((entry) => !entry.isDirectory() || names.has(`${entry.name}.ready`));
  // Folders first (older builds left them read-only), markers after: an interrupted start never leaves an unmarked
  // `<key>` folder behind to be mistaken for a project's folder next time.
  await Promise.all(flat.filter((entry) => entry.isDirectory()).map((entry) => removeFolder(join(envs, entry.name))));
  await Promise.all(flat.filter((entry) => !entry.isDirectory()).map((entry) => rm(join(envs, entry.name), { force: true })));
  const projects = entries.filter((entry) => entry.isDirectory() && !flat.includes(entry));
  await Promise.all(projects.map((entry) => prune(join(envs, entry.name), new Set(), now())));
}

/** Probes every known tool, the browser and 3D drawing. */
export async function probeCapabilities({ run, browser = cdpBrowserDriver(), platform: os = platform(), home }: ProbeOptions = {}): Promise<WorkerCapabilities> {
  const envRoots = async (): Promise<EnvRoot[]> => (home === undefined ? [] : workerEnvRoots(join(home, ENVIRONMENTS_FOLDER)));
  return probeMachineCapabilities(() => probeBrowser(browser), { platform: os, version: BUILD_VERSION, envRoots, ...(run ? { run } : {}) });
}

export interface Capabilities {
  (): Promise<WorkerCapabilities>;
  /** Probes the machine again now, however new the last answer is. */
  refresh(): Promise<WorkerCapabilities>;
  /** Settles once no probe is running, so a `refresh` after it sees every change made before this call. */
  idle(): Promise<void>;
  /** Records a newer answer about one AI tool without probing the whole machine again. */
  setSignedIn(tool: WorkerAiTool, signedIn: boolean): Promise<WorkerCapabilities>;
  /** Records a newer answer about admin rights without probing the whole machine again. */
  setAdmin(admin: NonNullable<WorkerCapabilities['admin']>): Promise<WorkerCapabilities>;
}

/** Probes on first use, then again only once the last answer is old. */
export function freshCapabilities(probe: () => Promise<WorkerCapabilities>, now: () => number = () => performance.now()): Capabilities {
  let last: { readonly at: number; readonly found: WorkerCapabilities } | undefined;
  /** The probe running now, shared by everyone who asks meanwhile: two at once would slow and confuse each other. */
  let probing: Promise<WorkerCapabilities> | undefined;
  const refresh = (): Promise<WorkerCapabilities> =>
    (probing ??= probe()
      .then((found) => (last = { found, at: now() }).found)
      .finally(() => (probing = undefined)));
  const current = async (): Promise<WorkerCapabilities> => (!last || now() - last.at > PROBE_MAX_AGE_MS ? refresh() : last.found);
  /** Changes the last answer whatever its age: the owner is waiting on this one, and an old probe is redone at the next connection. */
  const amend = async (change: (found: WorkerCapabilities) => WorkerCapabilities): Promise<WorkerCapabilities> => {
    if (!last) await current();
    last = { found: change(last!.found), at: last!.at };
    return last.found;
  };
  return Object.assign(current, {
    refresh,
    idle: async (): Promise<void> => void (await probing?.catch(() => undefined)),
    setSignedIn: (tool: WorkerAiTool, signedIn: boolean): Promise<WorkerCapabilities> =>
      amend((found) => ({ ...found, tools: found.tools.map((each) => (each.name === tool ? { ...each, signedIn } : each)) })),
    setAdmin: (admin: NonNullable<WorkerCapabilities['admin']>): Promise<WorkerCapabilities> => amend((found) => ({ ...found, admin })),
  });
}
