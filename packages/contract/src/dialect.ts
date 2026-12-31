import type { ResolvedMcpServer } from './mcp';
import type { RunnerKind, StepSlotConfig } from './pipeline';
import type { AcpConfigOption } from './subscriptions';

/** `full`: the runner reports input, output and cache tokens. `partial`: it leaves some of them out. */
type TelemetryQuality = 'full' | 'partial';

/**
 * The model, effort and speed a session is asked to run with, as Relay's `ModelRouter` chose them from a step's slots.
 * An omitted effort or speed means the runner's default.
 */
export type ModelChoice = Pick<StepSlotConfig, 'model' | 'effort' | 'speed'>;

/** One ACP `session/set_config_option` value: the runner's own option id and the value it takes. */
export interface AcpConfigValue {
  readonly configId: string;
  readonly value: string;
}

/**
 * A turn's token usage in Relay's one shape, whatever the runner reported. A count the runner does not report is
 * `null`, never `0`, so a partial runner is never read as one that used no cache.
 */
interface NormalizedUsage {
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cacheReadTokens: number | null;
  readonly cacheWriteTokens: number | null;
  /** Reasoning tokens, for a runner that reports them apart from output; omitted or `null` when it does not. */
  readonly thoughtTokens?: number | null;
  readonly quality: TelemetryQuality;
}

/** relay-mcp as a runner is to start it: its server name, command line and environment (which carries the session's tool token). */
export interface RelayMcpLaunch {
  readonly name: string;
  readonly command: string;
  readonly args: readonly string[];
  readonly env: Readonly<Record<string, string>>;
}

/** An MCP config a runner reads from a file at launch: its `content`, and the command-line arguments that point the runner at the file at `path`. */
export interface McpConfigFile {
  readonly content: string;
  readonly args: (path: string) => readonly string[];
}

/**
 * Everything that differs between runners, behind one narrow interface: the engine speaks ACP to every runner and asks
 * its dialect only for these. Adding a runner adds a dialect; nothing else branches on the runner.
 */
export interface RunnerDialect {
  /** The provider this dialect speaks for: a built-in runner, or `acp` for any other ACP tool. */
  readonly providerKey: RunnerKind;
  /** How complete the usage this runner reports is. */
  readonly telemetryQuality: TelemetryQuality;
  /** True when resuming a session keeps the runner's prompt cache, so a resume is cheaper than a fresh start. */
  readonly preservesCache: boolean;
  /**
   * Config values not covered by the standard ACP `model` and `thought_level` categories (such as Claude's
   * `fast_mode`); `resolveAcpConfigValues` sends one only when the runner advertises that option and value.
   */
  extraConfig?(choice: ModelChoice, advertised: readonly AcpConfigOption[]): readonly AcpConfigValue[];
  /**
   * For a runner that takes its MCP servers from a launch-time config file rather than from ACP `session/new`: the
   * file's content for relay-mcp (absent when the session has no tools) and the owner's external servers, and the
   * arguments that load it. The session then sends `session/new` no `mcpServers`, so the runner never loads them twice.
   */
  mcpConfigFile?(relayMcp: RelayMcpLaunch | null, externalMcp: readonly ResolvedMcpServer[]): McpConfigFile;
  /**
   * For a runner that runs some calls without asking unless told otherwise: how a session allowed no tool is set up so
   * that it asks first (and Relay then refuses). Absent for a runner that needs nothing beyond what every such session is sent.
   */
  readonly noTools?: {
    /** Its most restrictive `mode` value, set before the first prompt; the session does not start without it. */
    readonly mode: string;
    /** Environment to start it with, given the environment it would otherwise have. */
    env?(launch: Readonly<Record<string, string | undefined>>): Readonly<Record<string, string>>;
    /** Settings it is started on in place of the owner's: the file to write in a folder of the session's own, and the arguments that point the runner at that folder. */
    readonly settings?: { readonly file: string; readonly content: string; readonly args: (dir: string) => readonly string[] };
  };
  /** Only a verified, argument-free adapter may run an isolated review. Missing or false denies the launch. */
  readonly isolatedNoTools?: false | {
    readonly command: string;
    readonly agentName: string;
    readonly version: string;
    readonly authKeys: readonly string[];
    readonly meta: Readonly<Record<string, unknown>>;
  };
  /** The runner's raw ACP usage payload, in Relay's one shape. */
  normalizeUsage(raw: unknown): NormalizedUsage;
}
