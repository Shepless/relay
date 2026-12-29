// An AI tool turn on the worker: the shared launcher run in the run's warm checkout with this machine's own sign-in, its
// stdin and stdout carried over the link. The only thing rewritten on the way in is what names the main computer: the
// session's folder and how relay-mcp is started and reached.
import { workerChunks, type JobId, type ServerFrame, type WorkerCapabilities, type WorkerFrame } from '@relay-v3/contract';
import { randomUUID } from 'node:crypto';
import { RpcError } from '../acp/rpc';
import { isAcpAuthError, runnerLaunch, spawnRunner, type RunnerProcess } from '../execution/agent-launch';
import { wholeMachineBudget } from './budget';
import type { JobBoxes } from './boxes';
import type { Supervise } from './supervision';
import { openToolForward, type ToolForward } from './tool-forward';

/** Characters of input held for a tool not yet started, or of one unfinished line either way. */
const MAX_HELD = 16 * 1024 * 1024;
/** How long output may still arrive after the exit: only something that left the process group could hold it longer. */
const DRAIN_MS = 1_000;
/** The requests that carry a folder and MCP servers. */
const SESSION_METHODS: readonly unknown[] = ['session/new', 'session/load', 'session/fork'];

type AgentFrame = Extract<ServerFrame, { type: 'job.input' | 'job.tool.result' }>;

export interface AgentOutcome {
  readonly status: 'succeeded' | 'failed' | 'cancelled';
  readonly exitCode: number | null;
  readonly error?: string;
}

export interface AgentTurn {
  /** Takes the job's input and tool answers, from the moment the job is known; input waits for the tool to start. */
  receive(frame: AgentFrame): void;
  /**
   * Runs the tool in `dir` until it exits or `signal` aborts, which ends its whole process group. `projectEnv` is the
   * project's prepared tools: the commands the tool runs see them, the tool itself still starts on this machine's own.
   * With `box` the tool and what it runs start inside the OS safety box; without it, exactly as before.
   */
  run(dir: string, signal: AbortSignal, projectEnv?: Readonly<Record<string, string>>, box?: JobBoxes['step']): Promise<AgentOutcome>;
}

interface AgentTurnInput {
  readonly jobId: JobId;
  readonly runner: string;
  readonly send: (frame: WorkerFrame) => void;
}

export interface AgentOptions {
  /** relay-mcp as this machine starts it. */
  readonly mcpCommand: readonly string[];
  /** Notes that `runner` is signed out and answers what this machine can do now, without the wait of a full probe. */
  readonly lapsed: (runner: string) => Promise<WorkerCapabilities>;
  /** Where a lapse that could not be sent is noted. */
  readonly report?: (message: string, error: unknown) => void;
  readonly spawn?: typeof spawnRunner;
  readonly supervise?: Supervise;
}

/** Calls `line` with each whole line of the text pushed in; one that outgrows the bound is dropped. */
function lineReader(line: (text: string) => void): (text: string) => void {
  let partial = '';
  return (text) => {
    const parts = (partial + text).split('\n');
    partial = parts.pop() ?? '';
    if (partial.length > MAX_HELD) partial = '';
    parts.forEach(line);
  };
}

function parsed(line: string): Record<string, unknown> | null {
  try {
    const value: unknown = JSON.parse(line);
    return typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

interface McpServer {
  readonly env?: readonly { readonly name: string; readonly value: string }[];
}

/** `line` with the main computer's folder and relay-mcp replaced by this machine's; anything else passes untouched. */
function localised(line: string, dir: string, url: string, [command, ...args]: readonly string[]): string {
  const message = parsed(line);
  if (!message || !SESSION_METHODS.includes(message.method)) return line;
  const params = message.params as Record<string, unknown> & { mcpServers?: readonly McpServer[] };
  const mcpServers = params.mcpServers?.map((server) => {
    if (!server.env?.some(({ name }) => name === 'RELAY_TOOL_URL')) return server;
    return { ...server, command, args, env: server.env.map((entry) => (entry.name === 'RELAY_TOOL_URL' ? { ...entry, value: url } : entry)) };
  });
  return JSON.stringify({ ...message, params: { ...params, cwd: dir, ...(mcpServers ? { mcpServers } : {}) } });
}

/** Whether `line` is the tool answering a request by refusing its sign-in. */
function refusesSignIn(line: string): boolean {
  const message = line.includes('"error"') ? parsed(line) : null;
  if (!message || 'method' in message) return false;
  const error = message.error as { code?: unknown; message?: unknown } | undefined;
  return typeof error?.code === 'number' && isAcpAuthError(new RpcError(error.code, String(error.message)));
}

/** Starts the tool on this machine's own share of it, inside the safety box `open` makes when the job has one (no session folders: Relay writes none here). */
function startTool(
  spawn: typeof spawnRunner, { command, args, dir, env }: { command: string; args: readonly string[]; dir: string; env: Readonly<Record<string, string>> },
  open: ReturnType<NonNullable<JobBoxes['step']>> extends Promise<infer Open> ? Open : never,
): RunnerProcess {
  const box = open?.({ command, cwd: dir, sessionDirs: [] });
  return box === undefined ? spawn(command, args, dir, env, wholeMachineBudget()) : spawn(command, args, dir, env, wholeMachineBudget(), undefined, box);
}

export function createWorkerAgents({ mcpCommand, lapsed, report = console.error, spawn = spawnRunner, supervise }: AgentOptions) {
  /** AI tools whose sign-in failed here, until `signedIn` or a restart of the worker clears them. */
  const signedOut = new Set<string>();
  const problem = (runner: string): string => `${runner} is not signed in on this worker: sign in there, then restart the worker`;

  /** Marks `runner` signed out and, the first time, tells the server, which would otherwise keep placing its turns here. */
  const lapse = async (runner: string, send: AgentTurnInput['send']): Promise<void> => {
    if (signedOut.has(runner)) return;
    signedOut.add(runner);
    try {
      send({ type: 'reprobed', requestId: randomUUID(), capabilities: await lapsed(runner) });
    } catch (error) {
      report(`relay-worker: could not report that ${runner} is signed out:`, error);
    }
  };

  const turn = ({ jobId, runner, send }: AgentTurnInput): AgentTurn => {
    /** Input that arrived before the tool started; null once it goes straight in. */
    let held: string[] | null = [];
    let heldSize = 0;
    let feed: (chunk: string) => void = () => undefined;
    let forward: ToolForward | undefined;

    const execute = async (dir: string, signal: AbortSignal, projectEnv: Readonly<Record<string, string>> = {}, box?: JobBoxes['step']): Promise<AgentOutcome> => {
      const failed = (error: string): AgentOutcome => ({ status: 'failed', exitCode: null, error });
      if (signedOut.has(runner)) return failed(problem(runner));
      const found = runnerLaunch(runner, null);
      if (typeof found === 'string') return failed(found);
      const tools = await openToolForward(jobId, send);
      forward = tools;
      let child: RunnerProcess;
      try {
        signal.throwIfAborted();
        // opened before the check below, which must be followed by nothing awaited: input past the bound is dropped
        const open = await box?.(runner);
        signal.throwIfAborted();
        // checked here, with nothing awaited before the tool starts, as input past the bound was dropped
        if (heldSize > MAX_HELD) throw new Error('too much input arrived before the AI tool started');
        const { command, args, env } = found.launch;
        child = startTool(spawn, { command, args, dir, env: { ...projectEnv, ...env } }, open);
      } catch (error) {
        tools.close();
        return signal.aborted ? { status: 'cancelled', exitCode: null } : failed(error instanceof Error ? error.message : String(error));
      }

      const forget = supervise?.(child.pid, dir);

      /** This turn's own refusal: another turn of the same tool may be signed out while this one works. */
      let refused = false;
      let told: Promise<void> | undefined;
      const scan = lineReader((line) => {
        if (!refusesSignIn(line)) return;
        refused = true;
        told ??= lapse(runner, send);
      });
      child.stdout.setEncoding('utf8').on('data', (text: string) => {
        for (const chunk of workerChunks(text)) send({ type: 'job.output', jobId, stream: 'stdout', chunk });
        scan(text);
      });
      feed = lineReader((line) => void child.stdin.write(`${localised(line, dir, tools.url, mcpCommand)}\n`));
      for (const chunk of held ?? []) feed(chunk);
      held = null;

      const stop = (): void => void child.kill('SIGTERM');
      signal.addEventListener('abort', stop, { once: true });
      // a write to a tool that has gone fails on its stdin (EPIPE); its exit says so
      child.stdin.on('error', () => undefined);
      const outcome = await new Promise<AgentOutcome>((done) => {
        const end = (exitCode: number | null, error?: string): void => {
          signal.removeEventListener('abort', stop);
          feed = () => undefined;
          // before the last output is read: nothing the tool left behind may call once it has exited
          tools.close();
          forget?.();
          const outcome: AgentOutcome = signal.aborted ? { status: 'cancelled', exitCode }
            : refused ? { status: 'failed', exitCode, error: problem(runner) }
              : error !== undefined ? { status: 'failed', exitCode, error }
                : { status: 'succeeded', exitCode };
          if (child.stdout.readableEnded || child.stdout.destroyed) return done(outcome);
          const drain = setTimeout(() => child.stdout.destroy(), DRAIN_MS);
          child.stdout.once('close', () => {
            clearTimeout(drain);
            done(outcome);
          });
        };
        child.once('exit', (code = null, signal = null) =>
          end(code, code === 0 ? undefined : signal ? `${runner} was killed by ${signal}` : `${runner} exited with code ${code}`));
        child.once('error', (error) => end(null, error.message));
      });
      // before the job is said to be done: the slot it frees must not be offered another turn of this tool
      await told;
      return outcome;
    };

    return {
      receive(frame) {
        if (frame.jobId !== jobId) return;
        if (frame.type === 'job.tool.result') forward?.answer(frame);
        else if (!held) feed(frame.chunk);
        else if ((heldSize += frame.chunk.length) <= MAX_HELD) held.push(frame.chunk);
      },
      run: execute,
    };
  };

  return {
    turn,
    /** The owner signed `runner` in again here: it may be tried once more. */
    signedIn: (runner: string): void => void signedOut.delete(runner),
    /** `found` with every AI tool whose sign-in failed here marked signed out: still installed, so it can be signed in again. */
    capabilities: (found: WorkerCapabilities): WorkerCapabilities => ({
      ...found,
      tools: found.tools.map((tool) => (signedOut.has(tool.name) ? { ...tool, signedIn: false, problem: problem(tool.name) } : tool)),
    }),
  };
}
