// One agent session over ACP stdio: one runner process, spoken to through its dialect, its turns and items recorded as
// they stream. While it runs for a dispatch it beats that dispatch's heartbeat (throttled) and renews its lease; its
// `active_processes` row lives exactly as long as the runner, and its ToolServer token as long as the session.
import { parseAcpCapabilities, parseAcpOptions, resolveAcpConfigValues, TOOL_REGISTRY, type AcpConfigOption, type EngineToServer, type RunnerDialect, type StepSlotConfig } from '@relay-v3/contract';
import type { BlobStore, SqlConnection } from '@relay-v3/storage';
import type { Readable, Writable } from 'node:stream';
import { RuntimeStore } from '../pipeline/runtime';
import type { ToolCaller, ToolServer } from '../tools/server';
import { JsonRpcPeer, methodNotFound, RpcError } from './rpc';
import { SessionRecords, type TurnContext, type TurnEnd } from './records';
import { TurnStream } from './stream';

/** The runner child process, as much of it as a session uses (a `ChildProcess` is one). */
export interface RunnerProcess {
  readonly pid?: number | undefined;
  readonly stdin: Writable;
  readonly stdout: Readable;
  once(event: 'exit', listener: () => void): unknown;
  once(event: 'error', listener: (error: Error) => void): unknown;
  kill(): boolean;
}

/**
 * Starts a runner, with `env` over the engine's own environment; Option B runs it as the agent user, which is the
 * caller's to arrange.
 */
type SpawnRunner = (command: string, args: readonly string[], cwd: string, env?: Readonly<Record<string, string>>) => RunnerProcess;

export interface AcpSessionOptions {
  readonly conn: SqlConnection;
  readonly blobs: BlobStore;
  readonly spawn: SpawnRunner;
  readonly dialect: RunnerDialect;
  /** The model, effort and speed the session runs with: locked for its life. */
  readonly route: StepSlotConfig;
  readonly agentName: string;
  /** Who the session is to the ToolServer; `dispatchId` stamps every turn it runs. */
  readonly caller: ToolCaller;
  /**
   * The runner may only look (read, search): every edit or command it asks permission for is refused. By default a
   * Lead's or a read-only caller's; a reviewer looks only, yet may still give its verdict through the ToolServer.
   */
  readonly looksOnly?: boolean;
  readonly cwd: string;
  /** The runner's command line, first the program. */
  readonly command: readonly string[];
  /** Environment the runner's launch sets, already checked safe (`launchConfigProblems`). */
  readonly env?: Readonly<Record<string, string>>;
  /** The ToolServer the session's relay-mcp reaches, at `url`, started as `mcpCommand`. */
  readonly tools: { readonly server: ToolServer; readonly url: string; readonly mcpCommand: readonly string[] };
  /** The runner's own id of a conversation to carry on (`sessions.external_thread_id`), loaded when the runner can. */
  readonly resume?: string | null;
  /** The global lease the session's work holds, renewed over IPC while it streams. */
  readonly lease?: { readonly leaseId: string; readonly kind: 'agent' | 'test'; readonly send: (message: EngineToServer) => void };
  /** Told when a turn ends, so a waiting wake can be delivered. */
  readonly onIdle?: (sessionId: string) => void;
  readonly now?: () => number;
}

/** At most one heartbeat write per dispatch in this time, however fast the runner streams. */
const HEARTBEAT_EVERY_MS = 5_000;
/** How often a streaming session renews its lease: well inside any lease's life. */
const RENEW_EVERY_MS = 30_000;
const ACP_PROTOCOL_VERSION = 1;
/** The only tool kinds a look-only (or Lead) session's runner is given permission for, beside Relay's own tools. */
const LOOKING_KINDS: readonly unknown[] = ['read', 'search', 'think', 'fetch'];
/** File-changing and command kinds: a Relay tool only when named outright (a file change never by tool name). */
const CHANGE = /^(edit|delete|move)$/i, COMMAND = /^execute$/i;
// How runners name a tool of Relay's `relay` server, as v2 measured (`src/shared/relayToolName.ts`): "relay: ask_user",
// "mcp__relay__ask_user" (Claude Code), "Run mcp_relay_ask_user" (Antigravity), "relay.ask_user", "relay/ask_user",
// and "ask_user (relay MCP Server)" (Gemini). Never a bare space or hyphen after "relay": those are commands.
const RELAY_NAMED = /^(?:(?:run|call|use|tool)[: ]\s*)?(?:mcp[_.:/ -]+)?relay(?::\s*|[_./]+)([a-z][a-z0-9_]*)(?=$|[\s(])/i;
const RELAY_NAMED_AFTER = /^([a-z][a-z0-9_]*) \(relay mcp server\)/i;
const RELAY_QUOTED /* Codex's MCP title: `mcp "relay/ask_user"` */ = /^mcp\s+"relay\/([a-z][a-z0-9_]*)"$/i;

/** A permission request's tool call, as much of it as says what the tool is. */
interface AskedTool {
  readonly kind?: unknown;
  readonly title?: unknown;
  /** The call's input; an MCP call's names its server and tool (Antigravity's `call_mcp_tool`: `ServerName`, `ToolName`). */
  readonly rawInput?: { readonly ServerName?: unknown; readonly serverName?: unknown; readonly ToolName?: unknown; readonly toolName?: unknown } | null;
  readonly _meta?: { readonly claudeCode?: { readonly toolName?: unknown } | null } | null;
}

const isRelayTool = (name: unknown): boolean => typeof name === 'string' && Object.hasOwn(TOOL_REGISTRY, name);

/** Whether `said` (its first line) names one of Relay's tools by one of `patterns`. */
function namesRelayTool(said: unknown, patterns: readonly RegExp[]): boolean {
  const line = typeof said === 'string' ? (said.split('\n')[0] ?? '').trim() : '';
  return patterns.some((pattern) => isRelayTool(pattern.exec(line)?.[1]));
}

/** Whether a title, whole (never a command that only starts like one), quotes an MCP call of one of Relay's tools. */
const quotesRelay = (title: unknown): boolean => typeof title === 'string' && isRelayTool(RELAY_QUOTED.exec(title.trim())?.[1]);
/** Whether an MCP call's input names Relay's server and one of its tools. */
const callsRelay = (input: AskedTool['rawInput']): boolean => (input?.ServerName ?? input?.serverName) === 'relay' && isRelayTool(input?.ToolName ?? input?.toolName);

// Whether a look-only (or Lead) session's runner may go ahead: a looking kind, or a Relay tool (its ToolServer decides who
// may call it) named by input or whole quoted title on any kind, by tool name unless a file change, by title if harmless.
function mayLook(call: AskedTool): boolean {
  if (LOOKING_KINDS.includes(call.kind) || callsRelay(call.rawInput) || quotesRelay(call.title)) return true;
  if (CHANGE.test(String(call.kind))) return false;
  if (namesRelayTool(call._meta?.claudeCode?.toolName, [RELAY_NAMED])) return true;
  return !COMMAND.test(String(call.kind)) && namesRelayTool(call.title, [RELAY_NAMED, RELAY_NAMED_AFTER]);
}

/** The ACP steering extension's request: a message taken into the turn that is running (claude-agent-acp, codex-acp). */
const STEER_METHOD = '_session/steering';

/** `value` when it is a whole number of at least `least`, else null. */
const wholeAtLeast = (value: unknown, least: number): number | null =>
  (Number.isInteger(value) && (value as number) >= least ? (value as number) : null);

/** The amount of an ACP `cost` in US dollars, or null when it gives none (or another currency). */
function dollars(cost: unknown): number | null {
  const { amount, currency } = (typeof cost === 'object' && cost !== null ? cost : {}) as { amount?: unknown; currency?: unknown };
  return typeof amount === 'number' && Number.isFinite(amount) && amount >= 0 && (currency ?? 'USD') === 'USD' ? amount : null;
}

/**
 * How full the runner's context window is, from ACP `usage_update` `update`: its `used` and `size`, and its cost in US
 * dollars when it says one (else the cost said `before`); `before` when it gives no usable window.
 */
function contextOf(update: Readonly<Record<string, unknown>>, before: TurnContext | null): TurnContext | null {
  const used = wholeAtLeast(update.used, 0);
  const size = wholeAtLeast(update.size, 1);
  if (used === null || size === null) return before;
  return { used, size, costUsd: dollars(update.cost) ?? before?.costUsd ?? null };
}

/** The params each ACP config call takes its value as. */
const VALUE_KEY = { 'session/set_config_option': 'value', 'session/set_model': 'modelId', 'session/set_mode': 'modeId' } as const;

export class AcpSession {
  /** Resolves once the runner has exited and its process row is gone. */
  readonly exited: Promise<void>;
  private readonly peer: JsonRpcPeer;
  private readonly records: SessionRecords;
  private readonly runtime: RuntimeStore;
  private readonly now: () => number;
  private readonly token: string;
  /** Stops the runner; `exited` resolves once it is gone. */
  readonly kill: () => void;
  private threadId: string | null = null;
  private steerable = false;
  private stream: TurnStream | null = null;
  /** The latest context window the turn in flight was said to fill (`usage_update`); null until it says. */
  private context: TurnContext | null = null;
  /** The slash commands the runner advertises now (`available_commands_update`), by name. */
  private commands: ReadonlySet<string> = new Set();
  private lastBeat = -Infinity;
  private lastRenew: number;
  private renewals = 0;

  private constructor(private readonly options: AcpSessionOptions) {
    const { conn, blobs, caller, route, command, cwd } = options;
    this.now = options.now ?? Date.now;
    this.lastRenew = this.now();
    this.runtime = new RuntimeStore(conn);
    this.records = new SessionRecords(conn, blobs, {
      sessionId: caller.sessionId, agentName: options.agentName, runner: route.runner, model: route.model,
      effort: route.effort ?? null, speed: route.speed ?? null, dispatchId: caller.dispatchId,
    }, this.now);
    const [program = '', ...args] = command;
    const child = options.spawn(program, args, cwd, options.env);
    this.kill = () => child.kill();
    const pid = child.pid;
    try {
      if (pid !== undefined) this.records.processStarted(pid, command.join(' '));
    } catch (error) {
      child.kill();
      throw error;
    }
    // Minted only once the runner is up and recorded, so a session that never started holds no token.
    this.token = options.tools.server.grant(caller);
    this.peer = new JsonRpcPeer(child.stdout, child.stdin, {
      request: (method, params) => this.answer(method, params),
      notification: (method, params) => this.notified(method, params),
    });
    this.exited = new Promise((resolve) => {
      let done = false;
      const end = (reason: Error): void => {
        if (done) return;
        done = true;
        this.peer.close(reason);
        options.tools.server.revoke(this.token);
        if (pid !== undefined) this.records.processExited(pid);
        resolve();
      };
      child.once('exit', () => end(new Error('the runner exited')));
      child.once('error', (error) => end(error));
      // A write to a runner that has died fails on its stdin (EPIPE): it ends the session, never the engine.
      child.stdin.on('error', (error) => end(error));
    });
  }

  /**
   * Starts the runner and opens its ACP session with the route's model config. Aborting `signal` while it starts
   * ends the runner at once and the start fails: no runner outlives a start nobody wants any more.
   */
  static async start(options: AcpSessionOptions, signal?: AbortSignal): Promise<AcpSession> {
    signal?.throwIfAborted();
    const session = new AcpSession(options);
    const abort = (): void => session.kill();
    signal?.addEventListener('abort', abort, { once: true });
    try {
      await session.open();
      signal?.throwIfAborted();
      // Engine logs show every runner was given relay-mcp and which tools it may call (by name: never its token).
      const { caller, route } = options;
      const names = options.tools.server.list(session.token)?.map((tool) => tool.name).join(', ') || 'none';
      console.info(`relay-engine: ${caller.role} session ${caller.sessionId} started on ${route.runner} with relay-mcp tools: ${names}`);
    } catch (error) {
      session.kill();
      await session.exited;
      throw error;
    } finally {
      signal?.removeEventListener('abort', abort);
    }
    return session;
  }

  get busy(): boolean {
    return this.stream !== null;
  }

  /** Whether the runner advertises slash command `name` (as `compact`), as it last said, before or during a turn. */
  supportsCommand(name: string): boolean {
    return this.commands.has(name);
  }

  /**
   * Runs one turn: `text` as the prompt, from `source` (the owner, mail, a step), in a new turn, or in `turnId` when
   * the caller has already opened it (an owner's message, kept as its queued turn until it is taken).
   */
  async prompt(text: string, source: string, opened?: number): Promise<TurnEnd> {
    if (this.stream) throw new Error('a turn is already running in this session');
    const turnId = opened ?? this.records.startTurn(source);
    if (opened !== undefined) this.records.runTurn(opened);
    const stream = new TurnStream(this.records, turnId, this.now);
    this.stream = stream;
    this.context = null;
    let end: TurnEnd = { state: 'failed', stopReason: null, usage: null };
    const promptStartedAt = this.now();
    try {
      const result = (await this.peer.request('session/prompt', { sessionId: this.threadId, prompt: [{ type: 'text', text }] })) as
        { stopReason?: unknown; usage?: unknown } | null;
      const raw = result?.usage;
      end = { state: 'done', stopReason: String(result?.stopReason ?? 'end_turn'), usage: raw === undefined ? null : this.options.dialect.normalizeUsage(raw) };
    } catch (error) {
      end = { state: 'failed', stopReason: error instanceof Error ? error.message : String(error), usage: null };
    } finally {
      try {
        stream.flush();
        this.records.finishTurn(turnId, end, { promptStartedAt, context: this.context });
      } finally {
        this.stream = null;
        this.options.onIdle?.(this.options.caller.sessionId);
      }
    }
    return end;
  }

  /**
   * Gives `text` to the turn in flight without stopping it, when the runner offers steering; true when the runner took
   * it in. False when it cannot (no steering, no turn running, the runner answered that its turn had just ended, or
   * refused or exited): the caller then interrupts the turn instead. The reply streamed so far is cut first, as v2's
   * `AcpAdapter.steer` cuts its timeline, so the answer to the steer is a new item, read after the steer.
   */
  async steer(text: string): Promise<boolean> {
    if (!this.steerable || !this.stream || this.threadId === null) return false;
    this.stream.flush();
    const params = { sessionId: this.threadId, prompt: [{ type: 'text', text }], _meta: { steering: { idleBehavior: 'promptRequired' } } };
    const answer = await this.peer.request(STEER_METHOD, params).catch(() => null);
    return (answer as { outcome?: unknown } | null)?.outcome === 'injected';
  }

  /** Writes `update` (a question, a notice) into the turn in flight as one of its items; false when no turn is running. */
  post(update: Readonly<Record<string, unknown>>): boolean {
    if (!this.stream) return false;
    this.stream.update(update);
    return true;
  }

  /** Asks the runner to end the turn in flight; its `session/prompt` then answers, stopped. */
  cancel(): void {
    if (this.threadId !== null) this.peer.notify('session/cancel', { sessionId: this.threadId });
  }

  private async open(): Promise<void> {
    const { tools, cwd, resume } = this.options;
    const init = (await this.peer.request('initialize', {
      protocolVersion: ACP_PROTOCOL_VERSION,
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
    })) as { agentCapabilities?: { loadSession?: unknown } } | null;
    this.steerable = parseAcpCapabilities(init).steer;
    const [mcpProgram = '', ...mcpArgs] = tools.mcpCommand;
    const env = [{ name: 'RELAY_TOOL_URL', value: tools.url }, { name: 'RELAY_TOOL_TOKEN', value: this.token }];
    const mcpServers = [{ name: 'relay', command: mcpProgram, args: mcpArgs, env }];
    const loaded = resume && init?.agentCapabilities?.loadSession === true ? await this.load(resume, cwd, mcpServers) : null;
    let opened = loaded?.answer;
    if (resume && loaded) {
      this.threadId = resume;
    } else {
      opened = await this.peer.request('session/new', { cwd, mcpServers });
      const sessionId = (opened as { sessionId?: unknown } | null)?.sessionId;
      if (typeof sessionId !== 'string') throw new Error('the runner opened no session');
      this.threadId = sessionId;
      this.records.threadStarted(sessionId);
    }
    await this.configure(parseAcpOptions(opened));
  }

  /**
   * Puts the session on the route's model, effort and speed through the options the runner advertised, found by ACP
   * category (`resolveAcpConfigValues`): an optional setting it does not offer is left to its default, but the model
   * must be set, so a runner that advertises no model option (or nothing at all, as a bare `session/load` answer) or
   * lists models without the route's is refused rather than left on its own default. Choosing a model can change what the runner offers, so what is left is
   * resolved again against each answer that advertises options.
   */
  private async configure(initial: readonly AcpConfigOption[]): Promise<void> {
    const { route, dialect } = this.options;
    const extra: Parameters<typeof resolveAcpConfigValues>[2] = (choice, advertised) => dialect.extraConfig?.(choice, advertised) ?? [];
    let pending = resolveAcpConfigValues(route, initial, extra);
    const models = initial.find((option) => option.category === 'model');
    if (!models) throw new Error(`${route.runner} offers no model option to set ${route.model} with`);
    if (!pending.some((call) => call.configId === models.id)) throw new Error(`${route.runner} does not offer the model ${route.model}`);
    const sent = new Set<string>();
    for (let call = pending[0]; call; call = pending[0]) {
      const target = call.method === 'session/set_config_option' ? { configId: call.configId } : {};
      const updated = await this.peer.request(call.method, { sessionId: this.threadId, ...target, [VALUE_KEY[call.method]]: call.value });
      sent.add(call.configId);
      const advertised = parseAcpOptions(updated);
      pending = (advertised.length > 0 ? resolveAcpConfigValues(route, advertised, extra) : pending).filter((next) => !sent.has(next.configId));
    }
  }

  /**
   * Carries on conversation `threadId`, answering what the runner said; null when the runner no longer has it (its
   * own store was cleared, or the chat moved to another AI tool), which it answers with an error: the conversation
   * then starts anew.
   */
  private async load(threadId: string, cwd: string, mcpServers: readonly unknown[]): Promise<{ answer: unknown } | null> {
    try {
      return { answer: await this.peer.request('session/load', { sessionId: threadId, cwd, mcpServers }) };
    } catch (error) {
      if (error instanceof RpcError) return null;
      throw error;
    }
  }

  /**
   * A `session/update`: the runner's advertised commands and its context window are kept here, never as chat items
   * (commands come right after the session opens, before any turn; a window said outside a turn belongs to none). Every
   * other update is the turn in flight's.
   */
  private notified(method: string, params: unknown): void {
    if (method !== 'session/update') return;
    this.alive();
    const update = (params as { update?: Record<string, unknown> } | null)?.update;
    if (!update) return;
    if (update.sessionUpdate === 'available_commands_update') {
      const advertised = Array.isArray(update.availableCommands) ? (update.availableCommands as unknown[]) : [];
      this.commands = new Set(advertised.flatMap((command) => {
        const name = (command as { name?: unknown } | null)?.name;
        return typeof name === 'string' ? [name] : [];
      }));
    } else if (update.sessionUpdate === 'usage_update') {
      if (this.stream) this.context = contextOf(update, this.context);
    } else {
      this.stream?.update(update);
    }
  }

  private answer(method: string, params: unknown): unknown {
    this.alive();
    if (method !== 'session/request_permission') throw methodNotFound(method);
    const { toolCall, options } = (params ?? {}) as { toolCall?: AskedTool | null; options?: { optionId: string; kind: string }[] };
    // Lead plans and delegates: its runner only looks at the project, though its Relay tools may change Relay's records.
    const { role, readOnly } = this.options.caller;
    const refuse = (this.options.looksOnly ?? (role === 'lead' || readOnly)) && !mayLook(toolCall ?? {});
    const chosen = (options ?? []).find((option) => option.kind === (refuse ? 'reject_once' : 'allow_once'));
    return { outcome: chosen ? { outcome: 'selected', optionId: chosen.optionId } : { outcome: 'cancelled' } };
  }

  /** A sign of life from the runner: beats the dispatch's heartbeat and renews the lease, each at most so often. */
  private alive(): void {
    const at = this.now();
    const dispatchId = this.options.caller.dispatchId;
    if (dispatchId !== null && at - this.lastBeat >= HEARTBEAT_EVERY_MS) {
      this.lastBeat = at;
      this.runtime.heartbeat(dispatchId, at);
    }
    const lease = this.options.lease;
    if (lease && at - this.lastRenew >= RENEW_EVERY_MS) {
      this.lastRenew = at;
      lease.send({ type: 'lease.renew', requestId: `${this.options.caller.sessionId}:renew:${++this.renewals}`, leaseId: lease.leaseId, kind: lease.kind });
    }
  }
}
