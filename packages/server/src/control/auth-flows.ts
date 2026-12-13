// Server-owned state machine for interactive subscription sign-in flows: at most one active flow per subscription and
// 4 host-wide, piped stdio with detached process-group teardown, strict timeouts, and redacted diagnostics.
import { launchConfigProblems, type RpcOutput, type Subscription, type SubscriptionAuthFlow, type SubscriptionAuthInteraction } from '@relay-v3/contract';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { messageOf } from '../providers/json';
import { sanitizeEnv, validateLaunch } from '../providers/launch';
import type { AcpProbe, ProviderTools } from '../providers/types';
import { CodedError } from '../ws/project-served';

const MAX_CONCURRENT_FLOWS = 4;
const INITIAL_PROMPT_TIMEOUT_MS = 15_000;
const CODE_FLOW_TTL_MS = 300_000;
const DEVICE_FLOW_TTL_MS = 900_000;
const VERIFY_TIMEOUT_MS = 30_000;
const TERMINAL_RETAIN_MS = 60_000;
const KILL_GRACE_MS = 2_000;
const MAX_CODE_LENGTH = 4_096;
const MAX_TAIL_CHARS = 1_024;

// CSI and OSC terminal escape sequences stripped from CLI output before parsing or displaying.
const ANSI_PATTERN = /\x1b(?:\[[0-9;?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\))/g;
const SECRET_PATTERNS: readonly RegExp[] = [/sk-[A-Za-z0-9_-]{10,}/g, /AIza[A-Za-z0-9_-]{10,}/g, /Bearer\s+\S+/gi];

type SignInOutput = RpcOutput<'global.subscriptions.signIn'>;

/** A detached auth CLI child process with piped stdio and a single settled exit promise. */
export interface AuthProcess {
  readonly pid: number | undefined;
  readonly stdin: NodeJS.WritableStream | null;
  readonly stdout: NodeJS.ReadableStream | null;
  readonly stderr: NodeJS.ReadableStream | null;
  readonly exited: Promise<{ readonly code: number | null; readonly signal: NodeJS.Signals | null }>;
  kill(signal?: NodeJS.Signals): void;
}

type AuthProcessSpawner = (command: string, args: readonly string[], env: Readonly<Record<string, string>>) => AuthProcess;

interface AuthDriverHooks {
  setWaiting(interaction: SubscriptionAuthInteraction, message?: string | null, ttlMs?: number): void;
  setVerifying(message?: string | null): void;
  succeed(message?: string | null): void;
  fail(message: string): void;
  commandRequired(command: string, message: string): void;
}

interface AuthDriverHandle {
  submit?(code: string): Promise<void> | void;
  cancel?(): Promise<void> | void;
  readonly process?: AuthProcess;
}

export interface AuthDriverContext {
  readonly subscription: Subscription;
  readonly methodId?: string;
  readonly env: Readonly<Record<string, string>>;
  readonly spawnAuth: AuthProcessSpawner;
  readonly runProgram: ProviderTools['run'];
  readonly probeAcp: (methodId?: string) => Promise<AcpProbe>;
  readonly signInCommand: string | null;
}

export interface AuthDriver {
  readonly key: string;
  start(ctx: AuthDriverContext, hooks: AuthDriverHooks): Promise<AuthDriverHandle>;
  logout?(ctx: AuthDriverContext): Promise<void>;
  onSecretSet?(ctx: AuthDriverContext, envKey: string, value: string): Promise<void>;
  onSecretCleared?(ctx: AuthDriverContext, envKey: string): Promise<void>;
}

interface AuthFlowLimits {
  readonly maxConcurrentFlows: number;
  readonly initialPromptTimeoutMs: number;
  readonly codeFlowTtlMs: number;
  readonly deviceFlowTtlMs: number;
  readonly verifyTimeoutMs: number;
  readonly terminalRetainMs: number;
  readonly killGraceMs: number;
}

interface AuthFlowManagerOptions extends Partial<AuthFlowLimits> {
  readonly now?: () => number;
  readonly onChange?: () => void;
  readonly drivers?: ReadonlyMap<string, AuthDriver>;
  readonly spawnAuth?: AuthProcessSpawner;
}

function resolveLimits(options: Partial<AuthFlowLimits>): AuthFlowLimits {
  return {
    maxConcurrentFlows: options.maxConcurrentFlows ?? MAX_CONCURRENT_FLOWS,
    initialPromptTimeoutMs: options.initialPromptTimeoutMs ?? INITIAL_PROMPT_TIMEOUT_MS,
    codeFlowTtlMs: options.codeFlowTtlMs ?? CODE_FLOW_TTL_MS,
    deviceFlowTtlMs: options.deviceFlowTtlMs ?? DEVICE_FLOW_TTL_MS,
    verifyTimeoutMs: options.verifyTimeoutMs ?? VERIFY_TIMEOUT_MS,
    terminalRetainMs: options.terminalRetainMs ?? TERMINAL_RETAIN_MS,
    killGraceMs: options.killGraceMs ?? KILL_GRACE_MS,
  };
}

/** Strips ANSI color/cursor escape sequences from CLI output. */
const stripAnsi = (text: string): string => text.replace(ANSI_PATTERN, '');

/** Strips ANSI, redacts known token/API-key patterns, and keeps at most the trailing `maxChars` characters. */
export function redactAuthOutput(text: string, maxChars = MAX_TAIL_CHARS): string {
  let clean = stripAnsi(text);
  for (const pattern of SECRET_PATTERNS) clean = clean.replace(pattern, '[REDACTED]');
  return clean.length > maxChars ? clean.slice(-maxChars) : clean;
}

/** Whether `command` is a plain program and arguments with no shell syntax. */
function safeAuthCommand(command: string): boolean {
  const [program = '', ...args] = command.trim().split(/\s+/);
  return launchConfigProblems({ command: program, args, env: {} }).length === 0;
}

/** Spawns an auth CLI in a fresh temp folder, detached so its whole process group can be torn down cleanly. */
function spawnAuthProcess(command: string, args: readonly string[], env: Readonly<Record<string, string>>): AuthProcess {
  validateLaunch({ command, args, env });
  const cwd = mkdtempSync(join(tmpdir(), 'relay-auth-'));
  let cleaned = false;
  const cleanup = (): void => {
    if (cleaned) return;
    cleaned = true;
    rmSync(cwd, { recursive: true, force: true });
  };
  const child = spawn(command, [...args], {
    cwd,
    shell: false,
    detached: true,
    stdio: ['pipe', 'pipe', 'pipe'],
    env: sanitizeEnv(process.env, env),
  });
  // Prevent unhandled EPIPE errors from crashing relay-server if the auth CLI closes stdin before submit() writes.
  child.stdin?.on('error', () => undefined);
  let hasExited = false;
  const exited = new Promise<{ readonly code: number | null; readonly signal: NodeJS.Signals | null }>((resolve) => {
    const finish = (code: number | null, signal: NodeJS.Signals | null): void => {
      if (hasExited) return;
      hasExited = true;
      cleanup();
      resolve({ code, signal });
    };
    child.once('close', finish);
    child.once('error', () => finish(null, null));
  });
  return {
    pid: child.pid,
    stdin: child.stdin,
    stdout: child.stdout,
    stderr: child.stderr,
    exited,
    kill: (signal = 'SIGTERM') => {
      if (hasExited) return;
      try {
        if (child.pid !== undefined) process.kill(-child.pid, signal);
        else child.kill(signal);
      } catch {
        // ESRCH when the process group already exited
      }
    },
  };
}

/** Writes one line to an auth CLI's stdin and awaits callback/error settlement so async EPIPE fails immediately. */
function writeStdinLine(stdin: NodeJS.WritableStream, line: string): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    let settled = false;
    const onError = (error: Error): void => done(error);
    const done = (error?: Error | null): void => {
      if (settled) return;
      settled = true;
      if (!error) stdin.off('error', onError);
      if (error) reject(error);
      else resolve();
    };
    stdin.once('error', onError);
    try {
      stdin.write(`${line}\n`, done);
    } catch (error) {
      done(error instanceof Error ? error : new Error(String(error)));
    }
  });
}

/** Sends SIGTERM to a detached auth process group, escalating to SIGKILL after `graceMs`. */
export async function killAuthProcess(proc: AuthProcess, graceMs = KILL_GRACE_MS): Promise<void> {
  proc.kill('SIGTERM');
  const timer = setTimeout(() => proc.kill('SIGKILL'), graceMs);
  timer.unref();
  try {
    await proc.exited;
  } finally {
    clearTimeout(timer);
  }
}

/** Fallback driver for ACP tools without a dedicated CLI auth driver: tries ACP auth, else returns a safe command. */
const acpAuthDriver: AuthDriver = {
  key: 'acp',
  async start(ctx, hooks) {
    const { subscription, methodId, signInCommand } = ctx;
    const methods = subscription.auth.authMethods;
    const method = methodId ?? (methods.length === 1 ? methods[0]!.id : undefined);
    let failure: string | null = null;
    if (method !== undefined) {
      try {
        const probe = await ctx.probeAcp(method);
        if (probe.signedIn) {
          hooks.succeed(`${subscription.label} is signed in.`);
          return {};
        }
        failure = `${subscription.label} is still not signed in.`;
      } catch (error) {
        failure = `Signing in failed: ${redactAuthOutput(messageOf(error))}`;
      }
    }
    if (signInCommand !== null && safeAuthCommand(signInCommand)) {
      hooks.commandRequired(signInCommand, `Run ${signInCommand} in a terminal on this host, then probe ${subscription.label} again.`);
      return {};
    }
    hooks.fail(failure ?? `${subscription.label} gives no way to sign in from Relay.`);
    return {};
  },
};

interface FlowEntry {
  readonly id: string;
  flow: SubscriptionAuthFlow;
  handle: AuthDriverHandle | null;
  teardown: Promise<void> | null;
  active: boolean;
  commandRequired: boolean;
  timer: ReturnType<typeof setTimeout> | null;
  resolveFirst: (() => void) | null;
  readonly firstReady: Promise<void>;
  resolveTerminal: (() => void) | null;
  readonly terminalReady: Promise<void>;
}

const isTerminalPhase = (phase: SubscriptionAuthFlow['phase']): boolean => phase === 'succeeded' || phase === 'failed' || phase === 'cancelled';

function outputOf(entry: FlowEntry): SignInOutput {
  const { flow } = entry;
  if (entry.commandRequired && flow.interaction?.kind === 'command') {
    return { status: 'command_required', flow, command: flow.interaction.command, message: flow.message ?? flow.interaction.prompt };
  }
  const statusMap: Readonly<Record<SubscriptionAuthFlow['phase'], SignInOutput['status']>> = {
    starting: 'waiting',
    waiting: 'waiting',
    verifying: 'verifying',
    succeeded: 'signed_in',
    failed: 'failed',
    cancelled: 'cancelled',
  };
  return { status: statusMap[flow.phase], flow, command: null, message: flow.message ?? '' };
}

function cleanAuthCode(rawCode: string): string {
  if (rawCode.length > MAX_CODE_LENGTH || rawCode.includes('\0')) {
    throw new CodedError('invalid', 'Authorization code must be 1 to 4096 characters without NUL bytes');
  }
  const cleaned = rawCode.replace(/[\r\n]+/g, '').trim();
  if (cleaned.length === 0) throw new CodedError('invalid', 'Authorization code cannot be empty');
  return cleaned;
}

/** Manages in-memory interactive sign-in flows across all subscriptions with bounded concurrency and clean teardown. */
export class AuthFlowManager {
  private readonly flows = new Map<string, FlowEntry>();
  private readonly serializing = new Map<string, Promise<void>>();
  private readonly now: () => number;
  private readonly onChange: () => void;
  private readonly drivers: ReadonlyMap<string, AuthDriver>;
  private readonly spawnAuth: AuthProcessSpawner;
  private readonly limits: AuthFlowLimits;

  constructor(options: AuthFlowManagerOptions = {}) {
    this.now = options.now ?? Date.now;
    this.onChange = options.onChange ?? (() => undefined);
    this.drivers = options.drivers ?? new Map();
    this.spawnAuth = options.spawnAuth ?? spawnAuthProcess;
    this.limits = resolveLimits(options);
  }

  get(subscriptionId: string): SubscriptionAuthFlow | null {
    return this.flows.get(subscriptionId)?.flow ?? null;
  }

  driverFor(providerKey: string): AuthDriver {
    return this.drivers.get(providerKey) ?? acpAuthDriver;
  }

  /** Runs a provider's logout hook when defined. */
  async logout(ctx: Omit<AuthDriverContext, 'spawnAuth'>): Promise<void> {
    await this.driverFor(ctx.subscription.providerKey).logout?.({ ...ctx, spawnAuth: this.spawnAuth });
  }

  /** Runs a provider's post-secret-save hook (e.g. Codex `login --with-api-key`) when defined. */
  async onSecretSet(ctx: Omit<AuthDriverContext, 'spawnAuth'>, envKey: string, value: string): Promise<void> {
    await this.driverFor(ctx.subscription.providerKey).onSecretSet?.({ ...ctx, spawnAuth: this.spawnAuth }, envKey, value);
  }

  /** Runs a provider's post-secret-clear hook (e.g. Codex `logout`) when defined. */
  async onSecretCleared(ctx: Omit<AuthDriverContext, 'spawnAuth'>, envKey: string): Promise<void> {
    await this.driverFor(ctx.subscription.providerKey).onSecretCleared?.({ ...ctx, spawnAuth: this.spawnAuth }, envKey);
  }

  /** Starts a new interactive sign-in flow for `ctx.subscription`, replacing any prior active flow for that subscription. */
  start(ctx: Omit<AuthDriverContext, 'spawnAuth'>): Promise<SignInOutput> {
    return this.serialized(ctx.subscription.id, () => this.startNow(ctx));
  }

  /** Submits a one-time code or callback URL to a flow waiting for `browser_code` and awaits verification. */
  async submit(subscriptionId: string, rawCode: string): Promise<SignInOutput> {
    const cleaned = cleanAuthCode(rawCode);
    const entry = this.flows.get(subscriptionId);
    if (!entry || !entry.active || entry.flow.phase !== 'waiting' || entry.flow.interaction?.kind !== 'browser_code') {
      throw new CodedError('conflict', 'No sign-in flow is waiting for a code');
    }
    this.transitionToVerifying(entry, 'Verifying sign-in…');
    try {
      await this.deliverCode(entry, cleaned);
    } catch (error) {
      this.finish(entry, 'failed', `Submitting code failed: ${redactAuthOutput(messageOf(error))}`);
      await this.teardownEntry(entry);
    }
    await entry.terminalReady;
    return outputOf(entry);
  }

  /** Cancels any active flow for `subscriptionId` and tears down its process group; idempotent when idle. */
  cancel(subscriptionId: string): Promise<SignInOutput> {
    return this.serialized(subscriptionId, async () => {
      const entry = this.flows.get(subscriptionId);
      if (!entry || !entry.active) {
        return { status: 'cancelled', flow: entry?.flow ?? null, command: null, message: 'No active sign-in flow.' };
      }
      await this.cancelEntry(entry, 'Sign-in cancelled.');
      return outputOf(entry);
    });
  }

  /** Cancels every active flow and clears all timers during server shutdown. */
  async close(): Promise<void> {
    const entries = [...this.flows.values()];
    await Promise.allSettled(
      entries.map(async (entry) => {
        this.clearTimer(entry);
        if (entry.active) await this.cancelEntry(entry, 'Server shutting down.');
        else await this.teardownEntry(entry);
      }),
    );
    for (const entry of entries) this.clearTimer(entry);
    this.flows.clear();
  }

  private async startNow(ctx: Omit<AuthDriverContext, 'spawnAuth'>): Promise<SignInOutput> {
    const id = ctx.subscription.id;
    const existing = this.flows.get(id);
    if (existing?.active) await this.cancelEntry(existing, 'Replaced by a new sign-in attempt.');
    else if (existing) {
      this.clearTimer(existing);
      await this.teardownEntry(existing);
    }

    const otherActive = [...this.flows.values()].filter((entry) => entry.id !== id && entry.active).length;
    if (otherActive >= this.limits.maxConcurrentFlows) {
      throw new CodedError('conflict', 'Too many sign-in flows running at once; cancel one and try again');
    }

    const entry = this.createEntry(id, ctx.methodId ?? 'default');
    this.flows.set(id, entry);
    this.armTimer(entry, this.limits.initialPromptTimeoutMs, () => {
      void this.timeoutEntry(entry, 'Sign-in timed out waiting for the provider to respond.');
    });
    this.onChange();

    const driver = this.driverFor(ctx.subscription.providerKey);
    const hooks = this.hooksFor(entry);
    const fullCtx: AuthDriverContext = { ...ctx, spawnAuth: this.spawnAuth };
    void Promise.resolve()
      .then(() => driver.start(fullCtx, hooks))
      .then((handle) => this.attachHandle(entry, handle))
      .catch((error: unknown) => {
        if (entry.active) this.finish(entry, 'failed', `Sign-in failed: ${redactAuthOutput(messageOf(error))}`);
      });

    await entry.firstReady;
    return outputOf(entry);
  }

  private createEntry(id: string, methodId: string): FlowEntry {
    const startedAt = this.now();
    let resolveFirst: (() => void) | null = null;
    const firstReady = new Promise<void>((resolve) => {
      resolveFirst = resolve;
    });
    let resolveTerminal: (() => void) | null = null;
    const terminalReady = new Promise<void>((resolve) => {
      resolveTerminal = resolve;
    });
    return {
      id,
      flow: { phase: 'starting', methodId, interaction: null, message: null, startedAt, expiresAt: startedAt + this.limits.initialPromptTimeoutMs },
      handle: null,
      teardown: null,
      active: true,
      commandRequired: false,
      timer: null,
      resolveFirst,
      firstReady,
      resolveTerminal,
      terminalReady,
    };
  }

  private hooksFor(entry: FlowEntry): AuthDriverHooks {
    return {
      setWaiting: (interaction, message = null, ttlMs) => {
        if (!entry.active) return;
        const ttl = ttlMs ?? (interaction.kind === 'device_code' ? this.limits.deviceFlowTtlMs : this.limits.codeFlowTtlMs);
        entry.commandRequired = interaction.kind === 'command';
        entry.flow = { ...entry.flow, phase: 'waiting', interaction, message, expiresAt: this.now() + ttl };
        this.armTimer(entry, ttl, () => void this.timeoutEntry(entry, 'Sign-in flow expired; start again.'));
        this.releaseFirst(entry);
        this.onChange();
      },
      setVerifying: (message = 'Verifying sign-in…') => {
        if (entry.active) this.transitionToVerifying(entry, message);
      },
      succeed: (message = null) => {
        if (entry.active) this.finish(entry, 'succeeded', message);
      },
      fail: (message) => {
        if (entry.active) this.finish(entry, 'failed', redactAuthOutput(message));
      },
      commandRequired: (command, message) => {
        if (!entry.active) return;
        // Static command fallback holds no running child process, so it does not consume a concurrent flow slot.
        entry.active = false;
        entry.commandRequired = true;
        entry.flow = {
          ...entry.flow,
          phase: 'waiting',
          interaction: { kind: 'command', command, prompt: message },
          message,
          expiresAt: this.now() + this.limits.codeFlowTtlMs,
        };
        this.armTimer(entry, this.limits.codeFlowTtlMs, () => {
          if (this.flows.get(entry.id) === entry) {
            this.flows.delete(entry.id);
            this.onChange();
          }
        });
        this.releaseFirst(entry);
        this.releaseTerminal(entry);
        this.onChange();
        void this.teardownEntry(entry);
      },
    };
  }

  private attachHandle(entry: FlowEntry, handle: AuthDriverHandle): void {
    entry.handle = handle;
    if (!entry.active) void this.teardownEntry(entry, entry.flow.phase !== 'succeeded');
  }

  private transitionToVerifying(entry: FlowEntry, message: string | null): void {
    entry.flow = { ...entry.flow, phase: 'verifying', message, expiresAt: this.now() + this.limits.verifyTimeoutMs };
    this.armTimer(entry, this.limits.verifyTimeoutMs, () => void this.timeoutEntry(entry, 'Sign-in verification timed out.'));
    this.releaseFirst(entry);
    this.onChange();
  }

  private async deliverCode(entry: FlowEntry, cleaned: string): Promise<void> {
    if (entry.handle?.submit) {
      await entry.handle.submit(cleaned);
      return;
    }
    const stdin = entry.handle?.process?.stdin;
    if (!stdin) throw new Error('Active sign-in process cannot accept input');
    await writeStdinLine(stdin, cleaned);
  }

  private finish(entry: FlowEntry, phase: 'succeeded' | 'failed' | 'cancelled', message: string | null): void {
    if (!entry.active && isTerminalPhase(entry.flow.phase)) return;
    entry.active = false;
    entry.flow = { ...entry.flow, phase, interaction: null, message, expiresAt: this.now() + this.limits.terminalRetainMs };
    this.armTimer(entry, this.limits.terminalRetainMs, () => {
      if (this.flows.get(entry.id) === entry) {
        this.flows.delete(entry.id);
        this.onChange();
      }
    });
    this.releaseFirst(entry);
    this.releaseTerminal(entry);
    this.onChange();
    void this.teardownEntry(entry, phase !== 'succeeded');
  }

  private async cancelEntry(entry: FlowEntry, message: string): Promise<void> {
    this.finish(entry, 'cancelled', message);
    await this.teardownEntry(entry);
  }

  private async timeoutEntry(entry: FlowEntry, message: string): Promise<void> {
    if (!entry.active) return;
    this.finish(entry, 'failed', message);
    await this.teardownEntry(entry);
  }

  /** Idempotently detaches and tears down any driver handle/process still attached to `entry`. */
  private teardownEntry(entry: FlowEntry, invokeCancel = true): Promise<void> {
    if (entry.teardown) return entry.teardown;
    const handle = entry.handle;
    if (!handle) return Promise.resolve();
    entry.handle = null;
    entry.teardown = this.teardownHandle(handle, invokeCancel);
    return entry.teardown;
  }

  private async teardownHandle(handle: AuthDriverHandle, invokeCancel: boolean): Promise<void> {
    const tasks: Promise<unknown>[] = [];
    if (invokeCancel && handle.cancel) tasks.push(Promise.resolve().then(() => handle.cancel!()));
    if (handle.process) tasks.push(killAuthProcess(handle.process, this.limits.killGraceMs));
    await Promise.allSettled(tasks);
  }

  private armTimer(entry: FlowEntry, ms: number, callback: () => void): void {
    this.clearTimer(entry);
    entry.timer = setTimeout(callback, ms);
    entry.timer.unref();
  }

  private clearTimer(entry: FlowEntry): void {
    if (entry.timer === null) return;
    clearTimeout(entry.timer);
    entry.timer = null;
  }

  private releaseFirst(entry: FlowEntry): void {
    entry.resolveFirst?.();
    entry.resolveFirst = null;
  }

  private releaseTerminal(entry: FlowEntry): void {
    entry.resolveTerminal?.();
    entry.resolveTerminal = null;
  }

  /** Serializes start/cancel mutations for one subscription so replacements never interleave. */
  private serialized<T>(id: string, work: () => Promise<T>): Promise<T> {
    const prior = this.serializing.get(id);
    const run = (async () => {
      await prior;
      return work();
    })();
    const settled = run.then(
      () => undefined,
      () => undefined,
    ).finally(() => {
      if (this.serializing.get(id) === settled) this.serializing.delete(id);
    });
    this.serializing.set(id, settled);
    return run;
  }
}
