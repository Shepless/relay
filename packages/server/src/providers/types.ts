// The narrow extension point every AI tool plugs into. A built-in provider adds only what ACP itself cannot say (zero-
// token usage reading, its sign-in command, its CLI's static self-update); everything else is the shared generic path.
import type { AcpAuthMethod, AcpCapabilities, AcpConfigOption, LaunchConfig, QuotaWindow, Subscription, SubscriptionVersion } from '@relay-v3/contract';

/** What one ACP stdio probe of a tool found: what its `initialize` and `session/new` answers said. */
export interface AcpProbe {
  /** False when the tool started but refused a session until it is signed in. */
  readonly signedIn: boolean;
  readonly authMethods: readonly AcpAuthMethod[];
  readonly capabilities: AcpCapabilities;
  readonly options: readonly AcpConfigOption[];
  readonly agentVersion: string | null;
  /** The normalized plan tier reported in `session/new` `_meta` (e.g. Antigravity), or null when absent. */
  readonly planTier?: string | null;
  /** The text the tool answered `prompt` with; null when no prompt was asked or it could not be answered. */
  readonly transcript: string | null;
}

export interface ProbeOptions {
  readonly timeoutMs?: number;
  /** An advertised ACP auth method to `authenticate` with before the session is opened. */
  readonly methodId?: string;
  /** A prompt (a slash command such as `/usage`) sent to the new session; its answer is the probe's `transcript`. */
  readonly prompt?: string;
}

export interface RunResult {
  readonly code: number | null;
  readonly stdout: string;
  readonly stderr?: string;
}

/**
 * What a provider may do on the host: probe a tool over ACP, run a program (never through a shell), fetch JSON, and
 * see the host's PATH and home folder. One real set serves the server; tests hand in fakes.
 */
export interface ProviderTools {
  probe(launch: LaunchConfig, options?: ProbeOptions): Promise<AcpProbe>;
  run(command: string, args: readonly string[], timeoutMs: number, env?: Readonly<Record<string, string>>, stdin?: string): Promise<RunResult>;
  /**
   * One JSON-RPC request over a tool's stdio (`initialize`, then `initialized`, then `method`, no params); its `result`.
   * Absent where the host cannot speak it; a JSON-RPC error, a non-answer or a timeout rejects.
   */
  rpc?(command: string, args: readonly string[], method: string, timeoutMs: number, env?: Readonly<Record<string, string>>): Promise<unknown>;
  /** GETs JSON, with optional extra request headers; a non-2xx answer throws an `HttpStatusError`. */
  fetchJson(url: string, timeoutMs: number, headers?: Readonly<Record<string, string>>): Promise<unknown>;
  readonly pathEnv: string;
  readonly homeDir: string;
  /** The npm prefix Relay installs AI CLIs into (its `bin/` leads PATH), so a CLI it installed is updated in place there. */
  readonly toolsDir: string;
}

/** A non-2xx HTTP answer, so a caller can tell a refused sign-in (401/403) from a broken service. */
export class HttpStatusError extends Error {
  constructor(readonly url: string, readonly status: number) {
    super(`${url} answered ${status}`);
  }
}

export interface UsageReadResult {
  readonly supported: boolean;
  readonly signedIn?: boolean;
  readonly windows: readonly Omit<QuotaWindow, 'polledAt'>[];
  /** Account/plan metadata discovered without a model call; `undefined` preserves what is stored. */
  readonly account?: Subscription['auth']['account'];
}

export type UpdateCheckResult = Pick<SubscriptionVersion, 'current' | 'available' | 'packageName' | 'updateKind'>;

/** A program and its arguments, written down in a plugin: never built from user input or registry data. */
export interface StaticCommand {
  readonly command: string;
  readonly args: readonly string[];
}

export interface ProviderPlugin {
  readonly key: string;
  /** What the preset offers the owner, shown beside its built-in launch. */
  readonly description?: string;
  /** The launch a probe or engine starts (a built-in may prefer its program on PATH over `npx -y`). */
  resolveLaunch(subscription: Subscription): LaunchConfig;
  /** The terminal command that signs the tool in when ACP `authenticate` cannot; null when none is known. */
  signInCommand(subscription: Subscription): string | null;
  /** Reads usage without a model call; the generic plugin is `{ supported: false, windows: [] }`. */
  readUsage(subscription: Subscription, env?: Readonly<Record<string, string>>): Promise<UsageReadResult>;
  /** The current and available connector versions, `listedVersions` being the ACP Registry's (by package and agent id). */
  checkUpdate(subscription: Subscription, listedVersions: ReadonlyMap<string, string>): Promise<UpdateCheckResult>;
  /** The CLI's own update to `target`, when it has one Relay may run. */
  cliUpdateCommand?(subscription: Subscription, target: string): StaticCommand | null;
}
