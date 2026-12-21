// The one ACP stdio prober every tool shares: it starts the tool (never through a shell) in an empty temporary folder,
// sends `initialize`, an optional `authenticate`, `session/new` and an optional prompt, reads what the answers say,
// then stops the tool's whole process group and removes the folder, whether it answered, failed or hung.
import { parseAcpAgentVersion, parseAcpAuthMethods, parseAcpCapabilities, parseAcpOptions, parseAcpPlanTier, type LaunchConfig } from '@relay-v3/contract';
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { sanitizeEnv, validateLaunch } from './launch';
import type { AcpProbe, ProbeOptions } from './types';

const ACP_PROTOCOL_VERSION = 1;
const PROBE_TIMEOUT_MS = 30_000;
/** How long a stopped probe may take to exit before it is killed. */
const KILL_GRACE_MS = 2_000;
/** The JSON-RPC error an ACP tool answers `session/new` with until it is signed in. */
const AUTH_REQUIRED = -32000;

type RpcError = { code?: unknown; message?: unknown };
type RpcMessage = { id?: unknown; method?: unknown; params?: unknown; result?: unknown; error?: RpcError };
type Answers = Record<string, unknown>;

/** One request of the conversation; `params` may use the answers before it (a prompt needs the session id). */
interface Step {
  readonly method: string;
  params(answers: Answers): unknown;
  /** What an error answer means: a finished probe, or null to fail the probe. */
  onError?(error: RpcError, answers: Answers): AcpProbe | null;
}

function probeOf(answers: Answers, signedIn: boolean, transcript: string | null): AcpProbe {
  const init = answers['initialize'];
  return {
    signedIn,
    authMethods: parseAcpAuthMethods(init),
    capabilities: parseAcpCapabilities(init),
    options: signedIn ? parseAcpOptions(answers['session/new']) : [],
    agentVersion: parseAcpAgentVersion(init),
    planTier: signedIn ? parseAcpPlanTier(answers['session/new']) : null,
    transcript,
  };
}

const isAuthError = (error: RpcError): boolean => error.code === AUTH_REQUIRED || /auth/i.test(String(error.message ?? ''));

function stepsFor(cwd: string, options: ProbeOptions): Step[] {
  const steps: Step[] = [{
    method: 'initialize',
    params: () => ({ protocolVersion: ACP_PROTOCOL_VERSION, clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false } }),
  }];
  if (options.methodId !== undefined) steps.push({ method: 'authenticate', params: () => ({ methodId: options.methodId }) });
  steps.push({
    method: 'session/new',
    params: () => ({ cwd, mcpServers: [] }),
    onError: (error, answers) => (isAuthError(error) ? probeOf(answers, false, null) : null),
  });
  const { prompt } = options;
  if (prompt !== undefined) {
    steps.push({
      method: 'session/prompt',
      params: (answers) => ({ sessionId: (answers['session/new'] as { sessionId?: unknown } | null)?.sessionId, prompt: [{ type: 'text', text: prompt }] }),
      onError: (_error, answers) => probeOf(answers, true, null),
    });
  }
  return steps;
}

/** A stdout line as a JSON-RPC message, or null when it is a stray log line. */
function parseMessage(line: string): RpcMessage | null {
  try {
    const parsed: unknown = JSON.parse(line);
    return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed) ? (parsed as RpcMessage) : null;
  } catch {
    return null;
  }
}

/** The text of an `agent_message_chunk` session update; empty for anything else. */
function chunkText(message: RpcMessage): string {
  const update = (message.params as { update?: { sessionUpdate?: unknown; content?: { text?: unknown } } } | undefined)?.update;
  return update?.sessionUpdate === 'agent_message_chunk' && typeof update.content?.text === 'string' ? update.content.text : '';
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

/** Probes `launch` over ACP stdio; throws when it cannot be started, does not speak ACP, or does not answer in time. */
export async function probeAcp(launch: LaunchConfig, options: ProbeOptions = {}): Promise<AcpProbe> {
  validateLaunch(launch);
  const cwd = await mkdtemp(join(tmpdir(), 'relay-acp-probe-'));
  try {
    return await converse(launch, cwd, options);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
}

type Outcome = { probe: AcpProbe } | { error: Error };

/** Runs one probe child in `cwd`; the child is stopped, and has exited, before this settles. */
function converse(launch: LaunchConfig, cwd: string, options: ProbeOptions): Promise<AcpProbe> {
  const { command, args } = launch;
  const timeoutMs = options.timeoutMs ?? PROBE_TIMEOUT_MS;
  // its own process group, so stopping it also stops whatever it started (`npx` runs the tool as a child)
  const child = spawn(command, [...args], { cwd, shell: false, env: sanitizeEnv(process.env, launch.env), stdio: ['pipe', 'pipe', 'ignore'], detached: true });
  const steps = stepsFor(cwd, options);
  const answers: Answers = {};
  let transcript = '';
  const write = (message: object): void => void child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`);
  const ask = (index: number): void => write({ id: index + 1, method: steps[index]!.method, params: steps[index]!.params(answers) });

  return new Promise<AcpProbe>((resolve, reject) => {
    let outcome: Outcome | null = null;
    let killTimer: NodeJS.Timeout | undefined;
    const finish = (result: Outcome): void => {
      clearTimeout(timer);
      clearTimeout(killTimer);
      if ('probe' in result) resolve(result.probe);
      else reject(result.error);
    };
    const settle = (result: Outcome): void => {
      if (outcome) return;
      outcome = result;
      clearTimeout(timer);
      child.stdin.end();
      child.stdout.destroy();
      stop(child, 'SIGTERM');
      killTimer = setTimeout(() => stop(child, 'SIGKILL'), KILL_GRACE_MS);
      killTimer.unref();
    };
    const fail = (why: string): void => settle({ error: new Error(`${command}: ${why}`) });
    const timer = setTimeout(() => fail(`no ACP answer within ${timeoutMs} ms`), timeoutMs);
    child.stdin.on('error', () => undefined); // a child that exits early closes its stdin; its exit says why
    child.on('error', (error) => {
      settle({ error });
      if (child.pid === undefined) finish({ error }); // never started: no 'close' is promised
    });
    child.on('close', (code) => finish(outcome ?? { error: new Error(`${command} exited (${code}) before it answered over ACP`) }));

    const answer = (message: RpcMessage): void => {
      const index = typeof message.id === 'number' ? message.id - 1 : -1;
      const step = steps[index];
      if (!step) return; // an answer to nothing asked
      if (message.error) {
        const done = step.onError?.(message.error, answers) ?? null;
        return done ? settle({ probe: done }) : fail(String(message.error.message ?? `${step.method} failed`));
      }
      answers[step.method] = message.result;
      if (index + 1 < steps.length) ask(index + 1);
      else settle({ probe: probeOf(answers, true, options.prompt === undefined ? null : transcript) });
    };
    const read = (line: string): void => {
      const message = parseMessage(line);
      if (!message) return; // a stray log line
      if (message.method === undefined) return answer(message);
      transcript += chunkText(message);
      // a request from the tool (a permission, a file) is refused: a probe grants nothing
      if (message.id !== undefined) write({ id: message.id, error: { code: -32601, message: 'Not available during a probe' } });
    };
    let buffered = '';
    child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
      buffered += chunk;
      for (let end = buffered.indexOf('\n'); !outcome && end !== -1; end = buffered.indexOf('\n')) {
        const line = buffered.slice(0, end).trim();
        buffered = buffered.slice(end + 1);
        if (line) read(line);
      }
    });
    ask(0);
  });
}
