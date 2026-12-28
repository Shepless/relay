// Installing tools on this worker: the shared installer (`@relay-v3/storage/tool-installer`) holds every recipe; this
// file queues the jobs, runs commands in a supervised, scrubbed process group, and reports back to the server.
import {
  isWorkerToolReady, WORKER_PROVISIONABLE_TOOLS, type ServerFrame, type WorkerFrame, type WorkerProvisionableTool,
} from '@relay-v3/contract';
import { spawn } from 'node:child_process';
import { join } from 'node:path';
import { downloadScript, installTool, osIdFromFile, pathExists, type Caveat, type DownloadScript, type ToolInstallHost } from '@relay-v3/storage/tool-installer';
import { TOOLS_FOLDER } from './credential';
import type { WorkerSession } from './link';
import { scrub } from './log-ring';
import type { Capabilities } from './probe';
import type { Supervise } from './supervision';

/** Per command: an AI CLI stays within the server's wait for `tool_installed`; packages, a compiler or a browser get longer. */
const INSTALL_TIMEOUT_MS = 120_000;
/** How much of a program's error output is kept while it runs, and sent back when it fails. */
const KEPT_CHARS = 4_000;
const ERROR_CHARS = 500;

type Mutable<T extends readonly unknown[]> = T extends readonly (infer Item)[] ? Item[] : never;
type InstallFrame = Extract<ServerFrame, { type: 'install_tool' }>;
type ProvisionFrame = Extract<ServerFrame, { type: 'provision' }>;

interface RunOptions {
  readonly cwd: string;
  readonly env?: Readonly<Record<string, string>>;
  readonly supervise?: Supervise;
  readonly timeoutMs?: number;
}

/** Runs `command`; resolves with the end of what it printed, rejects with what went wrong. */
type Run = (command: string, args: readonly string[], options: RunOptions) => Promise<string>;

export interface ToolInstallOptions {
  readonly home: string;
  readonly capabilities: Capabilities;
  readonly run?: Run;
  readonly download?: DownloadScript;
  readonly platform?: NodeJS.Platform;
  /** 0 is root, which needs no `sudo`. */
  readonly uid?: number;
  /** The `ID=` of the operating system's release file, which tells Debian (a real Chromium package) from Ubuntu (a Snap stub). */
  readonly osId?: () => Promise<string>;
  readonly exists?: (path: string) => Promise<boolean>;
  /** Called once a tool is installed, before the machine is probed again: where it put programs must be on `PATH` by then. */
  readonly installed?: () => void;
  readonly supervise?: Supervise;
  readonly log?: (line: string) => void;
}

/** Its own process group, so a timeout or shutdown also ends what it started. Nothing of Relay's in its environment. */
const runCommand: Run = (command, args, { cwd, env: extra = {}, supervise, timeoutMs = INSTALL_TIMEOUT_MS }) => new Promise((done, fail) => {
  const env = { ...Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith('RELAY_') && name !== 'NODE_ENV')), ...extra };
  const child = spawn(command, [...args], { cwd, env, detached: true, shell: false, stdio: ['ignore', 'pipe', 'pipe'] });
  const forget = supervise?.(child.pid, cwd);
  let errors = '';
  let printed = '';
  let timedOut = false;
  child.stdout.setEncoding('utf8').on('data', (text: string) => void (printed = `${printed}${text}`.slice(-KEPT_CHARS)));
  child.stderr.setEncoding('utf8').on('data', (text: string) => void (errors = `${errors}${text}`.slice(-KEPT_CHARS)));
  const timer = setTimeout(() => {
    timedOut = true;
    try {
      if (child.pid !== undefined) process.kill(-child.pid, 'SIGKILL');
    } catch {
      child.kill('SIGKILL');
    }
  }, timeoutMs);
  let ended = false;
  const end = (failure: string | null): void => {
    if (ended) return;
    ended = true;
    clearTimeout(timer);
    forget?.();
    if (failure === null) done(printed);
    else fail(new Error(failure));
  };
  child.once('error', (error) => end(`${command} could not be started: ${error.message}`));
  child.once('close', (code) => {
    if (timedOut) return end(`${command} did not finish within ${timeoutMs / 1000} seconds`);
    end(code === 0 ? null : `${command} failed (exit ${code ?? 'none'}): ${errors.trim() || printed.trim()}`);
  });
});

/** The end of the message is where the program says why, so that is what is kept of a long one. */
function shortError(error: unknown): string {
  const text = scrub(error instanceof Error ? error.message : String(error), []).trim();
  return (text.length > ERROR_CHARS ? `…${text.slice(1 - ERROR_CHARS)}` : text) || 'the install failed';
}

export function createToolInstalls({
  home, capabilities, run = runCommand, download = downloadScript, platform = process.platform, uid = process.getuid?.() ?? 1,
  osId = osIdFromFile, exists = pathExists, installed = () => undefined, supervise, log = () => undefined,
}: ToolInstallOptions) {
  const toolsDir = join(home, TOOLS_FOLDER);
  const host: ToolInstallHost = {
    toolsDir, download, platform, uid, osId, exists, apt: { listsFresh: false },
    run: (command, args, { env, timeoutMs }) => run(command, args, { cwd: toolsDir, ...(env ? { env } : {}), ...(supervise ? { supervise } : {}), ...(timeoutMs ? { timeoutMs } : {}) }),
  };
  /** The last install asked for: each waits for the one before, as two in one folder would break each other. */
  let queue: Promise<unknown> = Promise.resolve();
  /** How many jobs are queued or running. */
  let pending = 0;
  const enqueue = <T>(work: () => Promise<T>): Promise<T> => {
    pending += 1;
    const next = queue.then(() => {
      host.apt.listsFresh = false;
      return work();
    }).finally(() => void (pending -= 1));
    queue = next.catch(() => undefined);
    return next;
  };

  /** Installs one tool: whether it worked, why not, or what it left undone. */
  const install = async (tool: WorkerProvisionableTool): Promise<{ readonly error: string | null; readonly caveat: Caveat }> => {
    log(`Installing ${tool}`);
    try {
      const caveat = await installTool(tool, host);
      installed();
      log(caveat === null ? `Installed ${tool}` : `Installed ${tool}, but it ${caveat}`);
      return { error: null, caveat };
    } catch (error) {
      const why = shortError(error);
      log(`Could not install ${tool}: ${why}`);
      return { error: why, caveat: null };
    }
  };

  /** A fresh scan, once any scan already running has ended, as it may have looked before the install did. */
  const rescan = async () => {
    await capabilities.idle();
    return capabilities.refresh().catch(() => capabilities());
  };

  const answer = async ({ requestId, tool }: InstallFrame, session: WorkerSession): Promise<void> => {
    const { error } = await enqueue(() => install(tool));
    session.send({ type: 'tool_installed', requestId, tool, ok: error === null, error, capabilities: await rescan() });
  };

  const provision = async ({ requestId, tools }: ProvisionFrame, session: WorkerSession): Promise<void> => {
    const wanted = [...new Set(tools ?? WORKER_PROVISIONABLE_TOOLS)];
    const { done, caveats } = await enqueue(async () => {
      const before = await capabilities();
      const results: Mutable<Extract<WorkerFrame, { type: 'provision_result' }>['results']> = [];
      const left = new Map<WorkerProvisionableTool, Caveat>();
      for (const tool of wanted) {
        if (isWorkerToolReady(before, tool)) results.push({ tool, status: 'already_ready', error: null });
        else {
          const { error, caveat } = await install(tool);
          results.push({ tool, status: error === null ? 'installed' : 'failed', error });
          if (error === null) left.set(tool, caveat);
        }
      }
      return { done: results, caveats: left };
    });
    const after = await rescan();
    // an install that ran cleanly but left the tool unusable is a failure, with what it lacks
    const results = done.map((each) => (each.status !== 'installed' || isWorkerToolReady(after, each.tool) ? each
      : { tool: each.tool, status: 'failed' as const, error: shortError(`installed but not usable${caveats.get(each.tool) ? `: it ${caveats.get(each.tool)}` : ''}`) }));
    session.send({ type: 'provision_result', requestId, ok: results.every((each) => each.status !== 'failed'), results, capabilities: after });
  };

  return {
    /**
     * Runs other admin work in the same queue only while it is empty, so it never waits behind (or cuts into) an install,
     * which may take many minutes; refuses, without running it, while any install is queued or running.
     */
    whenIdle: <T>(work: () => Promise<T>): Promise<T> => (pending > 0
      ? Promise.reject(new Error('Tools are being installed on this machine, so nothing was changed; try again once they finish'))
      : enqueue(work)),
    /** Takes an install or provision frame; false for any other. */
    handle(frame: ServerFrame, session: WorkerSession): boolean {
      // left unanswered if the machine cannot even be probed: the server gives up on its own
      if (frame.type === 'install_tool') answer(frame, session).catch((error: unknown) => log(`Could not report the install of ${frame.tool}: ${shortError(error)}`));
      else if (frame.type === 'provision') provision(frame, session).catch((error: unknown) => log(`Could not report provisioning: ${shortError(error)}`));
      else return false;
      return true;
    },
  };
}
