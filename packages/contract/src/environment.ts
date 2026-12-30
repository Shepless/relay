import { array, branded, object, oneOf, optional, record, refine, string, type Infer } from './schema';
import { launchConfigProblems } from './subscriptions';

/** A probed tool's or need's name, such as `git` or `openscad`. */
export const toolName = branded('tool name', (value: string): value is string => /^[a-z0-9][a-z0-9._+-]{0,63}$/.test(value));

/** The repository-root file that tells Relay which machines and tools a project needs. */
export const ENVIRONMENT_FILE = 'relay.environment.json';
export const ENVIRONMENT_LIMITS = { bytes: 16 * 1024, os: 3, requires: 16, setupInputs: 32, path: 16, env: 16, installInputs: 64, pathLength: 260 } as const;

const ENV_NAME = /^[A-Z_][A-Z0-9_]*$/;
const WINDOWS_DRIVE = /^[A-Za-z]:/;
// Any control character (NUL included) or a backslash: a path is POSIX-style and the same on every machine.
const UNSAFE_PATH_CHARS = /[\x00-\x1f\x7f\\]/;

/** Why `value` is not a plain, normalised, repository-relative path, or null when it is. */
function pathProblem(value: string): string | null {
  if (value === '' || value.length > ENVIRONMENT_LIMITS.pathLength) return `a path must be 1–${ENVIRONMENT_LIMITS.pathLength} characters`;
  if (UNSAFE_PATH_CHARS.test(value)) return 'a path may not have control characters or backslashes';
  if (value.startsWith('/') || WINDOWS_DRIVE.test(value)) return 'a path must be relative';
  for (const part of value.split('/')) {
    if (part === '..') return 'a path may not contain ".."';
    if (part === '' || part === '.') return 'a path must be normalised (no empty or "." parts)';
    if (part.toLowerCase() === '.git') return 'a path may not touch .git';
  }
  return null;
}

export const relativePath = refine(string(1), pathProblem);
export const limited = <T>(item: Parameters<typeof array<T>>[0], max: number) =>
  refine(array(item), (items) => (items.length > max ? `at most ${max} entries` : null));
const envName = refine(string(1), (name) => {
  if (!ENV_NAME.test(name)) return `${name} must be an uppercase variable name`;
  return launchConfigProblems({ command: 'x', args: [], env: { [name]: '' } })[0] ?? null;
});
const nonEmpty = <T>(schema: ReturnType<typeof limited<T>>, what: string) =>
  refine(schema, (items) => (items.length === 0 ? `${what} may not be empty` : null));

export const environmentOs = oneOf(['linux', 'darwin', 'win32'] as const);
export const environmentArch = oneOf(['x64', 'arm64'] as const);

/** The labels the owner gives a machine, which a project's `requires` is matched against. */
export const machineLabels = refine(limited(toolName, ENVIRONMENT_LIMITS.requires), (labels) =>
  (new Set(labels).size === labels.length ? null : 'a label is listed twice'));

const environmentSchema = object({
  version: oneOf(['1'] as const),
  os: nonEmpty(limited(environmentOs, ENVIRONMENT_LIMITS.os), 'os'),
  arch: optional(limited(environmentArch, 2)),
  requires: optional(limited(toolName, ENVIRONMENT_LIMITS.requires)),
  setup: optional(relativePath),
  setupInputs: optional(limited(relativePath, ENVIRONMENT_LIMITS.setupInputs)),
  path: optional(limited(relativePath, ENVIRONMENT_LIMITS.path)),
  env: optional(refine(record(relativePath), (map) => {
    const names = Object.keys(map);
    if (names.length > ENVIRONMENT_LIMITS.env) return `at most ${ENVIRONMENT_LIMITS.env} variables`;
    for (const name of names) {
      const problem = envName.safeParse(name);
      if (!problem.ok) return problem.issues[0]?.message ?? 'bad variable name';
    }
    return null;
  })),
  installInputs: optional(limited(relativePath, ENVIRONMENT_LIMITS.installInputs)),
});

type ParsedShape = Infer<typeof environmentSchema>;
/** A validated `relay.environment.json`. */
export type EnvironmentV1 = Omit<ParsedShape, 'version'> & { readonly version: 1 };

export type EnvironmentParse = { readonly ok: true; readonly value: EnvironmentV1 } | { readonly ok: false; readonly reason: string };

/** The UTF-8 size of `text` (this package has no Node or DOM, so no TextEncoder). */
function utf8Length(text: string): number {
  let bytes = 0;
  for (const char of text) {
    const code = char.codePointAt(0) ?? 0;
    bytes += code < 0x80 ? 1 : code < 0x800 ? 2 : code < 0x10000 ? 3 : 4;
  }
  return bytes;
}

/** Parses the file's text strictly: size-bounded, unknown keys, bad paths and denied variable names are refused. */
export function parseEnvironment(text: string): EnvironmentParse {
  if (utf8Length(text) > ENVIRONMENT_LIMITS.bytes) return { ok: false, reason: `${ENVIRONMENT_FILE} is larger than 16 KiB` };
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    return { ok: false, reason: `${ENVIRONMENT_FILE} is not valid JSON` };
  }
  // The version is a number in the file; the schema layer compares strings, so it is checked on its own.
  if (typeof json !== 'object' || json === null || (json as { version?: unknown }).version !== 1) return { ok: false, reason: `${ENVIRONMENT_FILE} needs "version": 1` };
  const result = environmentSchema.safeParse({ ...json, version: '1' });
  if (!result.ok) return { ok: false, reason: result.issues.map((issue) => `${issue.path}: ${issue.message}`).join('; ') };
  return { ok: true, value: { ...result.value, version: 1 } };
}

/** What a job needs from a machine. */
export interface MachineNeed {
  readonly os: readonly string[];
  readonly arch?: readonly string[];
  readonly labels?: readonly string[];
}

export interface MachineFacts {
  readonly os: string;
  readonly arch: string;
  readonly labels?: readonly string[];
}

export type MachineMatch =
  | { readonly ok: true }
  | { readonly ok: false; readonly reason: 'unsupported_os' | 'unsupported_arch' }
  | { readonly ok: false; readonly reason: 'missing_label'; readonly missing: readonly string[] };

/** Whether `machine` can run a job with `need`; otherwise the first thing that rules it out (every missing label is named). */
export function matchMachine(need: MachineNeed, machine: MachineFacts): MachineMatch {
  if (!need.os.includes(machine.os)) return { ok: false, reason: 'unsupported_os' };
  if (need.arch !== undefined && need.arch.length > 0 && !need.arch.includes(machine.arch)) return { ok: false, reason: 'unsupported_arch' };
  const have = new Set(machine.labels ?? []);
  const missing = (need.labels ?? []).filter((label) => !have.has(label));
  return missing.length > 0 ? { ok: false, reason: 'missing_label', missing } : { ok: true };
}
