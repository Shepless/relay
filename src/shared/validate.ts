import type { z } from 'zod';

/** The outcome of checking a value that crossed a boundary (runtime ↔ webview, MCP server, runner). */
export type Validated<T> = { ok: true; value: T } | { ok: false; issues: string[] };

/**
 * Checks `value` against `schema` without throwing. The issues name the path and the kind of
 * problem only, never the offending value, so they are safe to log (brief, section 2.5).
 */
export function validate<S extends z.ZodType>(schema: S, value: unknown): Validated<z.infer<S>> {
  const result = schema.safeParse(value);
  if (result.success) {
    return { ok: true, value: result.data };
  }
  return {
    ok: false,
    issues: result.error.issues.map((issue) => `${issue.path.length ? issue.path.join('.') : '(root)'}: ${issue.code}`),
  };
}
