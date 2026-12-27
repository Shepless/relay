// The prices a history repair recalculates saved dollars at, frozen as of 2026-12-27. Never import the live price
// table here: an applied migration must give the same figures on every host, whenever it runs.

/** USD per 1 million tokens: input, output, cached read, cache write. */
const RATES: Readonly<Record<string, readonly [number, number, number, number]>> = {
  'claude-fable-5-2': [8, 40, 0.2, 16],
  'claude-fable-5-1': [10, 50, 0.25, 20],
  'claude-fable-5': [10, 50, 1, 20],
  'claude-opus-5-6': [4, 20, 0.2, 8],
  'claude-opus-5-5': [4, 20, 0.2, 8],
  'claude-opus-5': [5, 25, 0.5, 10],
  'claude-sonnet-5-6': [2, 10, 0.1, 4],
  'claude-sonnet-5-5': [2, 10, 0.1, 4],
  'claude-sonnet-4': [3, 15, 0.3, 6],
  'claude-haiku-5-5': [0.1, 0.5, 0.01, 0.2],
  'claude-haiku-4': [1, 5, 0.1, 2],
  'gemini-4-carbon': [4, 20, 0.2, 4],
  'gemini-4-argon': [4, 20, 0.2, 4],
  'gemini-4-neon': [3, 15, 0.15, 3],
  'gemini-4-hydrogen': [1.5, 7.5, 0.075, 1.5],
  'gemini-helium': [1.5, 7.5, 0.075, 1.5],
  'gemini-3-flash': [1.5, 7.5, 0.075, 1.5],
  'gemini-flash-lite': [0.3, 2.5, 0.03, 0.3],
  'gemini-pro': [2, 12, 0.2, 2],
  'gpt-6.3-astra': [8, 40, 0.4, 10],
  'gpt-6.2-astra': [8, 40, 0.4, 8],
  'gpt-6.2-sol': [2, 10, 0.1, 2.5],
  'gpt-6.1-terra': [1, 5, 0.05, 1.25],
  'gpt-6-luna': [0.1, 0.5, 0.01, 0.125],
  'gpt-5-nano': [0.05, 0.4, 0.025, 0.05],
  'gpt-5-mini': [0.25, 2, 0.125, 0.25],
  'gpt-5-pro': [15, 90, 1.5, 15],
  'gpt-5.2-codex': [1.75, 14, 0.175, 1.75],
  'gpt-5-codex': [1.25, 10, 0.125, 1.25],
  'o4-mini': [1.1, 4.4, 0.28, 1.1],
  o3: [2, 8, 0.5, 2],
};

const ALIASES: Readonly<Record<string, string>> = {
  fable: 'claude-fable-5-2',
  opus: 'claude-opus-5-5',
  sonnet: 'claude-sonnet-5-5',
  haiku: 'claude-haiku-5-5',
  codex: 'gpt-5-codex',
  'claude-opus-4-8': 'claude-opus-5',
};

const row = (name: string, id: string): string => `('${name}', ${(RATES[id] as readonly number[]).join(', ')})`;

/** Creates the TEMP table `flat_rates`, one row per listed model name or alias. The migration using it drops it. */
export const CREATE_FLAT_RATES = `CREATE TEMP TABLE flat_rates (
  name TEXT PRIMARY KEY, input REAL NOT NULL, output REAL NOT NULL, cache_read REAL NOT NULL, cache_write REAL NOT NULL
) STRICT;
INSERT INTO flat_rates VALUES
  ${[...Object.keys(RATES).map((id) => row(id, id)), ...Object.entries(ALIASES).map(([alias, id]) => row(alias, id))].join(',\n  ')};`;

/**
 * SQL for the `flat_rates.name` of a recorded model id, matched as live pricing matched it when frozen: lowercase,
 * without a `provider/` prefix, `[1m]`, `@effort`, `:speed` or trailing `-YYYYMMDD` snapshot suffix.
 */
export const flatRateName = (modelId: string): string => `(SELECT CASE WHEN d GLOB '*-${'[0-9]'.repeat(8)}' THEN substr(d, 1, length(d) - 9) ELSE d END FROM
  (SELECT substr(c, length(rtrim(c, replace(c, '/', ''))) + 1) AS d FROM
  (SELECT substr(b, 1, min(instr(b || '@', '@'), instr(b || ':', ':')) - 1) AS c FROM
  (SELECT CASE WHEN a GLOB '*]' AND instr(a, '[') > 0 THEN substr(a, 1, instr(a, '[') - 1) ELSE a END AS b FROM
  (SELECT lower(trim(${modelId})) AS a)))))`;

/** USD of a row's saved token columns at its `flat_rates` row. Thinking tokens are already inside output. */
export const flatCostUsd = (tokens: string, rate: string): string => `(${tokens}.input_tokens * ${rate}.input
  + ${tokens}.cache_read_tokens * ${rate}.cache_read
  + ${tokens}.cache_write_tokens * ${rate}.cache_write
  + ${tokens}.output_tokens * ${rate}.output) / 1000000.0`;
