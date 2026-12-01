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
 *   {"context": {"used", "size"}}        reports how full the model's context is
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
import { AgentSideConnection, PROTOCOL_VERSION, RequestError, ndJsonStream } from '@agentclientprotocol/sdk';
import type { Agent, PromptRequest, PromptResponse } from '@agentclientprotocol/sdk';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as nodePath from 'node:path';
import { Readable, Writable } from 'node:stream';

const flag = (name: string) => process.argv.includes(name);
if (flag('--fail-start')) {
  process.exit(3);
}

type Step = Record<string, any>;

class FakeAgent implements Agent {
  private cancels = new Map<string, () => void>();
  /** The running prompt of each session, for a steer to reach. */
  private steers = new Map<string, (text: string) => void>();
  private model = 'fake-smart';
  private effort = 'medium';
  private mode = 'default';
  private count = 0;

  constructor(private readonly conn: AgentSideConnection) {}

  private signedIn = !flag('--needs-auth');

  async initialize() {
    return {
      protocolVersion: PROTOCOL_VERSION,
      agentInfo: { name: 'fake-agent', version: '1.0.0' },
      ...(flag('--steers') ? { _meta: { steering: { supported: true } } } : {}),
      // --needs-auth: like a runner that is not signed in, until `authenticate` is called
      authMethods: flag('--needs-auth') ? [{ id: 'login', name: 'Log in with your account', description: 'Opens the sign-in page' }] : [],
      agentCapabilities: {
        loadSession: !flag('--no-resume'),
        promptCapabilities: { image: true },
        sessionCapabilities: { ...(flag('--no-resume') || flag('--load-only') ? {} : { resume: {} }), close: {}, additionalDirectories: {} },
      },
    };
  }

  private configOptions() {
    const select = (id: string, name: string, category: 'model' | 'thought_level' | 'mode', currentValue: string, values: [string, string][]) => ({
      id,
      name,
      category,
      type: 'select' as const,
      currentValue,
      options: values.map(([value, label]) => ({ value, name: label })),
    });
    if (!flag('--options')) {
      return undefined;
    }
    const options = [select('model', 'Model', 'model', this.model, [['fake-smart', 'Smart'], ['fake-fast', 'Fast']])];
    // (--all-options: also effort and mode, as the real runners report them)
    return flag('--all-options')
      ? [...options, select('effort', 'Effort', 'thought_level', this.effort, [['low', 'Low'], ['medium', 'Medium'], ['high', 'High']]), select('mode', 'Mode', 'mode', this.mode, [['default', 'Default'], ['auto', 'Auto'], ['plan', 'Plan']])]
      : options;
  }

  /** Where each session's Relay tools are served, read from the MCP server it was told to start. */
  private relayOf = new Map<string, Record<string, string>>();

  /** The folders outside its working folder each session was given (said by the step `{"folders": true}`). */
  private folders = new Map<string, unknown>();

  private remember(sessionId: string, params: { mcpServers?: unknown; additionalDirectories?: unknown }): void {
    this.folders.set(sessionId, params.additionalDirectories ?? []);
    const servers = Array.isArray(params.mcpServers) ? (params.mcpServers as { name?: string; env?: { name: string; value: string }[] }[]) : [];
    const relay = servers.find((server) => server.name === 'relay');
    if (relay?.env) {
      this.relayOf.set(sessionId, Object.fromEntries(relay.env.map((entry) => [entry.name, entry.value])));
    }
  }

  /** Calls a Relay tool the way the MCP server would, without the stdio hop. */
  private async relay(sessionId: string, name: string, args: unknown): Promise<{ text: string; isError: boolean }> {
    const env = this.relayOf.get(sessionId);
    if (!env) {
      return { text: 'no relay tools in this session', isError: true };
    }
    const response = await fetch(env.RELAY_URL, { method: 'POST', body: JSON.stringify({ token: env.RELAY_TOKEN, caller: env.RELAY_CALLER, method: 'call', name, args }) });
    return (await response.json()) as { text: string; isError: boolean };
  }

  async newSession(params: { mcpServers?: unknown; additionalDirectories?: unknown }) {
    if (!this.signedIn) {
      throw new RequestError(-32000, 'Authentication required');
    }
    const sessionId = `fake-${process.pid}-${++this.count}`;
    this.remember(sessionId, params);
    return { sessionId, configOptions: this.configOptions() };
  }

  private resumeTries = 0;

  async resumeSession(params: { sessionId: string; mcpServers?: unknown }) {
    // --resume-busy=N: like Codex, refuses the first N resumes because the session is "still in use"
    const busy = Number(process.argv.find((arg) => arg.startsWith('--resume-busy='))?.split('=')[1] ?? 0);
    if (this.resumeTries++ < busy) {
      throw new RequestError(-32600, 'Invalid request: session in use', { reason: 'thread_active_writer' });
    }
    this.remember(params.sessionId, params);
    return { configOptions: this.configOptions() };
  }

  async loadSession(params: { sessionId: string; mcpServers?: unknown }) {
    this.remember(params.sessionId, params);
    // A load replays the old conversation; a client that already has it must not record it twice
    await this.conn.sessionUpdate({ sessionId: params.sessionId, update: { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'replayed question' } } });
    await this.conn.sessionUpdate({ sessionId: params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'replayed answer' } } });
    return { configOptions: this.configOptions() };
  }

  async closeSession() {
    return {};
  }

  async setSessionConfigOption(params: { configId: string; value: unknown }) {
    if (typeof params.value === 'string') {
      if (params.configId === 'model') {
        this.model = params.value;
      } else if (params.configId === 'effort') {
        this.effort = params.value;
      } else if (params.configId === 'mode') {
        this.mode = params.value;
      }
    }
    return { configOptions: this.configOptions() ?? [] };
  }

  async authenticate() {
    this.signedIn = true;
    return {};
  }

  async extMethod(method: string, params: Record<string, unknown>): Promise<Record<string, unknown>> {
    if (method !== '_session/steering' || !flag('--steers')) {
      throw RequestError.methodNotFound(method);
    }
    const steer = this.steers.get(String(params.sessionId));
    if (!steer) {
      return { outcome: 'promptRequired', reason: 'noRunningTurn' };
    }
    steer((params.prompt as { type: string; text?: string }[]).map((block) => block.text ?? '').join('\n'));
    return { outcome: 'injected' };
  }

  async cancel(params: { sessionId: string }) {
    this.cancels.get(params.sessionId)?.();
  }

  async prompt(params: PromptRequest): Promise<PromptResponse> {
    const sessionId = params.sessionId;
    const text = params.prompt.map((block) => (block.type === 'text' ? block.text : block.type === 'resource_link' ? `[resource_link ${block.uri}]` : `[${block.type}]`)).join('\n');
    const send = (update: any) => this.conn.sessionUpdate({ sessionId, update });
    const say = (words: string) => send({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: words } });

    let cancelled = false;
    let wake: (() => void) | undefined;
    this.cancels.set(sessionId, () => {
      cancelled = true;
      wake?.();
    });
    const steered: string[] = [];
    this.steers.set(sessionId, (words) => {
      steered.push(words);
      wake?.();
    });

    const at = text.indexOf('{"steps"');
    let steps: Step[];
    const preset = (name: string): Step[] | undefined => {
      const given = process.argv.find((arg) => arg.startsWith(`--${name}=`));
      return given ? (JSON.parse(Buffer.from(given.slice(name.length + 3), 'base64').toString('utf8')) as Step[]) : undefined;
    };
    if (at >= 0) {
      // (the script is the rest of the text block it starts in: later blocks, such as attached files, are not part of it)
      // (the last block that holds one: an earlier one may quote an earlier message, as a hand-over note does)
      const block = [...params.prompt].reverse().find((part) => part.type === 'text' && part.text.includes('{"steps"')) as { text: string };
      steps = (JSON.parse(block.text.slice(block.text.indexOf('{"steps"'))) as { steps: Step[] }).steps;
    } else if (/(^|\n)\[dispatch\]/.test(text) && preset('on-dispatch')) {
      steps = preset('on-dispatch') as Step[];
    } else if (/(^|\n)\[[a-z_]+\] /.test(text) && preset('on-mail')) {
      steps = preset('on-mail') as Step[];
    } else {
      steps = [{ say: `echo: ${text}` }];
    }
    // A step may be for the first time only (`first: <a file's path>`) or for every time after it (`later: <the same
    // path>`): the file is made once a prompt with such steps has run, so an agent can do one thing when first
    // asked and another when asked again, in whatever chat or process the second ask lands
    const markers = [...new Set(steps.flatMap((step) => [step.first, step.later]).filter((marker): marker is string => typeof marker === 'string'))];
    const seen = new Set(markers.filter((marker) => fs.existsSync(marker)));
    steps = steps.filter((step) => (typeof step.first === 'string' ? !seen.has(step.first) : typeof step.later === 'string' ? seen.has(step.later) : true));
    for (const marker of markers) {
      fs.writeFileSync(marker, '');
    }
    // A step may be for prompts that say something only (`only: <a pattern>`), or that do not (`unless: <a pattern>`):
    // an agent can then do one thing when given a build and another when given the tests' output
    steps = steps.filter((step) => (typeof step.only === 'string' ? new RegExp(step.only).test(text) : true) && (typeof step.unless === 'string' ? !new RegExp(step.unless).test(text) : true));
    // And for its nth prompt with such steps only (`nth: { file, is: [1, 2] }`): the file counts them, in whatever process
    const counters = [...new Set(steps.flatMap((step) => (step.nth && typeof step.nth.file === 'string' ? [step.nth.file as string] : [])))];
    const counts = new Map(counters.map((file) => [file, (fs.existsSync(file) ? Number(fs.readFileSync(file, 'utf8')) || 0 : 0) + 1]));
    for (const [file, n] of counts) {
      fs.writeFileSync(file, String(n));
    }
    steps = steps.filter((step) => (step.nth ? (step.nth.is as number[]).includes(counts.get(step.nth.file) ?? 0) : true));
    // And for the model it is on only (`model`), or any other (`notModel`): a model that has run out of usage, say
    steps = steps.filter((step) => (typeof step.model === 'string' ? step.model === this.model : true) && (typeof step.notModel === 'string' ? step.notModel !== this.model : true));
    // Ids named in the prompt, and results saved by earlier steps
    const vars: Record<string, string> = { prompt: text };
    for (const name of ['run', 'task', 'dispatch', 'gate', 'message']) {
      const found = new RegExp(`(?:^|\\n)${name}: (\\S+)`).exec(text);
      if (found) {
        vars[name] = found[1];
      }
    }
    const fill = (value: unknown): unknown => {
      if (typeof value === 'string') {
        return value.replace(/\$([a-zA-Z]+(?:\.[a-zA-Z]+)?)/g, (whole, name: string) => vars[name] ?? whole);
      }
      if (Array.isArray(value)) {
        return value.map(fill);
      }
      if (value && typeof value === 'object') {
        return Object.fromEntries(Object.entries(value).map(([key, inner]) => [key, fill(inner)]));
      }
      return value;
    };
    steps = steps.map((step) => fill(step) as Step);

    let stopReason: PromptResponse['stopReason'] = 'end_turn';
    /** Requests asked without waiting (`async`), each its outcome once it is answered. */
    const asking: Promise<string>[] = [];
    const outcomeOf = (response: { outcome: { outcome: string; optionId?: string } }) => (response.outcome.outcome === 'selected' ? String(response.outcome.optionId) : 'cancelled');
    for (const step of steps) {
      if (cancelled) {
        break;
      }
      if (step.say !== undefined) {
        await say(step.say);
      } else if (step.think !== undefined) {
        await send({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: step.think } });
      } else if (step.tool) {
        await send({ sessionUpdate: 'tool_call', toolCallId: step.tool.id, title: step.tool.title ?? 'Tool', kind: step.tool.kind ?? 'other', status: step.tool.status ?? 'pending', futureField: { kept: true } });
      } else if (step.toolUpdate) {
        const { id, ...rest } = step.toolUpdate;
        await send({ sessionUpdate: 'tool_call_update', toolCallId: id, ...rest });
      } else if (step.permission) {
        const options = step.permission.options ?? [
          { optionId: 'allow', name: 'Allow', kind: 'allow_once' },
          { optionId: 'reject', name: 'Reject', kind: 'reject_once' },
        ];
        const asked = this.conn.requestPermission({
          sessionId,
          toolCall: { toolCallId: step.permission.id, title: step.permission.title ?? 'Edit file', ...(step.permission.kind ? { kind: step.permission.kind } : {}), ...(step.permission.name ? { _meta: { claudeCode: { toolName: step.permission.name } } } : {}), ...(step.permission.input ? { rawInput: step.permission.input } : step.permission.command ? { rawInput: { command: step.permission.command } } : step.permission.commandLine ? { rawInput: { CommandLine: step.permission.commandLine } } : {}) },
          options,
        });
        if (step.permission.async) {
          asking.push(asked.then(outcomeOf, () => 'error'));
          continue;
        }
        const outcome = outcomeOf(await asked);
        // (Antigravity set to request review: a refusal ends its reply there, without a word)
        if (step.permission.endOnReject && (outcome === 'cancelled' || (options as { optionId: string; kind: string }[]).find((option) => option.optionId === outcome)?.kind.startsWith('reject'))) {
          break;
        }
        if (!cancelled) {
          await say(`permission: ${outcome}`);
        }
      } else if (step.answers) {
        await say(`answers: ${(await Promise.all(asking.splice(0))).join(',')}`);
      } else if (step.wait !== undefined) {
        await new Promise<void>((resolve) => {
          wake = resolve;
          setTimeout(resolve, step.wait);
        });
        // (a steer ends the wait: the turn reads it and carries on)
        for (const words of steered.splice(0)) {
          await say(`steered: ${words}`);
        }
      } else if (step.hang) {
        await new Promise(() => undefined);
      } else if (step.helper) {
        // Like an MCP server a runner starts: same process group, never exits by itself
        const helper = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
        await say(`helper: ${helper.pid}`);
      } else if (step.exit !== undefined) {
        process.exit(step.exit);
      } else if (step.fail !== undefined) {
        throw RequestError.internalError(undefined, String(step.fail));
      } else if (step.stop) {
        stopReason = step.stop;
      } else if (step.folders) {
        await say(`folders: ${JSON.stringify(this.folders.get(sessionId) ?? [])}`);
      } else if (step.echoPrompt) {
        await say(text);
      } else if (step.images) {
        await say(`images: ${params.prompt.flatMap((part) => (part.type === 'image' ? [createHash('sha256').update(part.data).digest('hex')] : [])).join(',')}`);
      } else if (step.relay) {
        const args = fill(step.relay.args ?? {});
        const result = await this.relay(sessionId, step.relay.tool, args);
        if (step.relay.save && !result.isError) {
          for (const [key, inner] of Object.entries(JSON.parse(result.text) as Record<string, unknown>)) {
            vars[`${step.relay.save}.${key}`] = String(inner);
          }
        }
        await say(`${step.relay.tool}: ${result.text}\n`);
      } else if (step.write) {
        const target = nodePath.resolve(process.cwd(), step.write.path);
        fs.mkdirSync(nodePath.dirname(target), { recursive: true });
        fs.writeFileSync(target, step.write.text);
      } else if (step.remove) {
        fs.rmSync(nodePath.resolve(process.cwd(), step.remove), { force: true });
      } else if (step.unknown) {
        await send({ sessionUpdate: 'session_info_update', title: 'A title Relay does not use yet' });
      } else if (step.context) {
        await send({ sessionUpdate: 'usage_update', used: step.context.used, size: step.context.size });
      } else if (step.notify) {
        await this.conn.extNotification(step.notify.method, step.notify.params ?? {});
      }
    }
    this.cancels.delete(sessionId);
    this.steers.delete(sessionId);
    return { stopReason: cancelled ? 'cancelled' : stopReason };
  }
}

const stream = ndJsonStream(Writable.toWeb(process.stdout) as WritableStream<Uint8Array>, Readable.toWeb(process.stdin) as ReadableStream<Uint8Array>);
new AgentSideConnection((conn) => new FakeAgent(conn), stream);
