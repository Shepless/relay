/**
 * A scripted runner for tests: a real process that speaks the agent client protocol over stdio.
 *
 * A prompt whose text holds `{"steps":[...]}` runs those steps in order; any other prompt is
 * answered with `echo: <text>`. Steps:
 *   {"say": "text"}                        an answer chunk
 *   {"think": "text"}                      a thought chunk
 *   {"tool": {"id", "title", "kind", "status"}}        a tool call
 *   {"toolUpdate": {"id", "status", "title"}}          an update to it
 *   {"permission": {"id", "title"}}        asks permission, then says `permission: <outcome>` (with "name", the tool's
 *                                          own name beside its title; with "options", those instead of Allow and Reject;
 *                                          with "command", the shell command it is for, as Claude Code gives it, or
 *                                          "commandLine", as Antigravity gives it;
 *                                          with "input", the tool's whole input: {"CommandLine": "…"};
 *                                          with "async", asks without waiting for the answer (`answers` says it later);
 *                                          with "endOnReject", ends the turn there in silence when refused, as
 *                                          Antigravity set to request review does)
 *   {"answers": true}                      waits for every request asked with "async", then says `answers: <each outcome>`
 *   {"wait": ms}                           pauses (a cancel ends the pause and the turn)
 *   {"hang": true}                         never returns and ignores cancel
 *   {"helper": true}                       starts a helper process and says `helper: <pid>`
 *   {"exit": code}                         the process exits
 *   {"stop": "max_tokens"}                 ends the turn with that stop reason
 *   {"fail": "text"}                       fails the turn with that error (as a tool says it is out of usage)
 *   {"echoPrompt": true}                   says back the whole prompt text it received
 *   {"images": true}                       says `images: <sha256 of each picture's data, comma-separated>`
 *   {"folders": true}                      says the folders outside its working folder it was given
 *   {"unknown": true}                      sends an update of a kind Relay does not know
 *   {"context": {"used", "size", "usage"?}} reports how full the model's context is (and, with `usage`, its token counts)
 *   {"usage": {...}}                       ends the turn with that `usage` on the prompt response (its token counts)
 *   {"notify": {"method", "params"}}      sends a notification outside the protocol proper (usage limits)
 *   {"relay": {"tool", "args", "save"}}    calls one of Relay's agent tools and says `<tool>: <result>`;
 *                                          "save" keeps the result's fields as $<save>.<field> for later steps
 *   {"write": {"path", "text"}}            writes a file (relative to the session folder, or absolute)
 *   {"remove": "path"}                     deletes a file
 *
 * Any step may carry `only` / `unless` (a pattern the prompt must, or must not, match), `nth` ({file, is: [..]}:
 * the step runs only on those of the prompts that carry such steps, counted in the file), and `model` / `notModel`
 * (the model it is on must, or must not, be that one).
 *
 * In any string of a step, $run, $task, $dispatch, $gate and $message stand for the ids named in
 * the prompt (as Relay's mail and worker preambles name them), and $prompt for the prompt's text.
 *
 * A prompt without steps of its own runs the steps given for its kind, when there are any:
 * --on-dispatch=<base64 json steps> for a task, --on-mail=<base64 json steps> for any other mail.
 *
 * Arguments: --no-resume (cannot resume or load), --load-only (loads by replaying, cannot resume),
 * --options (offers a model option), --fail-start (exits before answering initialize),
 * --needs-auth (refuses new sessions until signed in),
 * --resume-busy=N (refuses the first N resumes as Codex does while its service still holds the session),
 * --steers (takes `_session/steering` into a running turn: a wait ends, and it says `steered: <text>`).
 */
import * as readline from 'node:readline';
import { PassThrough, type Readable, type Writable } from 'node:stream';
import { workingFolder } from '../processes/workingFolder';
import type { ChildHandle, SpawnSpec } from '../processes/ProcessSpawner';
import { RequestError, type AgentConnection, type FakeAgentOptions } from './fakeAcpProtocol';
import { FakeAgent } from './fakeAcpScriptedAgent';

function attachFakeAgent(input: Readable, output: Writable, options: FakeAgentOptions): { dispose(): void } {
  let nextId = 0;
  let closed = false;
  const pending = new Map<number | string, { resolve: (value: any) => void; reject: (error: unknown) => void }>();
  const writeMsg = (message: Record<string, unknown>) => {
    if (!closed && !output.destroyed && !output.writableEnded) {
      output.write(`${JSON.stringify(message)}\n`);
    }
  };
  const conn: AgentConnection = {
    async sessionUpdate(params) {
      writeMsg({ jsonrpc: '2.0', method: 'session/update', params });
    },
    async extNotification(method, params) {
      writeMsg({ jsonrpc: '2.0', method, params });
    },
    requestPermission(params) {
      const id = ++nextId;
      return new Promise((resolve, reject) => {
        if (closed) {
          reject(new Error('closed'));
          return;
        }
        pending.set(id, { resolve, reject });
        writeMsg({ jsonrpc: '2.0', id, method: 'session/request_permission', params });
      });
    },
  };

  const agent = new FakeAgent(conn, options);
  const dispatch = async (method: string, params: any): Promise<unknown> => {
    switch (method) {
      case 'initialize':
        return agent.initialize();
      case 'authenticate':
        return agent.authenticate();
      case 'session/new':
        return agent.newSession(params ?? {});
      case 'session/resume':
        return agent.resumeSession(params ?? {});
      case 'session/load':
        return agent.loadSession(params ?? {});
      case 'session/close':
        return agent.closeSession();
      case 'session/set_config_option':
        return agent.setSessionConfigOption(params ?? {});
      case 'session/prompt':
        return agent.prompt(params);
      case 'session/cancel':
        return agent.cancel(params ?? {});
      default:
        if (method.startsWith('_')) {
          return agent.extMethod(method, params ?? {});
        }
        throw RequestError.methodNotFound(method);
    }
  };

  const rl = readline.createInterface({ input, crlfDelay: Infinity });
  rl.on('line', (line) => {
    if (closed) {
      return;
    }
    const trimmed = line.trim();
    if (!trimmed) {
      return;
    }
    let msg: any;
    try {
      msg = JSON.parse(trimmed);
    } catch {
      return;
    }
    if (msg.method === undefined && msg.id !== undefined) {
      const waiter = pending.get(msg.id);
      if (waiter) {
        pending.delete(msg.id);
        if (msg.error) {
          waiter.reject(new RequestError(msg.error.code ?? -32603, msg.error.message ?? 'Error', msg.error.data));
        } else {
          waiter.resolve(msg.result);
        }
      }
      return;
    }
    if (typeof msg.method === 'string') {
      const hasId = msg.id !== undefined && msg.id !== null;
      void Promise.resolve()
        .then(() => dispatch(msg.method, msg.params))
        .then(
          (result) => {
            if (hasId && !closed) {
              writeMsg({ jsonrpc: '2.0', id: msg.id, result: result ?? null });
            }
          },
          (error: unknown) => {
            if (hasId && !closed) {
              const err = error instanceof RequestError ? error : RequestError.internalError(undefined, error instanceof Error ? error.message : String(error));
              writeMsg({ jsonrpc: '2.0', id: msg.id, error: { code: err.code, message: err.message, ...(err.data !== undefined ? { data: err.data } : {}) } });
            }
          },
        );
    }
  });

  return {
    dispose() {
      if (closed) {
        return;
      }
      closed = true;
      rl.close();
      agent.dispose();
      for (const waiter of pending.values()) {
        waiter.reject(new Error('closed'));
      }
      pending.clear();
    },
  };
}

export interface InProcessFakeAgent {
  handle: ChildHandle;
  startedAt: number;
  command: string;
  env: Record<string, string>;
  alive(): boolean;
  kill(signal: 'SIGTERM' | 'SIGKILL'): boolean;
}

/**
 * Runs the scripted FakeAgent in-process over PassThrough stdio streams, speaking the exact same newline-delimited
 * JSON-RPC 2.0 ACP wire protocol through AcpAdapter/openTransport without forking a Node subprocess per turn.
 */
export function spawnInProcessFakeAgent(spec: SpawnSpec, pid: number): InProcessFakeAgent {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const startedAt = Math.floor(Date.now() / 1000) * 1000;
  const command = [spec.command, ...spec.args].join(' ');
  const env = { ...(spec.env ?? {}) };
  let isAlive = true;
  let resolveExited!: (result: { code: number | null; signal: string | null }) => void;
  const exited = new Promise<{ code: number | null; signal: string | null }>((resolve) => (resolveExited = resolve));
  const finish = (code: number | null, signal: string | null) => {
    if (!isAlive) {
      return;
    }
    isAlive = false;
    attached.dispose();
    if (!stdin.destroyed) {
      stdin.destroy();
    }
    if (!stdout.writableEnded) {
      stdout.end();
    }
    if (!stderr.writableEnded) {
      stderr.end();
    }
    resolveExited({ code, signal });
  };

  const attached = attachFakeAgent(stdin, stdout, {
    argv: spec.args.slice(1),
    cwd: workingFolder(spec.cwd),
    pid,
    exit: (code) => finish(code, null),
  });

  return {
    handle: { pid, stdin, stdout, stderr, exited },
    startedAt,
    command,
    env,
    alive: () => isAlive,
    kill: (signal) => {
      if (!isAlive) {
        return false;
      }
      finish(null, signal);
      return true;
    },
  };
}

if (require.main === module) {
  const argv = process.argv.slice(2);
  if (argv.includes('--fail-start')) {
    process.exit(3);
  }
  attachFakeAgent(process.stdin, process.stdout, {
    argv,
    cwd: process.cwd(),
    pid: process.pid,
    exit: (code) => process.exit(code),
  });
}
