// Installing an AI tool on this worker, into its own tools folder, so it needs no admin rights. Only the packages named
// here are ever installed: the server picks a tool, never a package.
import type { ServerFrame, WorkerInstallableAiTool } from '@relay-v3/contract';
import { spawn } from 'node:child_process';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { TOOLS_FOLDER } from './credential';
import type { WorkerSession } from './link';
import { scrub } from './log-ring';
import type { Capabilities } from './probe';
import type { Supervise } from './supervision';

/** `agy` is not an npm package, and the server asks for it only of a worker that reports `provision`, which this one does not yet. */
const PACKAGES: Readonly<Partial<Record<WorkerInstallableAiTool, string>>> = { claude: '@anthropic-ai/claude-code', codex: '@openai/codex' };
const INSTALL_TIMEOUT_MS = 120_000;
/** How much of npm's error output is kept while it runs, and sent back when it fails. */
const KEPT_CHARS = 4_000;
const ERROR_CHARS = 500;

type InstallFrame = Extract<ServerFrame, { type: 'install_tool' }>;

/** Runs `npm` with `args` in `cwd`; rejects with what went wrong. */
type RunInstall = (args: readonly string[], cwd: string, supervise?: Supervise) => Promise<void>;

export interface ToolInstallOptions {
  readonly home: string;
  readonly capabilities: Capabilities;
  readonly run?: RunInstall;
  readonly supervise?: Supervise;
  readonly log?: (line: string) => void;
}

/** Its own process group, so a timeout or shutdown also ends what npm started. Nothing of Relay's in its environment. */
const runNpm: RunInstall = (args, cwd, supervise) => new Promise((done, fail) => {
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith('RELAY_') && name !== 'NODE_ENV'));
  const child = spawn('npm', [...args], { cwd, env, detached: true, shell: false, stdio: ['ignore', 'ignore', 'pipe'] });
  const forget = supervise?.(child.pid, cwd);
  let errors = '';
  let timedOut = false;
  child.stderr.setEncoding('utf8').on('data', (text: string) => void (errors = `${errors}${text}`.slice(-KEPT_CHARS)));
  const timer = setTimeout(() => {
    timedOut = true;
    try {
      if (child.pid !== undefined) process.kill(-child.pid, 'SIGKILL');
    } catch {
      child.kill('SIGKILL');
    }
  }, INSTALL_TIMEOUT_MS);
  let ended = false;
  const end = (failure: string | null): void => {
    if (ended) return;
    ended = true;
    clearTimeout(timer);
    forget?.();
    if (failure === null) done();
    else fail(new Error(failure));
  };
  child.once('error', (error) => end(`npm could not be started: ${error.message}`));
  child.once('close', (code) => {
    if (timedOut) return end(`npm did not finish within ${INSTALL_TIMEOUT_MS / 1000} seconds`);
    end(code === 0 ? null : `npm failed (exit ${code ?? 'none'}): ${errors.trim()}`);
  });
});

/** The end of the message is where npm says why, so that is what is kept of a long one. */
function shortError(error: unknown): string {
  const text = scrub(error instanceof Error ? error.message : String(error), []).trim();
  return (text.length > ERROR_CHARS ? `…${text.slice(1 - ERROR_CHARS)}` : text) || 'the install failed';
}

export function createToolInstalls({ home, capabilities, run = runNpm, supervise, log = () => undefined }: ToolInstallOptions) {
  /** The last install asked for: each waits for the one before, as two in one folder would break each other. */
  let queue: Promise<unknown> = Promise.resolve();

  const install = async (tool: WorkerInstallableAiTool): Promise<string | null> => {
    const name = PACKAGES[tool];
    if (name === undefined) return `this worker cannot install ${tool}`;
    log(`Installing ${tool}`);
    const prefix = join(home, TOOLS_FOLDER);
    try {
      await mkdir(prefix, { recursive: true, mode: 0o700 });
      await run(['install', '--global', '--prefix', prefix, '--no-audit', '--no-fund', name], prefix, supervise);
      log(`Installed ${tool}`);
      return null;
    } catch (error) {
      const why = shortError(error);
      log(`Could not install ${tool}: ${why}`);
      return why;
    }
  };

  const answer = async ({ requestId, tool }: InstallFrame, session: WorkerSession): Promise<void> => {
    const installed = queue.then(() => install(tool));
    queue = installed;
    const error = await installed;
    // a probe already running may have looked before the install ended
    await capabilities.idle();
    const found = await capabilities.refresh().catch(() => capabilities());
    session.send({ type: 'tool_installed', requestId, tool, ok: error === null, error, capabilities: found });
  };

  return {
    /** Takes an install frame; false for any other. */
    handle(frame: ServerFrame, session: WorkerSession): boolean {
      if (frame.type !== 'install_tool') return false;
      // left unanswered if the machine cannot even be probed: the server gives up on its own
      answer(frame, session).catch((error: unknown) => log(`Could not report the install of ${frame.tool}: ${shortError(error)}`));
      return true;
    },
  };
}
