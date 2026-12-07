// The host's real quota source: each runner's installed AI tool is asked over ACP stdio which models it runs. A
// probe starts the tool in an empty temporary folder, sends `initialize` and `session/new`, reads the models the new
// session offers, then stops the tool and removes the folder.
import type { RunnerKind } from '@relay-v3/contract';
import { spawn, type ChildProcess } from 'node:child_process';
import { accessSync, constants, statSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import type { QuotaSource } from './quota';

const ACP_PROTOCOL_VERSION = 1;
const PROBE_TIMEOUT_MS = 90_000;
/** How long a stopped probe may take to exit before it is killed. */
const KILL_GRACE_MS = 5_000;

/** Each runner's ACP program as installed on PATH, and the `npx -y` command used when it is not. */
const RUNNER_PROGRAMS: Readonly<Record<RunnerKind, { program: readonly string[]; npx: string | null }>> = {
  claude: { program: ['claude-agent-acp'], npx: '@agentclientprotocol/claude-agent-acp@0.113.0' },
  agy: { program: ['agy', 'acp'], npx: null },
  codex: { program: ['codex-acp'], npx: '@zed-industries/codex-acp' },
};

/** Whether `program` is an executable file (not a folder) in one of `pathEnv`'s folders. */
function onPath(program: string, pathEnv: string): boolean {
  return pathEnv.split(delimiter).some((dir) => {
    if (!dir) return false;
    const file = join(dir, program);
    try {
      accessSync(file, constants.X_OK);
      return statSync(file).isFile();
    } catch {
      return false;
    }
  });
}

/** The command line `runner` speaks ACP on: its installed program, else `npx -y` of its package. */
export function acpCommand(runner: RunnerKind, pathEnv = process.env['PATH'] ?? ''): readonly string[] {
  const { program, npx } = RUNNER_PROGRAMS[runner];
  return npx === null || onPath(program[0]!, pathEnv) ? program : ['npx', '-y', npx];
}

interface ModelOption {
  value?: unknown;
  options?: unknown;
}

/** The values of a select option's choices, flattening grouped choices. */
function optionValues(options: unknown): string[] {
  if (!Array.isArray(options)) return [];
  return (options as ModelOption[]).flatMap((option) =>
    typeof option?.value === 'string' ? [option.value] : optionValues(option?.options),
  );
}

/** The models a `session/new` answer offers: its `model` config option's choices, else `models.availableModels`. */
function modelsOfSession(session: unknown): string[] {
  const { configOptions, models } = (session ?? {}) as { configOptions?: unknown; models?: { availableModels?: unknown } };
  const config = Array.isArray(configOptions)
    ? (configOptions as { category?: unknown; options?: unknown }[]).find((option) => option?.category === 'model')
    : undefined;
  const fromConfig = optionValues(config?.options);
  if (fromConfig.length > 0) return fromConfig;
  const available = models?.availableModels;
  if (!Array.isArray(available)) return [];
  return (available as ({ modelId?: unknown } | null)[]).flatMap((entry) =>
    typeof entry?.modelId === 'string' ? [entry.modelId] : [],
  );
}

/** Starts `command` in a fresh temporary folder and returns the models its new ACP session offers. */
async function probeModels(command: readonly string[], timeoutMs = PROBE_TIMEOUT_MS): Promise<string[]> {
  const cwd = await mkdtemp(join(tmpdir(), 'relay-acp-probe-'));
  try {
    return await askModels(command, cwd, timeoutMs);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
}

/** Signals the probe child's whole process group (an `npx` and the tool it started), else the child alone. */
function stop(child: ChildProcess, signal: NodeJS.Signals): void {
  if (child.exitCode !== null || child.signalCode !== null) return;
  try {
    if (child.pid === undefined) throw new Error('not started');
    process.kill(-child.pid, signal);
  } catch {
    child.kill(signal);
  }
}

type RpcMessage = { id?: unknown; method?: unknown; result?: unknown; error?: { message?: unknown } };

/** A stdout line as a JSON-RPC message, or null when it is a stray log line. */
function parseMessage(line: string): RpcMessage | null {
  try {
    const parsed: unknown = JSON.parse(line);
    return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed) ? (parsed as RpcMessage) : null;
  } catch {
    return null;
  }
}

/** Runs one probe child in `cwd`; the child is stopped, and has exited, before this settles. */
function askModels(command: readonly string[], cwd: string, timeoutMs: number): Promise<string[]> {
  const [program = '', ...args] = command;
  // its own process group, so stopping it also stops whatever it started (`npx` runs the tool as a child)
  const child = spawn(program, args, { cwd, stdio: ['pipe', 'pipe', 'ignore'], detached: true });
  const send = (id: number, method: string, params: unknown): void => {
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
  };
  return new Promise<string[]>((resolve, reject) => {
    let outcome: { models: string[] } | { error: Error } | null = null;
    let killTimer: NodeJS.Timeout | undefined;
    let done = false;
    const finish = (result: { models: string[] } | { error: Error }): void => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      clearTimeout(killTimer);
      if ('models' in result) resolve(result.models);
      else reject(result.error);
    };
    const settle = (result: { models: string[] } | { error: Error }): void => {
      if (outcome) return;
      outcome = result;
      clearTimeout(timer);
      child.stdin.end();
      child.stdout.destroy();
      stop(child, 'SIGTERM');
      killTimer = setTimeout(() => stop(child, 'SIGKILL'), KILL_GRACE_MS);
      killTimer.unref();
    };
    const timer = setTimeout(() => settle({ error: new Error(`${program} gave no models within ${timeoutMs} ms`) }), timeoutMs);
    child.stdin.on('error', () => undefined); // a child that exits early closes its stdin; its exit says why
    child.on('error', (error) => {
      settle({ error });
      if (child.pid === undefined) finish({ error }); // never started: no 'close' is promised
    });
    child.on('close', (code) => finish(outcome ?? { error: new Error(`${program} exited (${code}) before it gave its models`) }));
    let buffered = '';
    child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
      buffered += chunk;
      let end: number;
      while (!outcome && (end = buffered.indexOf('\n')) !== -1) {
        const line = buffered.slice(0, end).trim();
        buffered = buffered.slice(end + 1);
        if (line) answer(line);
      }
    });
    const answer = (line: string): void => {
      const message = parseMessage(line);
      // stray log lines, the tool's own notifications and requests, and answers to nothing asked are not needed
      if (!message || message.method !== undefined || (message.id !== 1 && message.id !== 2)) return;
      if (message.error) return settle({ error: new Error(`${program}: ${String(message.error.message ?? 'request failed')}`) });
      if (message.id === 1) send(2, 'session/new', { cwd, mcpServers: [] });
      else settle({ models: modelsOfSession(message.result) });
    };
    send(1, 'initialize', {
      protocolVersion: ACP_PROTOCOL_VERSION,
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
    });
  });
}

/**
 * Lists each runner's models by probing its installed AI tool. Usage is not read from the tools: a subscription's
 * usage is kept as last recorded rather than replaced or failed.
 */
export class AcpQuotaSource implements QuotaSource {
  constructor(private readonly commandFor: (runner: RunnerKind) => readonly string[] = acpCommand) {}

  usage: QuotaSource['usage'] = async ({ signedIn, usage }) => ({ signedIn, usage });

  models: QuotaSource['models'] = ({ runner }) => probeModels(this.commandFor(runner));
}
