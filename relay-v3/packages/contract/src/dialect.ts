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
  /** The runner's raw ACP usage payload, in Relay's one shape. */
  normalizeUsage(raw: unknown): NormalizedUsage;
}
