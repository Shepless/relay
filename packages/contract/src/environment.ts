import { array, branded, oneOf, refine, string } from './schema';

/** A probed tool's or need's name, such as `git` or `openscad`. */
export const toolName = branded('tool name', (value: string): value is string => /^[a-z0-9][a-z0-9._+-]{0,63}$/.test(value));

/** The most labels one machine, or one project need, may carry. */
export const MACHINE_LABEL_LIMIT = 16;
const PATH_LENGTH = 260;

const WINDOWS_DRIVE = /^[A-Za-z]:/;
// Any control character (NUL included) or a backslash: a path is POSIX-style and the same on every machine.
const UNSAFE_PATH_CHARS = /[\x00-\x1f\x7f\\]/;

/** Why `value` is not a plain, normalised, repository-relative path, or null when it is. */
function pathProblem(value: string): string | null {
  if (value === '' || value.length > PATH_LENGTH) return `a path must be 1–${PATH_LENGTH} characters`;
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
export const environmentOs = oneOf(['linux', 'darwin', 'win32'] as const);

/** The labels the owner gives a machine, which a project's `requires` is matched against. */
export const machineLabels = refine(limited(toolName, MACHINE_LABEL_LIMIT), (labels) =>
  (new Set(labels).size === labels.length ? null : 'a label is listed twice'));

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
