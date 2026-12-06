import type { RunnerKind, StepSlotConfig } from './pipeline';

/** `full`: the runner reports input, output and cache tokens. `partial`: it leaves some of them out. */
type TelemetryQuality = 'full' | 'partial';

/**
 * The model, effort and speed a session is asked to run with, as Relay's `ModelRouter` chose them from a step's slots.
 * An omitted effort or speed means the runner's default.
 */
type ModelChoice = Pick<StepSlotConfig, 'model' | 'effort' | 'speed'>;

/** One ACP `session/set_config_option` value: the runner's own option id and the value it takes. */
interface AcpConfigValue {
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
  readonly quality: TelemetryQuality;
}

/**
 * Everything that differs between runners, behind one narrow interface: the engine speaks ACP to every runner and asks
 * its dialect only for these. Adding a runner adds a dialect; nothing else branches on the runner.
 */
export interface RunnerDialect {
  readonly runner: RunnerKind;
  /** How complete the usage this runner reports is. */
  readonly telemetryQuality: TelemetryQuality;
  /** True when resuming a session keeps the runner's prompt cache, so a resume is cheaper than a fresh start. */
  readonly preservesCache: boolean;
  /** The ACP `model_config` values that select `choice`; an effort or speed the runner has no option for is left out. */
  modelConfig(choice: ModelChoice): readonly AcpConfigValue[];
  /** The runner's raw ACP usage payload, in Relay's one shape. */
  normalizeUsage(raw: unknown): NormalizedUsage;
}
