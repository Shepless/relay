// "This computer" as a worker: its live load, what it can run (the same probe a remote worker runs, cached), and
// one-click installs of the standard tools into Relay's own tools folder. Installs are single-flight: two in one
// folder would break each other.
import { isWorkerToolReady, missingInstallableTools, WORKER_BASE_PROVISION_TOOLS, WORKER_INSTALLABLE_AI_TOOLS, WORKER_PROVISIONABLE_TOOLS, type WorkerCapabilities, type WorkerProvisionableTool, type WorkerTelemetry } from '@relay-v3/contract';
import { findChromiumBinary } from '@relay-v3/storage/cdp';
import { probeMachineCapabilities, notReady, type BrowserProbe, type EnvRoot } from '@relay-v3/storage/machine-probe';
import { installTool, osIdFromFile, pathExists, downloadScript, type DownloadScript, type ToolInstallHost } from '@relay-v3/storage/tool-installer';
import { mkdir } from 'node:fs/promises';
import { hostname } from 'node:os';
import type { RunCommand } from '../updater/commands';
import { CodedError } from '../ws/project-served';

const INSTALL_TIMEOUT_MS = 600_000;
/** A probe this old is redone on the next ask, so a tool installed by hand is noticed. */
const PROBE_MAX_AGE_MS = 60 * 60 * 1_000;
/** After a probe fails, a screen's poll does not start another for this long. */
const PROBE_RETRY_MS = 5 * 60 * 1_000;
/** The browser counts when a Chromium binary is found; unlike a worker, this computer does not draw a page to prove it. */
const NOT_DRAWN = 'not checked: this computer only looks for a browser';

/** What the main Relay machine is called. A Docker container's default hostname is its ID, which names nothing to the owner. */
export function machineNameOf(raw: string = hostname()): string {
  const trimmed = raw.trim();
  // 64 is the longest name the views carry.
  return trimmed === '' || /^[0-9a-f]{12}$/.test(trimmed) ? 'Main host' : trimmed.slice(0, 64);
}

export interface LocalHostOptions {
  readonly toolsDir: string;
  readonly run: RunCommand;
  readonly telemetry: () => WorkerTelemetry;
  /** Jobs running on this computer now, and how many it runs at once. */
  readonly load: () => { readonly running: number; readonly slots: number };
  /** Called when `provisioning` or the probed capabilities change. */
  readonly changed?: () => void;
  readonly version?: string | undefined;
  /** The folders of cached project tools on this computer, one per project. */
  readonly environmentRoots?: () => readonly EnvRoot[];
  readonly download?: DownloadScript;
  readonly platform?: NodeJS.Platform;
  readonly uid?: number;
  readonly now?: () => number;
  /** Swapped in tests; production probes the machine. */
  readonly probe?: () => Promise<WorkerCapabilities>;
}

const isAiTool = (tool: WorkerProvisionableTool): boolean => (WORKER_INSTALLABLE_AI_TOOLS as readonly string[]).includes(tool);

async function probeBrowser(): Promise<BrowserProbe> {
  const { path, reason } = findChromiumBinary();
  return path ? { browser: { ready: true }, webgl: notReady(NOT_DRAWN) } : { browser: notReady(reason), webgl: notReady(reason) };
}

export function createLocalHost({
  toolsDir, run, telemetry, load, changed = () => undefined, version, environmentRoots, download = downloadScript, platform = process.platform,
  uid = process.getuid?.() ?? 1, now = Date.now, probe = () => probeMachineCapabilities(probeBrowser, { version, ...(environmentRoots ? { envRoots: environmentRoots } : {}) }),
}: LocalHostOptions) {
  let last: { readonly at: number; readonly found: WorkerCapabilities } | undefined;
  let failedAt: number | undefined;
  let probing: Promise<WorkerCapabilities> | undefined;
  let provisioning: Promise<unknown> | undefined;

  const refresh = (): Promise<WorkerCapabilities> =>
    (probing ??= probe()
      .then(
        (found) => {
          last = { found, at: now() };
          failedAt = undefined;
          changed();
          return found;
        },
        (error: unknown) => {
          failedAt = now();
          throw error;
        },
      )
      .finally(() => (probing = undefined)));

  const host: ToolInstallHost = {
    toolsDir, download, platform, uid, osId: osIdFromFile, exists: pathExists, apt: { listsFresh: false },
    run: async (command, args, { env, timeoutMs }) => {
      const { code, output } = await run(command, args, timeoutMs ?? INSTALL_TIMEOUT_MS, env);
      if (code !== 0) throw new Error(output.trim().slice(-500) || `${command} exited with code ${code}`);
      return output;
    },
  };

  /** The provisionable tools that did not pass their probe. */
  const missing = async (): Promise<readonly WorkerProvisionableTool[]> => {
    const found = last?.found ?? (await refresh());
    return missingInstallableTools(found, WORKER_PROVISIONABLE_TOOLS);
  };

  return {
    /** What is known of this computer now; a first look or an old one starts a probe in the background, so a screen never waits on it. */
    snapshot(): { readonly running: number; readonly slots: number; readonly telemetry: WorkerTelemetry; readonly capabilities: WorkerCapabilities | null; readonly provisioning: boolean } {
      const stale = !last || now() - last.at > PROBE_MAX_AGE_MS;
      if (stale && (failedAt === undefined || now() - failedAt > PROBE_RETRY_MS)) refresh().catch(() => undefined);
      return { ...load(), telemetry: telemetry(), capabilities: last?.found ?? null, provisioning: provisioning !== undefined };
    },
    async reprobe(): Promise<void> {
      await refresh();
    },
    /**
     * Installs what is missing of `tools` (the base ones when left out) and probes again; an AI tool already installed is
     * upgraded in place, any other ready tool is skipped. An install that ran but left the tool unusable is a failure.
     */
    async provision(tools?: readonly WorkerProvisionableTool[]): Promise<readonly { readonly tool: WorkerProvisionableTool; readonly error: string | null }[]> {
      if (provisioning) throw new CodedError('conflict', 'Tools are already being installed on this computer; wait for it to finish');
      const work = (async () => {
        const absent = await missing();
        const wanted = [...new Set(tools ?? absent.filter((tool) => (WORKER_BASE_PROVISION_TOOLS as readonly string[]).includes(tool)))].filter((tool) => isAiTool(tool) || absent.includes(tool));
        await mkdir(toolsDir, { recursive: true, mode: 0o700 });
        host.apt.listsFresh = false;
        const results: { tool: WorkerProvisionableTool; error: string | null }[] = [];
        for (const tool of wanted) {
          try {
            await installTool(tool, host);
            results.push({ tool, error: null });
          } catch (error) {
            results.push({ tool, error: (error instanceof Error ? error.message : String(error)).slice(-500) });
          }
        }
        return results;
      })();
      provisioning = work;
      changed();
      try {
        const results = await work;
        const after = await refresh().catch(() => null);
        return results.map((each) => (each.error !== null || after === null || isWorkerToolReady(after, each.tool) ? each : { tool: each.tool, error: 'installed but not usable' }));
      } finally {
        provisioning = undefined;
        changed();
      }
    }
  };
}
