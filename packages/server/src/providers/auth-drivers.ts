// Built-in piped-stdio CLI auth drivers for Claude, Antigravity, and Codex (zero PTY): parses native headless login
// output, enforces provider OAuth URL allowlists, strips ANSI, redacts secrets, and syncs Codex API-key credentials.
import { isAllowedAuthUrl, type Subscription, type SubscriptionAuthInteraction } from '@relay-v3/contract';
import type { DetachedProcess } from './detached';
import { asObject, messageOf } from './json';
import { findBinaryOnPath } from './launch';
import type { AcpProbe, ProviderTools } from './types';

const MAX_TAIL_CHARS = 1_024;
const MAX_OUTPUT_BUFFER = 16_384;
const MAX_LINE_BUFFER = 8_192;
const STATUS_TIMEOUT_MS = 10_000;
const LOGOUT_TIMEOUT_MS = 15_000;
const SECRET_SYNC_TIMEOUT_MS = 15_000;
const DEVICE_CODE_TTL_MS = 900_000;

// CSI and OSC terminal escape sequences stripped from CLI output before parsing or displaying.
const ANSI_PATTERN = /\x1b(?:\[[0-9;?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\))/g;
const SECRET_PATTERNS: readonly RegExp[] = [/sk-[A-Za-z0-9_-]{10,}/g, /AIza[A-Za-z0-9_-]{10,}/g, /Bearer\s+\S+/gi];
const URL_PATTERN = /https?:\/\/[^\s"'<>]+/gi;
const TRAILING_PUNCTUATION = /[.,;)\]]+$/;
const DEVICE_CODE_PATTERN = /\b([A-Z0-9]{4,5}-[A-Z0-9]{4,5})\b/;
const CODEX_DEVICE_DISABLED_PATTERN = /\b(?:403|404)\b|device[\s_-]*code.*not\s+enabled|device\s+auth.*disabled/i;
const SUBSCRIPTION_REQUIRED_PATTERN = /SUBSCRIPTION_REQUIRED/i;
const ALREADY_LOGGED_OUT_PATTERN = /not\s+logged\s+in|already\s+logged\s+out|no\s+active\s+session/i;

const AGY_NO_SUBSCRIPTION_MESSAGE = 'Google account signed in, but no active Antigravity subscription was found.';
const CODEX_DEVICE_DISABLED_MESSAGE =
  'Device code login is disabled for this ChatGPT account. Enable "Device code login for Codex" in ChatGPT Security Settings';

const CLAUDE_METHOD_FLAGS: Readonly<Record<string, string>> = {
  claudeai: '--claudeai',
  console: '--console',
  sso: '--sso',
};

export type AuthProcess = DetachedProcess;

export type AuthProcessSpawner = (command: string, args: readonly string[], env: Readonly<Record<string, string>>) => AuthProcess;

export interface AuthDriverHooks {
  setWaiting(interaction: SubscriptionAuthInteraction, message?: string | null, ttlMs?: number): void;
  setVerifying(message?: string | null): void;
  succeed(message?: string | null): void;
  fail(message: string): void;
  commandRequired(command: string, message: string): void;
}

export interface AuthDriverHandle {
  submit?(code: string): Promise<void> | void;
  cancel?(): Promise<void> | void;
  readonly process?: AuthProcess;
}

/** What a driver reads of the account it signs in; a remote worker's tool is one too. */
type AuthSubject = Pick<Subscription, 'id' | 'label' | 'providerKey' | 'launch'> & { readonly auth: Pick<Subscription['auth'], 'authMethods'> };

export interface AuthDriverContext {
  readonly subscription: AuthSubject;
  readonly methodId?: string;
  readonly env: Readonly<Record<string, string>>;
  readonly spawnAuth: AuthProcessSpawner;
  readonly runProgram: ProviderTools['run'];
  readonly probeAcp: (methodId?: string) => Promise<AcpProbe>;
  readonly signInCommand: string | null;
  /** False where an API key cannot be given instead, so a failure does not suggest one. */
  readonly acceptsApiKey?: boolean;
}

export interface AuthDriver {
  readonly key: string;
  /** False when this driver cannot run for `ctx` (its CLI is missing), so the generic ACP sign-in is used instead. */
  usable?(ctx: AuthDriverContext): boolean;
  start(ctx: AuthDriverContext, hooks: AuthDriverHooks): Promise<AuthDriverHandle>;
  logout?(ctx: AuthDriverContext): Promise<void>;
  onSecretSet?(ctx: AuthDriverContext, envKey: string, value: string): Promise<void>;
  onSecretCleared?(ctx: AuthDriverContext, envKey: string): Promise<void>;
}

/** Strips ANSI color/cursor escape sequences from CLI output. */
const stripAnsi = (text: string): string => text.replace(ANSI_PATTERN, '');

/** Strips ANSI, redacts known token/API-key patterns and literal submitted secrets, and keeps at most `maxChars`. */
export function redactAuthOutput(text: string, maxChars = MAX_TAIL_CHARS, extraSecrets: readonly string[] = []): string {
  let clean = stripAnsi(text);
  for (const secret of extraSecrets) {
    if (secret.length > 0) clean = clean.replaceAll(secret, '[REDACTED]');
  }
  for (const pattern of SECRET_PATTERNS) clean = clean.replace(pattern, '[REDACTED]');
  return clean.length > maxChars ? clean.slice(-maxChars) : clean;
}

/** Writes one line to an auth CLI's stdin and awaits callback/error settlement so async EPIPE fails immediately. */
export function writeStdinLine(stdin: NodeJS.WritableStream, line: string): Promise<void> {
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

function extractUrls(line: string): string[] {
  const matches = line.match(URL_PATTERN);
  if (!matches) return [];
  return matches.map((raw) => raw.replace(TRAILING_PUNCTUATION, ''));
}

function extractDeviceCode(line: string): string | null {
  // Remove URLs first so hyphenated path segments never false-match a user code.
  const withoutUrls = line.replace(URL_PATTERN, ' ');
  const match = DEVICE_CODE_PATTERN.exec(withoutUrls);
  return match ? match[1]! : null;
}

/** Reads ANSI-stripped lines from both stdout and stderr with a bounded tail buffer for redacted error reporting. */
function watchProcessOutput(proc: AuthProcess, onLine: (line: string) => void): { readonly tail: () => string } {
  let output = '';
  const appendOutput = (clean: string): void => {
    output += clean;
    if (output.length > MAX_OUTPUT_BUFFER) output = output.slice(-MAX_OUTPUT_BUFFER);
  };
  const attach = (stream: NodeJS.ReadableStream | null): void => {
    if (!stream) return;
    let pending = '';
    stream.on('data', (chunk: Buffer | string) => {
      const clean = stripAnsi(typeof chunk === 'string' ? chunk : chunk.toString('utf8'));
      appendOutput(clean);
      pending += clean;
      const lines = pending.split(/\r?\n/);
      pending = lines.pop() ?? '';
      if (pending.length > MAX_LINE_BUFFER) pending = pending.slice(-MAX_LINE_BUFFER);
      for (const line of lines) onLine(line);
    });
    stream.on('end', () => {
      if (pending.length > 0) {
        onLine(pending);
        pending = '';
      }
    });
    stream.on('error', () => undefined);
  };
  attach(proc.stdout);
  attach(proc.stderr);
  return { tail: () => output.trim() };
}

/** Runs a best-effort CLI logout command, ignoring "already logged out" exits. */
async function runBestEffortLogout(ctx: AuthDriverContext, command: string, args: readonly string[]): Promise<void> {
  const result = await ctx.runProgram(command, args, LOGOUT_TIMEOUT_MS, ctx.env);
  if (result.code === 0) return;
  const combined = `${result.stdout}\n${result.stderr ?? ''}`;
  if (ALREADY_LOGGED_OUT_PATTERN.test(stripAnsi(combined))) return;
  const detail = redactAuthOutput(combined).trim();
  throw new Error(detail ? `${command} logout failed: ${detail}` : `${command} logout exited with code ${result.code ?? 'unknown'}`);
}

const nonEmptyText = (value: unknown): string | null => (typeof value === 'string' && value.trim() !== '' ? value.trim() : null);

/** Best-effort `claude auth status` JSON reader used to enrich the post-login confirmation message. */
async function readClaudeAuthStatus(ctx: AuthDriverContext): Promise<string | null> {
  try {
    const result = await ctx.runProgram('claude', ['auth', 'status'], STATUS_TIMEOUT_MS, ctx.env);
    if (result.code !== 0) return null;
    const parsed = asObject(JSON.parse(result.stdout));
    if (!parsed || parsed['loggedIn'] !== true) return null;
    const email = nonEmptyText(parsed['email']);
    const plan = nonEmptyText(parsed['subscriptionType']);
    return email && plan ? `${email} (${plan})` : (email ?? plan);
  } catch {
    return null;
  }
}

async function runVerification(
  providerName: string,
  hooks: AuthDriverHooks,
  isStopped: () => boolean,
  markStopped: () => void,
  secrets: readonly string[],
  verify: () => Promise<{ readonly ok: boolean; readonly message: string }>,
): Promise<void> {
  hooks.setVerifying(`Verifying ${providerName} sign-in…`);
  try {
    const outcome = await verify();
    if (isStopped()) return;
    markStopped();
    if (outcome.ok) hooks.succeed(outcome.message);
    else hooks.fail(redactAuthOutput(outcome.message, MAX_TAIL_CHARS, secrets));
  } catch (error) {
    if (isStopped()) return;
    markStopped();
    hooks.fail(`Verifying ${providerName} sign-in failed: ${redactAuthOutput(messageOf(error), MAX_TAIL_CHARS, secrets)}`);
  }
}

interface BrowserCodeConfig {
  readonly providerKey: 'claude' | 'agy';
  readonly providerName: string;
  readonly command: string;
  readonly args: readonly string[];
  readonly prompt: string;
  readonly inputLabel: string;
  readonly waitingMessage: string;
  readonly onExitFailure?: (rawTail: string) => string | null;
  readonly verify: (ctx: AuthDriverContext, secrets: readonly string[]) => Promise<{ readonly ok: boolean; readonly message: string }>;
}

/** Shared piped-stdio `browser_code` driver loop used by Claude and Antigravity. */
function startBrowserCodeFlow(ctx: AuthDriverContext, hooks: AuthDriverHooks, config: BrowserCodeConfig): AuthDriverHandle {
  const proc = ctx.spawnAuth(config.command, config.args, { ...ctx.env, BROWSER: 'true', NO_COLOR: '1' });
  const secrets: string[] = [];
  let waiting = false;
  let stopped = false;

  const watcher = watchProcessOutput(proc, (line) => {
    if (stopped || waiting) return;
    for (const url of extractUrls(line)) {
      if (!isAllowedAuthUrl(config.providerKey, url)) {
        stopped = true;
        hooks.fail(`Refused untrusted sign-in URL from ${config.providerName} CLI.`);
        return;
      }
      waiting = true;
      hooks.setWaiting(
        { kind: 'browser_code', url, prompt: config.prompt, inputLabel: config.inputLabel, secretInput: true },
        config.waitingMessage,
      );
      return;
    }
  });

  void proc.exited.then(async ({ code }) => {
    if (stopped) return;
    if (code !== 0) {
      stopped = true;
      const rawTail = watcher.tail();
      const mapped = config.onExitFailure?.(rawTail);
      const detail = mapped ?? redactAuthOutput(rawTail, MAX_TAIL_CHARS, secrets).trim();
      hooks.fail(mapped ?? (detail ? `${config.providerName} sign-in failed: ${detail}` : `${config.providerName} sign-in exited with code ${code ?? 'unknown'}.`));
      return;
    }
    await runVerification(config.providerName, hooks, () => stopped, () => (stopped = true), secrets, () => config.verify(ctx, secrets));
  });

  return {
    process: proc,
    submit: async (code) => {
      secrets.push(code);
      if (!proc.stdin) throw new Error(`${config.providerName} sign-in process cannot accept input`);
      await writeStdinLine(proc.stdin, code);
    },
    cancel: () => {
      stopped = true;
    },
  };
}

/** Piped-stdio auth driver for Claude Code (`claude auth login --claudeai|--console|--sso` with `BROWSER=true`). */
export class ClaudeAuthDriver implements AuthDriver {
  readonly key = 'claude';

  async start(ctx: AuthDriverContext, hooks: AuthDriverHooks): Promise<AuthDriverHandle> {
    const methodId = ctx.methodId ?? 'claudeai';
    const flag = Object.hasOwn(CLAUDE_METHOD_FLAGS, methodId) ? CLAUDE_METHOD_FLAGS[methodId] : undefined;
    if (!flag) {
      hooks.fail(`Unsupported Claude sign-in method: ${methodId}`);
      return {};
    }
    return startBrowserCodeFlow(ctx, hooks, {
      providerKey: 'claude',
      providerName: 'Claude',
      command: 'claude',
      args: ['auth', 'login', flag],
      prompt: 'Open the sign-in page, finish signing in, then paste the one-time code below.',
      inputLabel: 'One-time code',
      waitingMessage: 'Waiting for one-time code from Claude.',
      verify: async (driverCtx) => {
        const accountLabel = await readClaudeAuthStatus(driverCtx);
        const probe = await driverCtx.probeAcp();
        if (!probe.signedIn) return { ok: false, message: `${driverCtx.subscription.label} completed login, but is still not signed in.` };
        return {
          ok: true,
          message: accountLabel ? `Signed in to ${driverCtx.subscription.label} (${accountLabel}).` : `${driverCtx.subscription.label} is signed in.`,
        };
      },
    });
  }

  async logout(ctx: AuthDriverContext): Promise<void> {
    await runBestEffortLogout(ctx, 'claude', ['auth', 'logout']);
  }
}

/** Piped-stdio auth driver for Antigravity (`agy acp --login` with Google OAuth code/callback paste). */
export class AgyAuthDriver implements AuthDriver {
  readonly key = 'agy';

  async start(ctx: AuthDriverContext, hooks: AuthDriverHooks): Promise<AuthDriverHandle> {
    const methodId = ctx.methodId ?? 'google';
    if (methodId !== 'google') {
      hooks.fail(`Unsupported Antigravity sign-in method: ${methodId}`);
      return {};
    }
    const command = ctx.subscription.launch.command || 'agy';
    return startBrowserCodeFlow(ctx, hooks, {
      providerKey: 'agy',
      providerName: 'Antigravity',
      command,
      args: ['acp', '--login'],
      prompt: 'Sign in with Google, then paste the authorization code or full callback URL below.',
      inputLabel: 'Authorization code or callback URL',
      waitingMessage: 'Waiting for Google authorization code.',
      onExitFailure: (rawTail) => (SUBSCRIPTION_REQUIRED_PATTERN.test(rawTail) ? AGY_NO_SUBSCRIPTION_MESSAGE : null),
      verify: async (driverCtx) => {
        try {
          const probe = await driverCtx.probeAcp();
          if (probe.signedIn && !SUBSCRIPTION_REQUIRED_PATTERN.test(probe.transcript ?? '')) {
            return { ok: true, message: `${driverCtx.subscription.label} is signed in.` };
          }
          return { ok: false, message: AGY_NO_SUBSCRIPTION_MESSAGE };
        } catch (error) {
          if (SUBSCRIPTION_REQUIRED_PATTERN.test(messageOf(error))) {
            return { ok: false, message: AGY_NO_SUBSCRIPTION_MESSAGE };
          }
          throw error;
        }
      },
    });
  }

  async logout(ctx: AuthDriverContext): Promise<void> {
    const command = ctx.subscription.launch.command || 'agy';
    try {
      await runBestEffortLogout(ctx, command, ['logout']);
    } catch (error) {
      // Headless Linux cannot reach a keyring (org.freedesktop.secrets), so `agy logout` exits non-zero yet the tool may be signed out.
      const probe = await ctx.probeAcp().catch(() => null);
      if (probe?.signedIn !== false) throw error;
    }
  }
}

/** Piped-stdio auth driver for Codex (`codex login --device-auth`, `--with-api-key` secret sync, and `codex logout`). */
export class CodexAuthDriver implements AuthDriver {
  readonly key = 'codex';

  constructor(private readonly now: () => number = Date.now) {}

  async start(ctx: AuthDriverContext, hooks: AuthDriverHooks): Promise<AuthDriverHandle> {
    const methodId = ctx.methodId ?? 'device';
    if (methodId !== 'device') {
      hooks.fail(`Unsupported Codex sign-in method: ${methodId}`);
      return {};
    }
    const proc = ctx.spawnAuth('codex', ['login', '--device-auth'], { ...ctx.env, NO_COLOR: '1' });
    let foundUrl: string | null = null;
    let foundCode: string | null = null;
    let waiting = false;
    let stopped = false;

    const watcher = watchProcessOutput(proc, (line) => {
      if (stopped || waiting) return;
      for (const url of extractUrls(line)) {
        if (!isAllowedAuthUrl('codex', url)) {
          stopped = true;
          hooks.fail('Refused untrusted sign-in URL from Codex CLI.');
          return;
        }
        foundUrl ??= url;
      }
      foundCode ??= extractDeviceCode(line);
      if (foundUrl !== null && foundCode !== null) {
        waiting = true;
        hooks.setWaiting(
          {
            kind: 'device_code',
            url: foundUrl,
            code: foundCode,
            prompt: 'Open the verification link and enter this one-time code. If ChatGPT asks, enable device code sign-in in ChatGPT Settings → Security first.',
            expiresAt: this.now() + DEVICE_CODE_TTL_MS,
          },
          'Waiting for ChatGPT device code approval.',
          DEVICE_CODE_TTL_MS,
        );
      }
    });

    void proc.exited.then(async ({ code }) => {
      if (stopped) return;
      if (code !== 0) {
        stopped = true;
        const rawTail = watcher.tail();
        if (CODEX_DEVICE_DISABLED_PATTERN.test(rawTail)) {
          hooks.fail(`${CODEX_DEVICE_DISABLED_MESSAGE}${ctx.acceptsApiKey === false ? '' : ', or sign in with an OpenAI API Key instead'}.`);
          return;
        }
        const detail = redactAuthOutput(rawTail).trim();
        hooks.fail(detail ? `Codex sign-in failed: ${detail}` : `Codex sign-in exited with code ${code ?? 'unknown'}.`);
        return;
      }
      await runVerification('Codex', hooks, () => stopped, () => (stopped = true), [], async () => {
        const probe = await ctx.probeAcp();
        return probe.signedIn
          ? { ok: true, message: `${ctx.subscription.label} is signed in.` }
          : { ok: false, message: `${ctx.subscription.label} completed device login, but is still not signed in.` };
      });
    });

    return {
      process: proc,
      cancel: () => {
        stopped = true;
      },
    };
  }

  async onSecretSet(ctx: AuthDriverContext, envKey: string, value: string): Promise<void> {
    if (envKey !== 'OPENAI_API_KEY') return;
    const result = await ctx.runProgram('codex', ['login', '--with-api-key'], SECRET_SYNC_TIMEOUT_MS, ctx.env, `${value}\n`);
    if (result.code === 0) return;
    const detail = redactAuthOutput(`${result.stdout}\n${result.stderr ?? ''}`, MAX_TAIL_CHARS, [value]).trim();
    throw new Error(detail ? `Codex API key sync failed: ${detail}` : `Codex API key sync exited with code ${result.code ?? 'unknown'}`);
  }

  async onSecretCleared(ctx: AuthDriverContext, envKey: string): Promise<void> {
    if (envKey !== 'OPENAI_API_KEY') return;
    await runBestEffortLogout(ctx, 'codex', ['logout']);
  }

  async logout(ctx: AuthDriverContext): Promise<void> {
    await runBestEffortLogout(ctx, 'codex', ['logout']);
  }
}

/**
 * Piped-stdio auth driver for GitHub Copilot (`copilot login --device-code`); tokens come only from the secret env keys.
 * Only usable where the `copilot` binary is on PATH: a host that launches Copilot through `npx` signs in over ACP.
 */
export class CopilotAuthDriver implements AuthDriver {
  readonly key = 'copilot';

  constructor(
    private readonly now: () => number = Date.now,
    private readonly findCopilot: (pathEnv: string) => string | null = (pathEnv) => findBinaryOnPath('copilot', pathEnv),
  ) {}

  usable(ctx: AuthDriverContext): boolean {
    // the spawned login sees the host PATH unless the subscription sets its own
    return this.findCopilot(ctx.env['PATH'] ?? process.env['PATH'] ?? '') !== null;
  }

  async start(ctx: AuthDriverContext, hooks: AuthDriverHooks): Promise<AuthDriverHandle> {
    const methodId = ctx.methodId ?? 'device';
    if (methodId !== 'device') {
      hooks.fail(`Unsupported Copilot sign-in method: ${methodId}`);
      return {};
    }
    const proc = ctx.spawnAuth('copilot', ['login', '--device-code'], { ...ctx.env, NO_COLOR: '1' });
    let foundUrl: string | null = null;
    let foundCode: string | null = null;
    let waiting = false;
    let stopped = false;

    const watcher = watchProcessOutput(proc, (line) => {
      if (stopped || waiting) return;
      for (const url of extractUrls(line)) {
        if (!isAllowedAuthUrl('copilot', url)) {
          stopped = true;
          hooks.fail('Refused untrusted sign-in URL from Copilot CLI.');
          return;
        }
        foundUrl ??= url;
      }
      foundCode ??= extractDeviceCode(line);
      if (foundUrl !== null && foundCode !== null) {
        waiting = true;
        hooks.setWaiting(
          { kind: 'device_code', url: foundUrl, code: foundCode, prompt: 'Open the verification link and enter this one-time code to sign in with GitHub.', expiresAt: this.now() + DEVICE_CODE_TTL_MS },
          'Waiting for GitHub device code approval.',
          DEVICE_CODE_TTL_MS,
        );
      }
    });

    void proc.exited.then(async ({ code }) => {
      if (stopped) return;
      if (code !== 0) {
        stopped = true;
        const detail = redactAuthOutput(watcher.tail()).trim();
        hooks.fail(detail ? `Copilot sign-in failed: ${detail}` : `Copilot sign-in exited with code ${code ?? 'unknown'}.`);
        return;
      }
      await runVerification('Copilot', hooks, () => stopped, () => (stopped = true), [], async () => {
        const probe = await ctx.probeAcp();
        return probe.signedIn
          ? { ok: true, message: `${ctx.subscription.label} is signed in.` }
          : { ok: false, message: `${ctx.subscription.label} completed device login, but is still not signed in.` };
      });
    });

    return {
      process: proc,
      cancel: () => {
        stopped = true;
      },
    };
  }
}

/** Creates the built-in CLI auth driver map registered by default in `AuthFlowManager`. */
export function createBuiltinAuthDrivers(now: () => number = Date.now): ReadonlyMap<string, AuthDriver> {
  const claude = new ClaudeAuthDriver();
  const agy = new AgyAuthDriver();
  const codex = new CodexAuthDriver(now);
  const copilot = new CopilotAuthDriver(now);
  return new Map<string, AuthDriver>([
    [claude.key, claude],
    [agy.key, agy],
    [codex.key, codex],
    [copilot.key, copilot],
  ]);
}
