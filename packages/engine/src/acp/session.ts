// One agent session over ACP stdio: one runner process, spoken to through its dialect, its turns and items recorded as they stream.
// Beats its dispatch heartbeat, renews its lease, and keeps its `active_processes` row and ToolServer token for its lifetime.
import { acpMcpEntries, parseAcpCapabilities, parseAcpMcpCapabilities, parseAcpOptions, resolveAcpConfigValues, type AcpConfigOption, type AcpMcpCapabilities, type EngineToServer, type ResolvedMcpServer, type RelayMcpLaunch, type RunnerDialect, type StepSlotConfig, type ToolBridge } from '@relay-v3/contract';
import type { BlobStore, SqlConnection } from '@relay-v3/storage';
import { rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { acpUsage } from '../dialects/usage';
import { isAccountError, isAcpAuthError, refusesAccount, type IsolatedLaunch, type RunnerProcess } from '../execution/agent-launch';
import type { ResourceBudget } from '../pipeline/containment';
import { RuntimeStore } from '../pipeline/runtime';
import type { ToolCaller, ToolServer } from '../tools/server';
import { cliToolGuide, writeCliBridge } from './cli-bridge';
import { cleanupSessionFiles } from './session-cleanup';
import { makeSessionDir } from './runtime-dir';
import { JsonRpcPeer, methodNotFound, RpcError, WireError, type WireLimits } from './rpc';
import { SessionRecords, type TurnContext, type TurnEnd, type TurnUsage } from './records';
import { IsolatedAnswer, TurnStream } from './stream';
import { holdTurnActive, minActiveTurnId } from './usage-sync';

/** Starts a runner, with `env` over the engine's environment and contained by `budget` (`spawnRunner`). */
export interface SpawnRunner {
  (command: string, args: readonly string[], cwd: string, env?: Readonly<Record<string, string>>, budget?: ResourceBudget, containment?: undefined, isolated?: IsolatedLaunch): RunnerProcess;
  /** The runner starts on a remote worker (`remoteSpawn`), out of reach of this computer's files and secrets. */
  readonly remote?: true;
}

/** The MCP server name each role registers relay-mcp under: runners keep a server's tool schemas by name, so roles sharing one would clobber each other's. */
const MCP_SERVER_NAMES: Readonly<Record<ToolCaller['role'], string>> = { lead: 'relay', chat: 'relay-chat', worker: 'relay-worker' };

/**
 * The ToolServer a session's relay-mcp reaches, at `url`, started as `mcpCommand`. `runtimeRoot` is the private directory
 * the session's credential files go under (`sessionRuntimeRoot`); without it they go in the system temp directory.
 */
export interface RelayMcp { readonly server: ToolServer; readonly url: string; readonly mcpCommand: readonly string[]; readonly runtimeRoot?: string }

export interface AcpSessionOptions {
  readonly conn: SqlConnection;
  readonly blobs: BlobStore;
  readonly spawn: SpawnRunner;
  readonly dialect: RunnerDialect;
  /** The model, effort and speed the session runs with: locked for its life. */
  readonly route: StepSlotConfig;
  readonly agentName: string;
  /**
   * Restrict ACP approvals to individual read-only calls (`read-only`), or allow nothing (`none`): no MCP server, tool token
   * or `relay-tool` bridge whatever `tools` and `externalMcp` say, the runner's most restrictive mode, and every request
   * refused. Other sessions retain automatic approval.
   */
  readonly permissions?: 'read-only' | 'none';
  /** One local review with a fresh private home and no transcript or tool access. */
  readonly isolatedReview?: boolean;
  /** Optional transport bounds. An isolated review can only tighten its defaults. */
  readonly wireLimits?: WireLimits;
  /** Told when a `none` session asks for permission, or calls a tool in a turn anyway, so its caller can end the attempt. */
  readonly onToolAttempt?: () => void;
  /**
   * Opens the session as a copy (`session/fork`) of the runner conversation `from`, leaving that one as it is. The start
   * fails with a {@link ForkError} when the runner offers no copying or there is nothing to copy: never a new conversation.
   */
  readonly fork?: { readonly from: string | null };
  /** Who the session is to the ToolServer; `dispatchId` stamps every turn it runs. */
  readonly caller: ToolCaller;
  readonly cwd: string;
  /** Where the runner's CLI keeps its session files (default: the user's home); tests point it elsewhere. */
  readonly homeDir?: string;
  /** The runner's command line, first the program. */
  readonly command: readonly string[];
  /** Environment the runner's launch sets, already checked safe (`launchConfigProblems`). */
  readonly env?: Readonly<Record<string, string>>;
  /**
   * The ToolServer the session's relay-mcp reaches; without it the runner is given no MCP server (and no token), so it
   * can call no Relay tool (a `/btw` side question).
   */
  readonly tools?: RelayMcp;
  /**
   * How the session reaches Relay's tools (default `mcp`): `cli` registers no relay-mcp with the runner and gives it a
   * `relay-tool` command on its PATH instead, with a guide to it prepended to the first prompt. Needs `tools`.
   */
  readonly toolBridge?: ToolBridge;
  /** Where the settings folder of a `none` session goes (`sessionRuntimeRoot`); the system temp directory without it. */
  readonly runtimeRoot?: string;
  /** Owner-configured MCP servers (secrets unsealed) appended after relay-mcp, each only if the runner accepts its transport. */
  readonly externalMcp?: readonly ResolvedMcpServer[];
  /** The runner's own id of a conversation to carry on (`sessions.external_thread_id`), loaded when the runner can. */
  readonly resume?: string | null;
  /** When true, `external_thread_id` is not persisted during `open()` until the caller invokes `saveThread()`. */
  readonly deferThreadSave?: boolean;
  /** The `agent` lease's budget: a writable runner is contained by it (`containment`). */
  readonly budget?: ResourceBudget | undefined;
  /** The global lease the session's work holds, renewed over IPC while it streams. */
  readonly lease?: { readonly leaseId: string; readonly kind: 'agent' | 'test'; readonly send: (message: EngineToServer) => void };
  /** Told when a turn ends, so a waiting wake can be delivered. */
  readonly onIdle?: (sessionId: string) => void;
  /** Told of every update or request from the runner, so a caller can tell a working session from a stalled one. */
  readonly onActivity?: () => void;
  /** Told once when the runner rejects authentication, so the host can mark the subscription `auth_required`. */
  readonly onAuthFailed?: (subscriptionId: string, reason: string) => void;
  /** Told of each finished turn once it is recorded, for the host's token ledger; it must not block or throw. */
  readonly onTurnUsage?: (event: TurnUsage & { readonly minActiveTurnId: number | null }) => void;
  readonly now?: () => number;
}

function reviewPolicy({ isolatedReview, dialect, command, spawn, fork, resume, runtimeRoot }: AcpSessionOptions): RunnerDialect['isolatedNoTools'] {
  if (!isolatedReview) return false;
  const policy = dialect.isolatedNoTools;
  if (!policy || spawn.remote || fork || resume != null || command.length !== 1 || command[0] !== policy.command || !runtimeRoot) {
    throw new Error('isolation_unavailable');
  }
  return policy;
}

function verifyReviewAgent(init: unknown, policy: Exclude<RunnerDialect['isolatedNoTools'], false | undefined>): void {
  const info = (init as { agentInfo?: { name?: unknown; version?: unknown } } | null)?.agentInfo;
  if (info?.name !== policy.agentName || info.version !== policy.version) throw new Error('isolation_unavailable');
}

const REVIEW_LIMITS: WireLimits = {
  maxInboundFrameBytes: 256 * 1024, maxInboundTotalBytes: 2 * 1024 * 1024,
  maxOutboundFrameBytes: 512 * 1024, maxOutboundTotalBytes: 1024 * 1024,
};

function sessionLimits({ wireLimits, isolatedReview }: AcpSessionOptions): WireLimits | undefined {
  if (!wireLimits) return isolatedReview ? REVIEW_LIMITS : undefined;
  const limits = { ...wireLimits };
  for (const key of Object.keys(REVIEW_LIMITS) as (keyof WireLimits)[]) {
    if (!Number.isSafeInteger(limits[key]) || limits[key] < 0) throw new RangeError('Invalid JSON-RPC byte limit');
    if (isolatedReview) limits[key] = Math.min(limits[key], REVIEW_LIMITS[key]);
  }
  return limits;
}

/** At most one heartbeat write per dispatch in this time, however fast the runner streams. */
const HEARTBEAT_EVERY_MS = 5_000;
/** How often a streaming session renews its lease: well inside any lease's life. */
const RENEW_EVERY_MS = 30_000;
const ACP_PROTOCOL_VERSION = 1;
const READ_ONLY_KINDS = new Set(['read', 'search', 'fetch', 'think']);
/** How long a disposable session's runner gets to close and exit before it is killed outright. */
const CLOSE_GRACE_MS = 5_000;
/**
 * Sent with a `none` session's `session/new` and `session/fork`: claude-agent-acp then exposes no built-in tool and none of
 * the owner's configured MCP servers. Other runners ignore it and keep their tools: they are held by refusing what they ask
 * for, so one that acts unasked by default is first put in a mode that asks (`RunnerDialect.noTools`).
 */
const NO_TOOLS_META = { _meta: { disableBuiltInTools: true, claudeCode: { options: { strictMcpConfig: true } } } };
/** Offered to a `none` session's runner: codex-acp otherwise reports its own context compaction as a tool call. */
const NO_TOOLS_CAPABILITIES = { session: { compaction: {} } };

/** Why a session could not be opened as a copy of another conversation. */
export class ForkError extends Error {
  constructor(readonly reason: 'unsupported' | 'no_thread') {
    super(reason === 'unsupported' ? 'the runner cannot copy a conversation' : 'there is no saved conversation to copy');
  }
}

/** Whether a tool's `initialize` answer offers `session/fork` (agy also emits the snake_case names). */
function offersFork(init: unknown): boolean {
  const answer = init as { agentCapabilities?: { sessionCapabilities?: { fork?: unknown }; session_capabilities?: { fork?: unknown } } } | null;
  const agent = answer?.agentCapabilities;
  const fork = agent?.sessionCapabilities?.fork ?? agent?.session_capabilities?.fork;
  return fork === true || (typeof fork === 'object' && fork !== null);
}

/** Throws when the session's runner is on a worker and asks for something that cannot reach it or must not leave this computer. */
function refuseRemote({ spawn, dialect, permissions, toolBridge, externalMcp = [] }: AcpSessionOptions): void {
  if (!spawn.remote) return;
  const refuse = (why: string): never => {
    throw new Error(`This session cannot run on a worker: ${why}`);
  };
  if (permissions === 'none') refuse('a session allowed no tool is held to that by this computer');
  if (toolBridge === 'cli') refuse('relay-tool is a command on this computer');
  if (dialect.mcpConfigFile) refuse(`${dialect.providerKey} reads its MCP servers from a file on this computer`);
  if (externalMcp.length > 0) refuse('external MCP server secrets stay on this computer');
}

const isAllowed = (permissions: AcpSessionOptions['permissions'], kind: string): boolean =>
  permissions === undefined || (permissions === 'read-only' && READ_ONLY_KINDS.has(kind));

/** The ACP steering extension's request: a message taken into the turn that is running (claude-agent-acp, codex-acp). */
const STEER_METHOD = '_session/steering';
/** `value` when it is a whole number of at least `least`, else null. */
const wholeAtLeast = (value: unknown, least: number): number | null =>
  (Number.isInteger(value) && (value as number) >= least ? (value as number) : null);

/**
 * How full the runner's context window is, from ACP `usage_update` `update`: its `used` and `size`; `before` when it gives no usable window.
 */
function contextOf(update: Readonly<Record<string, unknown>>, before: TurnContext | null): TurnContext | null {
  const used = wholeAtLeast(update.used, 0);
  const size = wholeAtLeast(update.size, 1);
  if (used === null || size === null) return before;
  return { used, size };
}

/** The params each ACP config call takes its value as. */
const VALUE_KEY = { 'session/set_config_option': 'value', 'session/set_model': 'modelId', 'session/set_mode': 'modeId' } as const;

/**
 * Runs `use` on a started session, which is stopped however that ends: killed at once when `signal` aborts, else when `use`
 * settles or throws, with its listener removed and its runner gone before this settles. Everything done with a session after
 * it starts goes inside `use`, so nothing that throws can leave a runner behind.
 */
export async function whileSession<T>(acp: Pick<AcpSession, 'kill' | 'exited'>, signal: AbortSignal, use: () => Promise<T>): Promise<T> {
  const kill = (): void => acp.kill();
  signal.addEventListener('abort', kill, { once: true });
  try {
    return await use();
  } finally {
    signal.removeEventListener('abort', kill);
    acp.kill();
    await acp.exited;
  }
}

export class AcpSession {
  /** Resolves once the runner has exited and its process row is gone. */
  readonly exited: Promise<void>;
  private readonly peer: JsonRpcPeer;
  private readonly records: SessionRecords;
  private readonly runtime: RuntimeStore;
  private readonly now: () => number;
  private readonly token: string | null;
  /** The directory holding the runner's MCP config file (it carries the tool token) or its no-tools settings, until the session ends. */
  private configDir: string | null = null;
  /** The directory holding the `relay-tool` shim and its session file (it carries the tool token), until the session ends. */
  private cliDir: string | null = null;
  /** Removes both directories if the engine exits with the session still open; withdrawn when the session ends. */
  private exitHook: (() => void) | null = null;
  /** The CLI tool guide still to be given to the runner: it goes in front of the session's first prompt. */
  private guide: string | null = null;
  /** Stops the runner; `exited` resolves once it is gone. */
  readonly kill: () => void;
  private readonly forceKill: () => void;
  /** Whether the runner takes `session/close`. */
  private closable = false;
  /** The session's one `shutdown`, once begun. */
  private closing: Promise<void> | null = null;
  private threadId: string | null = null;
  /** Whether the thread was opened new and not kept yet: its conversation is the runner's alone until `saveThread`. */
  private unsaved = false;
  private steerable = false;
  private stream: TurnStream | IsolatedAnswer | null = null;
  private readonly isolation: RunnerDialect['isolatedNoTools'];
  private reviewed = false;
  private stdoutBytes = 0;
  private stderrBytes = 0;
  private rejection: string | null = null;
  /** The latest context window the turn in flight was said to fill (`usage_update`); null until it says. */
  private context: TurnContext | null = null;
  /** The slash commands the runner advertises now (`available_commands_update`), by name. */
  private commands: ReadonlySet<string> = new Set();
  private lastBeat = -Infinity;
  private lastRenew: number;
  private renewals = 0;
  private authFailedReported = false;

  private constructor(private readonly options: AcpSessionOptions) {
    const { conn, blobs, caller, route, command } = options;
    const limits = sessionLimits(options);
    this.isolation = reviewPolicy(options);
    const { isolation } = this;
    this.now = options.now ?? Date.now;
    this.lastRenew = this.now();
    this.runtime = new RuntimeStore(conn);
    this.records = new SessionRecords(conn, blobs, {
      isolatedReview: !!isolation, sessionId: caller.sessionId, agentName: options.agentName, runner: route.runner, providerKey: options.dialect.providerKey, model: route.model,
      effort: route.effort ?? null, speed: route.speed ?? null, dispatchId: caller.dispatchId,
    }, this.now);
    refuseRemote(options);
    // Minted before the spawn: a runner that reads its MCP config at launch needs the token in the file it starts from.
    this.token = options.permissions === 'none' ? null : options.tools?.server.grant(caller) ?? null;
    let child: RunnerProcess;
    let done = false;
    const meter = (channel: 'stdoutBytes' | 'stderrBytes', size: number): void => {
      this[channel] += size;
      if (this.stdoutBytes + this.stderrBytes > limits!.maxInboundTotalBytes) this.rejectReview('aggregate_limit');
    };
    try {
      child = this.launch((size) => meter('stderrBytes', size));
    } catch (error) {
      this.releaseLaunch();
      throw isolation ? new Error('isolation_unavailable') : error;
    }
    this.kill = () => {
      if (!done) child.kill(isolation ? 'SIGKILL' : 'SIGTERM');
    };
    this.forceKill = () => {
      if (!done) child.kill('SIGKILL');
    };
    const pid = child.pid;
    try {
      if (pid !== undefined) this.records.processStarted(pid, command.join(' '));
    } catch (error) {
      this.kill();
      this.releaseLaunch();
      throw error;
    }
    const count = (chunk: Buffer): void => meter('stdoutBytes', chunk.length);
    if (isolation) child.stdout.on('data', count);
    this.peer = new JsonRpcPeer(child.stdout, child.stdin, {
      request: (method, params) => this.answer(method, params),
      notification: (method, params) => this.notified(method, params),
      wireError: (error) => { if (isolation) this.rejectReview(error.code); },
    }, limits);
    this.exited = new Promise((resolve) => {
      const end = (reason: Error): void => {
        if (done) return;
        done = true;
        if (isolation) child.stdout.off('data', count);
        this.peer.close(reason);
        this.releaseLaunch();
        if (pid !== undefined) this.records.processExited(pid);
        resolve();
      };
      child.once('exit', () => end(new Error('the runner exited')));
      child.once('error', (error) => end(error));
      // A write to a runner that has died fails on its stdin (EPIPE): it ends the session, never the engine.
      child.stdin.on('error', (error) => isolation ? this.rejectReview('invalid_reply') : end(error));
    });
  }

  private launch(stderrBytes: IsolatedLaunch['stderrBytes']): RunnerProcess {
    const { command, runtimeRoot, spawn, env, budget, cwd } = this.options;
    if (this.isolation) {
      this.configDir = makeSessionDir(runtimeRoot, 'relay-review-');
      this.removeOnExit();
      return spawn(this.isolation.command, [], this.configDir, env, budget, undefined, {
        authKeys: this.isolation.authKeys, stderrBytes, stderrError: () => this.rejectReview('invalid_reply'),
      });
    }
    const [program = '', ...args] = command;
    const launchArgs = [...args, ...this.writeMcpConfig(), ...this.writeNoToolsSettings()];
    return spawn(program, launchArgs, cwd, this.writeCliBridge() ?? this.launchEnv(), budget);
  }

  /**
   * Starts the runner and opens its ACP session with the route's model config. Aborting `signal` while it starts
   * ends the runner at once (a disposable session is closed first) and the start fails: no runner outlives a start nobody
   * wants any more.
   */
  static async start(options: AcpSessionOptions, signal?: AbortSignal): Promise<AcpSession> {
    signal?.throwIfAborted();
    if (options.isolatedReview) options = { ...options, permissions: 'none' };
    const session = new AcpSession(options);
    const abort = (): void => {
      if (options.permissions === 'none') void session.shutdown();
      else session.kill();
    };
    signal?.addEventListener('abort', abort, { once: true });
    try {
      await session.open();
      signal?.throwIfAborted();
      if (session.rejection) throw new Error(session.rejection);
      if (!session.isolation) session.logStart();
    } catch (error) {
      await session.abandon();
      if (session.isolation) throw new Error(session.rejection ?? (error instanceof WireError ? error.code : 'isolation_unavailable'));
      throw error;
    } finally {
      signal?.removeEventListener('abort', abort);
    }
    return session;
  }

  private logStart(): void {
    const { options } = this;
    // Engine logs show every runner was given relay-mcp and which tools it may call (by name: never its token).
    const { caller, route } = options;
    const names = this.token === null ? null : options.tools?.server.list(this.token)?.map((tool) => tool.name).join(', ') || 'none';
    const via = options.toolBridge === 'cli' ? 'relay-tool' : 'relay-mcp';
    console.info(`relay-engine: ${caller.role} session ${caller.sessionId} started on ${route.runner} ${names === null ? `without ${via}` : `with ${via} tools: ${names}`}`);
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
    this.checkReviewTurn(opened);
    const given = this.guide === null ? text : `${this.guide}\n\n${text}`;
    this.guide = null;
    const turnId = opened ?? this.records.startTurn(source);
    if (opened !== undefined) this.records.runTurn(opened);
    const stream = this.isolation ? new IsolatedAnswer() : new TurnStream(this.records, turnId, this.now);
    // an owner's stop marks the turn terminal at once, but its usage is only known once the runner answers
    const release = holdTurnActive(this.options.conn, turnId);
    this.stream = stream;
    this.context = null;
    let end: TurnEnd = { state: 'failed', stopReason: null, usage: null };
    const promptStartedAt = this.now();
    try {
      const result = await this.peer.request('session/prompt', { sessionId: this.threadId, prompt: [{ type: 'text', text: given }] });
      end = this.answered(result, stream instanceof TurnStream ? stream.providerFailure : null);
    } catch (error) {
      end = this.failedTurn(error);
    } finally {
      try {
        if (stream instanceof IsolatedAnswer) end = await this.finishReview(stream, text, end);
        else stream.flush();
        const usage = this.records.finishTurn(turnId, end, { promptStartedAt, context: this.context });
        release();
        this.reportUsage(usage);
      } finally {
        release();
        this.stream = null;
        this.options.onIdle?.(this.options.caller.sessionId);
      }
    }
    return end;
  }

  private checkReviewTurn(opened: number | undefined): void {
    if (this.isolation) {
      if (this.rejection) throw new Error(this.rejection);
      if (this.reviewed || opened !== undefined) throw new Error('isolation_unavailable');
      this.reviewed = true;
    }
  }

  private failedTurn(error: unknown): TurnEnd {
    this.notifyAuthFailed(error);
    return this.isolation ? {
      state: 'failed', stopReason: error instanceof WireError ? error.code : 'invalid_reply', usage: null,
    } : {
      state: 'failed', stopReason: error instanceof Error ? error.message : String(error), usage: null,
      ...(isAccountError(error) ? { accountRefused: true } : {}),
    };
  }

  private async finishReview(stream: IsolatedAnswer, text: string, end: TurnEnd): Promise<TurnEnd> {
    this.kill();
    await this.exited;
    if (this.rejection) end = { state: 'failed', stopReason: this.rejection, usage: end.usage };
    return {
      ...end, ...(end.state === 'done' ? { answer: stream.answer } : {}),
      bytes: { prompt: Buffer.byteLength(text), answer: stream.bytes, stdout: this.stdoutBytes, stderr: this.stderrBytes },
    };
  }

  /**
   * How a turn whose prompt was answered with `result` ended. A runner that gave up on a provider error (`failure`) still
   * answers `end_turn`, which is a failed turn; a cancelled one was stopped, not failed.
   */
  private answered(result: unknown, failure: string | null): TurnEnd {
    const { stopReason, usage: raw } = (result ?? {}) as { stopReason?: unknown; usage?: unknown };
    if (this.isolation) return this.reviewResult(stopReason, raw);
    const reason = String(stopReason ?? 'end_turn');
    const usage = raw === undefined ? null : this.options.dialect.normalizeUsage(raw);
    if (failure === null || reason === 'cancelled') return { state: 'done', stopReason: reason, usage };
    return { state: 'failed', stopReason: failure, usage, ...(refusesAccount(failure) ? { accountRefused: true } : {}) };
  }

  private reviewResult(stopReason: unknown, raw: unknown): TurnEnd {
    const counts = acpUsage(raw);
    const usage = counts.inputTokens === null || counts.outputTokens === null ||
      Object.values(counts).some((value) => value !== null && !Number.isSafeInteger(value))
      ? null : this.options.dialect.normalizeUsage(raw);
    if (stopReason === 'end_turn') return { state: 'done', stopReason, usage };
    return { state: 'failed', stopReason: stopReason === 'cancelled' ? 'cancelled' : 'invalid_reply', usage };
  }

  /**
   * Gives `text` to the turn in flight without stopping it, when the runner offers steering; true when the runner took
   * it in. False when it cannot (no steering, no turn running, the runner answered that its turn had just ended, or
   * refused or exited): the caller then interrupts the turn instead. The reply streamed so far is cut first, as v2's
   * `AcpAdapter.steer` cuts its timeline, so the answer to the steer is a new item, read after the steer.
   */
  async steer(text: string): Promise<boolean> {
    if (!this.steerable || !(this.stream instanceof TurnStream) || this.threadId === null) return false;
    this.stream.flush();
    const params = { sessionId: this.threadId, prompt: [{ type: 'text', text }], _meta: { steering: { idleBehavior: 'promptRequired' } } };
    const answer = await this.peer.request(STEER_METHOD, params).catch(() => null);
    return (answer as { outcome?: unknown } | null)?.outcome === 'injected';
  }

  /** Writes `update` (a question, a notice) into the turn in flight as one of its items; false when no turn is running. */
  post(update: Readonly<Record<string, unknown>>): boolean {
    if (!(this.stream instanceof TurnStream)) return false;
    this.stream.update(update);
    return true;
  }

  /** Asks the runner to end the turn in flight; its `session/prompt` then answers, stopped. */
  cancel(): void {
    if (this.threadId !== null) this.peer.notify('session/cancel', { sessionId: this.threadId });
  }

  /**
   * Ends a disposable session: cancels its turn in flight, closes it on a runner that can, then stops the runner, killing
   * it outright when all that takes longer than CLOSE_GRACE_MS. Resolves once the runner is gone; asked again, it is the same end.
   */
  shutdown(): Promise<void> {
    this.closing ??= this.closeAndStop();
    return this.closing;
  }

  private async closeAndStop(): Promise<void> {
    if (this.isolation) {
      this.kill();
      return this.exited;
    }
    const force = setTimeout(this.forceKill, CLOSE_GRACE_MS);
    try {
      if (this.busy) this.cancel();
      if (this.closable && this.threadId !== null) {
        await Promise.race([this.peer.request('session/close', { sessionId: this.threadId }).catch(() => null), this.exited]);
      }
      this.kill();
      await this.exited;
      this.removeSessionFiles();
    } finally {
      clearTimeout(force);
    }
  }

  /** A step's session is single-use (`dispatchId` set): its CLI files are deleted. Lead and pairing chats have none; a remote runner's files are on the worker's computer. */
  private removeSessionFiles(): void {
    const { caller, route, cwd, spawn, homeDir } = this.options;
    if (this.isolation || caller.dispatchId === null || spawn.remote === true || this.threadId === null) return;
    cleanupSessionFiles({ runner: route.runner, externalThreadId: this.threadId, cwd }, homeDir);
  }

  /** Ends a session that failed to start. A disposable one may have opened (or copied) a conversation: it is closed, not only killed. */
  private async abandon(): Promise<void> {
    if (this.options.permissions === 'none') await this.shutdown();
    this.kill();
    await this.exited;
  }

  /** Whether the runner holds no earlier conversation of the chat: a thread opened new (none to carry on, or the runner no longer had it) and not yet kept. */
  get fresh(): boolean {
    return this.unsaved;
  }

  /** Persists the opened runner thread id (`sessions.external_thread_id`) once the turn that ran on it succeeded; nothing when it is kept already. */
  saveThread(): void {
    if (this.isolation || !this.unsaved || this.threadId === null) return;
    this.records.threadStarted(this.threadId);
    this.unsaved = false;
  }

  private async open(): Promise<void> {
    try {
      const { cwd, resume, permissions } = this.options;
      const init = (await this.peer.request('initialize', {
        protocolVersion: ACP_PROTOCOL_VERSION,
        clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false, ...(permissions === 'none' ? NO_TOOLS_CAPABILITIES : {}) },
      })) as { agentCapabilities?: { loadSession?: unknown } } | null;
      const { isolation } = this;
      if (isolation) verifyReviewAgent(init, isolation);
      const capabilities = parseAcpCapabilities(init);
      this.steerable = capabilities.steer;
      this.closable = capabilities.closeSession;
      const mcpServers = this.mcpServers(parseAcpMcpCapabilities(init));
      const { fork } = this.options;
      const opened = fork
        ? await this.forkThread(fork.from, offersFork(init), mcpServers)
        : await this.openThread(resume && init?.agentCapabilities?.loadSession === true ? resume : null, isolation ? this.configDir! : cwd, mcpServers);
      await this.configure(parseAcpOptions(opened));
    } catch (error) {
      this.notifyAuthFailed(error);
      throw error;
    }
  }

  /** Carries on conversation `resume` when the runner still has it, else opens a new one; answers what the runner said. */
  private async openThread(resume: string | null, cwd: string, mcpServers: readonly unknown[]): Promise<unknown> {
    const loaded = resume === null ? null : await this.load(resume, cwd, mcpServers);
    if (loaded) {
      this.threadId = resume;
      return loaded.answer;
    }
    const opened = await this.peer.request('session/new', { cwd, mcpServers, ...this.noToolsMeta() });
    const sessionId = (opened as { sessionId?: unknown } | null)?.sessionId;
    if (typeof sessionId !== 'string') throw new Error('the runner opened no session');
    this.threadId = sessionId;
    this.unsaved = true;
    if (!this.options.deferThreadSave) this.saveThread();
    return opened;
  }

  /** Takes a copy of conversation `from` as the session's own thread, answering what the runner said; never kept, never `session/new`. */
  private async forkThread(from: string | null, offered: boolean, mcpServers: readonly unknown[]): Promise<unknown> {
    if (!offered) throw new ForkError('unsupported');
    if (from === null) throw new ForkError('no_thread');
    const answer = await this.peer.request('session/fork', { sessionId: from, cwd: this.options.cwd, mcpServers, ...this.noToolsMeta() });
    const sessionId = (answer as { sessionId?: unknown } | null)?.sessionId;
    if (typeof sessionId !== 'string' || sessionId === from) throw new Error('the runner made no separate copy of the conversation');
    this.threadId = sessionId;
    return answer;
  }

  private noToolsMeta(): Record<string, unknown> {
    if (this.isolation) return { _meta: this.isolation.meta };
    return this.options.permissions === 'none' ? NO_TOOLS_META : {};
  }

  /** What a session allowed no tool needs of this runner; undefined for any other session. */
  private get noTools(): RunnerDialect['noTools'] {
    return this.options.permissions === 'none' ? this.options.dialect.noTools : undefined;
  }

  private launchEnv(): AcpSessionOptions['env'] {
    const { env } = this.options;
    const extra = this.noTools?.env?.({ ...process.env, ...env });
    return extra ? { ...env, ...extra } : env;
  }

  /** Tells the host's token ledger of a finished turn; a failure to is logged, never the turn's. */
  private reportUsage(usage: TurnUsage): void {
    try {
      this.options.onTurnUsage?.({ ...usage, minActiveTurnId: minActiveTurnId(this.options.conn) });
    } catch (error) {
      console.error(`relay-engine: reporting usage of turn ${usage.turnId} failed`, error);
    }
  }

  private notifyAuthFailed(error: unknown): void {
    if (this.isolation || this.authFailedReported || !isAcpAuthError(error)) return;
    this.authFailedReported = true;
    this.options.onAuthFailed?.(this.options.route.runner, error instanceof Error ? error.message : String(error));
  }

  /**
   * Puts the session on the route's model, effort and speed through the options the runner advertised, found by ACP
   * category (`resolveAcpConfigValues`): an optional setting it does not offer is left to its default, but the model
   * must be set, so a runner that advertises no model option (or nothing at all, as a bare `session/load` answer) or
   * lists models without the route's is refused rather than left on its own default. Choosing a model can change what the runner offers, so what is left is
   * resolved again against each answer that advertises options. The mode of a session allowed no tool must be set too.
   */
  private async configure(initial: readonly AcpConfigOption[]): Promise<void> {
    const { route, dialect } = this.options;
    const mode = this.noTools?.mode;
    const extra: Parameters<typeof resolveAcpConfigValues>[2] = (choice, advertised) => dialect.extraConfig?.(choice, advertised) ?? [];
    const resolve = (advertised: readonly AcpConfigOption[]) => resolveAcpConfigValues(route, advertised, extra, mode);
    let pending = resolve(initial);
    const models = initial.find((option) => option.category === 'model');
    if (!models) throw new Error(`${route.runner} offers no model option to set ${route.model} with`);
    if (!pending.some((call) => call.configId === models.id)) throw new Error(`${route.runner} does not offer the model ${route.model}`);
    const sent = new Set<string>();
    for (let call = pending[0]; call; call = pending[0]) {
      const target = call.method === 'session/set_config_option' ? { configId: call.configId } : {};
      const updated = await this.peer.request(call.method, { sessionId: this.threadId, ...target, [VALUE_KEY[call.method]]: call.value });
      sent.add(call.configId);
      const advertised = parseAcpOptions(updated);
      pending = (advertised.length > 0 ? resolve(advertised) : pending).filter((next) => !sent.has(next.configId));
    }
    const modes = initial.find((option) => option.category === 'mode');
    if (mode !== undefined && !(modes && sent.has(modes.id))) throw new Error(`${route.runner} does not offer the mode "${mode}", which keeps it from using tools`);
  }

  /** The MCP servers sent in `session/new`: relay-mcp (with the session's token) then the external ones, or none when the runner's dialect loads them from a launch file. */
  private mcpServers(caps: AcpMcpCapabilities): unknown[] {
    if (this.options.dialect.mcpConfigFile || this.options.permissions === 'none') return [];
    const { entries, skipped } = acpMcpEntries(this.options.externalMcp ?? [], caps);
    // Slug and reason only: a header or env value must never reach a log.
    for (const { slug, reason } of skipped) console.info(`relay-engine: MCP server "${slug}" not attached to ${this.options.route.runner}: ${reason}`);
    const relay = this.relayMcp();
    return [...(relay ? [{ ...relay, env: Object.entries(relay.env).map(([name, value]) => ({ name, value })) }] : []), ...entries];
  }

  /** relay-mcp as the runner starts it, or null when the session has no tools. */
  private relayMcp(): RelayMcpLaunch | null {
    const { tools } = this.options;
    if (!tools || this.token === null || this.options.toolBridge === 'cli') return null;
    const [command = '', ...args] = tools.mcpCommand;
    return {
      // One name per role: runners that cache a server's tools by name (agy) would otherwise let a worker overwrite Lead's.
      name: MCP_SERVER_NAMES[this.options.caller.role],
      command,
      args,
      env: { RELAY_TOOL_URL: tools.url, RELAY_TOOL_TOKEN: this.token },
    };
  }

  /**
   * For a dialect that loads MCP servers from a file at launch: writes it (owner-only, in a private temp directory, so
   * the token never rides argv) and returns the arguments that load it; none for any other dialect.
   */
  private writeMcpConfig(): readonly string[] {
    const { dialect, externalMcp = [] } = this.options;
    const relay = this.relayMcp();
    if (!dialect.mcpConfigFile || this.options.permissions === 'none' || (relay === null && externalMcp.length === 0)) return [];
    const { content, args } = dialect.mcpConfigFile(relay, externalMcp);
    return args(join(this.writeConfig(this.options.tools?.runtimeRoot, 'relay-mcp-', 'mcp.json', content), 'mcp.json'));
  }

  /** For a session allowed no tool, on a runner that needs settings of its own for that: writes them and returns the arguments that load them. */
  private writeNoToolsSettings(): readonly string[] {
    const settings = this.noTools?.settings;
    if (!settings) return [];
    return settings.args(this.writeConfig(this.options.runtimeRoot, 'relay-no-tools-', settings.file, settings.content));
  }

  /** Writes the session's config `file` (owner-only) in a new private directory, removed when the session ends; answers the directory. */
  private writeConfig(root: string | undefined, prefix: string, file: string, content: string): string {
    const dir = makeSessionDir(root, prefix);
    this.configDir = dir;
    this.removeOnExit();
    writeFileSync(join(dir, file), content, { mode: 0o600 });
    return dir;
  }

  /**
   * For a `cli` tool bridge: writes the `relay-tool` shim and its session file (`cli-bridge.ts`), queues the guide for the first
   * prompt, and returns the environment to start the runner with (the shim's directory on its PATH, `RELAY_TOOL_SESSION` set;
   * never the token); null for any other session.
   */
  private writeCliBridge(): Readonly<Record<string, string>> | null {
    const { tools, toolBridge } = this.options;
    if (toolBridge !== 'cli' || !tools || this.token === null) return null;
    const bridge = writeCliBridge(tools.mcpCommand, tools.url, this.token, this.options.env, undefined, tools.runtimeRoot);
    this.cliDir = bridge.dir;
    this.removeOnExit();
    this.guide = cliToolGuide(tools.server.instructions(this.token), tools.server.list(this.token) ?? []);
    return bridge.env;
  }

  /** Registers (once) the engine-exit removal of the session's credential directories: a normal exit never leaves them behind. */
  private removeOnExit(): void {
    if (this.exitHook !== null) return;
    this.exitHook = () => this.removeRuntimeDirs();
    process.once('exit', this.exitHook);
  }

  private removeRuntimeDirs(): void {
    for (const dir of [this.configDir, this.cliDir]) if (dir !== null) rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
    this.configDir = null;
    this.cliDir = null;
  }

  /** Ends what the launch held: the tool token, the MCP config file and the `relay-tool` directory. */
  private releaseLaunch(): void {
    if (this.token !== null) this.options.tools?.server.revoke(this.token);
    this.removeRuntimeDirs();
    if (this.exitHook !== null) process.off('exit', this.exitHook);
    this.exitHook = null;
    this.records.closeReview();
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
    if (this.isolation && /^(fs\/|terminal\/|session\/request_permission|tool)/u.test(method)) return this.rejectReview('tool_attempt');
    if (method !== 'session/update') return;
    this.alive();
    const update = (params as { update?: Record<string, unknown> } | null)?.update;
    if (this.isolation) return this.reviewUpdate(update);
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
      this.turnUpdate(update);
    }
  }

  private reviewUpdate(update: Record<string, unknown> | undefined): void {
    const kind = update?.sessionUpdate;
    if (!update || typeof kind !== 'string') return this.rejectReview('invalid_reply');
    if (/^(tool|terminal|fs[_/]|request_permission)/u.test(kind)) return this.rejectReview('tool_attempt');
    if (this.stream instanceof IsolatedAnswer) {
      if (kind === 'usage_update') this.context = contextOf(update, this.context);
      const failure = this.stream.update(update);
      if (failure) this.rejectReview(failure);
    }
  }

  private turnUpdate(update: Readonly<Record<string, unknown>>): void {
    // Only in a turn: a runner may replay an earlier conversation's calls while it opens.
    if (!(this.stream instanceof TurnStream)) return;
    if (String(update.sessionUpdate).startsWith('tool_call')) this.toolAttempted();
    this.stream.update(update);
  }

  private toolAttempted(): void {
    if (this.options.permissions === 'none') this.options.onToolAttempt?.();
  }

  private rejectReview(code: string): void {
    if (this.rejection) return;
    this.rejection = code;
    this.peer.close(new Error(code));
    this.forceKill();
    if (code === 'tool_attempt') this.toolAttempted();
  }

  private answer(method: string, params: unknown): unknown {
    if (this.isolation) return this.rejectReview('tool_attempt');
    this.alive();
    if (method !== 'session/request_permission') throw methodNotFound(method);
    const { options = [], toolCall } = (params ?? {}) as {
      options?: { optionId: string; kind: string }[]; toolCall?: { kind?: string };
    };
    const { permissions } = this.options;
    const readOnly = permissions === 'read-only';
    this.toolAttempted();
    if (!isAllowed(permissions, toolCall?.kind ?? '')) {
      // A rejection lets the turn carry on without the call; `cancelled` ends it.
      const reject = options.find((option) => option.kind === 'reject_once');
      return { outcome: reject ? { outcome: 'selected', optionId: reject.optionId } : { outcome: 'cancelled' } };
    }
    // A persistent grant could bypass the kind check on a later call.
    const always = readOnly ? undefined : options.find((option) => option.kind === 'allow_always');
    const chosen = always ?? options.find((option) => option.kind === 'allow_once');
    return { outcome: chosen ? { outcome: 'selected', optionId: chosen.optionId } : { outcome: 'cancelled' } };
  }

  /** A sign of life from the runner: beats the dispatch's heartbeat and renews the lease, each at most so often. */
  private alive(): void {
    this.options.onActivity?.();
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
