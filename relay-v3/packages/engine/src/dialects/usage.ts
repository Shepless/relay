// The two small rules every dialect shares: reading a token count out of a runner's raw usage payload, and writing an
// ACP config value only when the choice names one.

/** One ACP `session/set_config_option` value, as `RunnerDialect.modelConfig` returns them. */
type AcpConfigValue = { readonly configId: string; readonly value: string };

/**
 * The count `key` in `raw`, or null when the runner did not report it (a missing field, a non-object payload, or a
 * value that is not a whole number of 0 or more), so "not reported" is never read as "none used".
 */
export function reported(raw: unknown, key: string): number | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const value = (raw as Record<string, unknown>)[key];
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 ? value : null;
}

/** The ACP value `configId = value`, or nothing when the choice leaves it to the runner's default. */
export function option(configId: string, value: string | undefined): AcpConfigValue[] {
  return value === undefined ? [] : [{ configId, value }];
}
