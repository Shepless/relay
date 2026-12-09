// The repair scope guard: a pure check of the files a repair changed against what the slice is about, so a repair
// cannot "fix" a failure by poisoning tests that have nothing to do with it. No git, no database: its caller reads the
// paths and acts on the verdict (reverting a blocked repair's edits, or warning and forcing a review).
import type { StepFailureKind } from '@relay-v3/contract';

/** What a repair changed and what it may relate to. */
export interface ScopeInput {
  /** The paths the repair changed and has not committed. */
  readonly changed: readonly string[];
  /** The paths the slice's build already changed (committed on its branch). */
  readonly buildFiles: readonly string[];
  /** The paths the slice's plan names. */
  readonly planPaths: readonly string[];
  /** The paths the failure being repaired names: in its error output or the reviewer's findings. */
  readonly failurePaths: readonly string[];
  /** How the failure being repaired failed, when known. */
  readonly failureKind: StepFailureKind | null;
  /** The failure's own words: a timeout or a flaky test is read from them too. */
  readonly failureText: string;
}

/** The guard's ruling: in scope; kept but reviewed again (`warn`); or reverted (`block`), with why. */
export type ScopeVerdict =
  | { readonly kind: 'ok' }
  | { readonly kind: 'warn'; readonly unrelated: readonly string[] }
  | { readonly kind: 'block'; readonly unrelated: readonly string[]; readonly reason: string };

/** At this many unrelated files a repair is rewriting the project, not fixing the slice. */
const MAX_UNRELATED = 5;

const TEST_FILE = /(^|\/)(__tests__|tests?|spec|e2e)\/|\.(test|spec)\.[cm]?[jt]sx?$|(^|\/)test_[^/]+\.py$|_test\.(py|go|rb)$|Tests?\.(java|kt|cs)$/i;
const TIMEOUT_OR_FLAKE = /\btimed?[\s_-]?out\b|\btimeout\b|\bflak(y|e|iness)\b|\bintermittent/i;
/** A relative path with a file extension, as a plan, an error trace or a finding names it. */
const PATH = /(?<![\w@/.-])(?:\.\/)?((?:[\w@-][\w.@-]*\/)*[\w@-][\w.@-]*\.[A-Za-z][\w]{0,7})(?::\d+(?::\d+)?)?(?![\w/])/g;

const isTestFile = (path: string): boolean => TEST_FILE.test(path);

/** The relative file paths `text` names, each once, with any `:line:col` suffix and leading `./` dropped. */
export function pathsIn(text: string): string[] {
  const found = [...text.matchAll(PATH)].map((match) => match[1]!).filter((path) => !/^\d+(\.\d+)+$/.test(path) && !/^https?:/.test(path));
  return [...new Set(found)];
}

/** Whether `path` is one of `related`, or sits under one of them named as a folder, or ends one named in full elsewhere (`a/b.ts` in a trace as `/abs/a/b.ts`). */
function relates(path: string, related: readonly string[]): boolean {
  return related.some((each) => {
    const named = each.replace(/^\.\//, '').replace(/\/$/, '');
    return path === named || path.startsWith(`${named}/`) || named.endsWith(`/${path}`) || path.endsWith(`/${named}`);
  });
}

/**
 * Rules on a repair's changed paths. A path is related when the build changed it, the plan names it, or the failure
 * does. A repair blocks when it edits an unrelated test file (worse on a timeout or flaky failure, where editing tests
 * hides the fault) or touches `MAX_UNRELATED` or more unrelated files; 1–4 unrelated source files are kept with a warning.
 */
export function checkRepairScope(input: ScopeInput): ScopeVerdict {
  const related = [...input.buildFiles, ...input.planPaths, ...input.failurePaths];
  const unrelated = [...new Set(input.changed)].filter((path) => !relates(path, related)).sort();
  if (unrelated.length === 0) return { kind: 'ok' };
  const tests = unrelated.filter(isTestFile);
  const flaky = input.failureKind === 'timed_out' || TIMEOUT_OR_FLAKE.test(input.failureText);
  if (tests.length > 0 && flaky) {
    return { kind: 'block', unrelated, reason: `The repair edited unrelated test files on a timeout or flaky failure: ${tests.join(', ')}` };
  }
  if (tests.length > 0) return { kind: 'block', unrelated, reason: `The repair edited test files the failure does not implicate: ${tests.join(', ')}` };
  if (unrelated.length >= MAX_UNRELATED) return { kind: 'block', unrelated, reason: `The repair changed ${unrelated.length} files unrelated to the slice` };
  return { kind: 'warn', unrelated };
}
