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
  /** Whether the run's workflow has an enabled `review` step to audit out-of-scope edits (defaults to false). */
  readonly hasReview?: boolean;
}

/** The guard's ruling: in scope; kept and spotlighted for review (`warn`); or reverted (`block`), with why. */
export type ScopeVerdict =
  | { readonly kind: 'ok' }
  | { readonly kind: 'warn'; readonly unrelated: readonly string[] }
  | { readonly kind: 'block'; readonly unrelated: readonly string[]; readonly reason: string };

const TEST_FILE = /(^|\/)(__tests__|tests?|spec|e2e)\/|\.(test|spec)\.[cm]?[jt]sx?$|(^|\/)test_[^/]+\.py$|_test\.(py|go|rb)$|Tests?\.(java|kt|cs)$/i;
const TIMEOUT_OR_FLAKE = /\btimed?[\s_-]?out\b|\btimeout\b|\bflak(y|e|iness)\b|\bintermittent/i;
/** A relative path with a file extension, as a plan, an error trace or a finding names it. */
const PATH = /(?<![\w@/.-])(?:\.\/)?((?:[\w@-][\w.@-]*\/)*[\w@-][\w.@-]*\.[A-Za-z][\w]{0,7})(?::\d+(?::\d+)?)?(?![\w/])/g;
/** A relative directory path with at least two segments and a trailing slash, as a plan or finding names it. */
const DIR_PATH = /(?<![\w@/:.-])(?:\.\/)?((?:[\w@-][\w.@-]*\/){2,})(?![\w@/-]|\.\w|\.\.)/g;

const isTestFile = (path: string): boolean => TEST_FILE.test(path);

/** The relative file and directory paths `text` names, each once, with any `:line:col` suffix and leading `./` dropped. */
export function pathsIn(text: string): string[] {
  const files = [...text.matchAll(PATH)].map((match) => match[1]!).filter((path) => !/^\d+(\.\d+)+$/.test(path) && !/^https?:/.test(path));
  const dirs = [...text.matchAll(DIR_PATH)].map((match) => match[1]!).filter((path) => !/^\d+(?:\/\d+)*\/$/.test(path));
  return [...new Set([...files, ...dirs])];
}

/** Whether `path` is one of `related`, or sits under one of them named as a folder, or ends one named in full elsewhere (`a/b.ts` in a trace as `/abs/a/b.ts`). */
function relates(path: string, related: readonly string[]): boolean {
  return related.some((each) => {
    const named = each.replace(/^\.\//, '').replace(/\/$/, '');
    return path === named || path.startsWith(`${named}/`) || named.endsWith(`/${path}`) || path.endsWith(`/${named}`);
  });
}

/** The failures of the project check itself: editing tests there can hide the fault, unlike a reviewer's findings. */
const CHECK_FAILURES: ReadonlySet<StepFailureKind | null> = new Set(['tests_failed', 'did_not_run', 'timed_out']);

const withoutExtension = (name: string): string => name.replace(/\.[^.]+$/, '');
/** A file's name without its extension and test marker (`a.test`, `test_a`, `a_test`, `aTest`): the implementation it pairs with. */
const stemOf = (path: string): string => withoutExtension(path.slice(path.lastIndexOf('/') + 1)).replace(/\.(test|spec)$|^test_|_test$|Tests?$/, '');
/** The folder a file's implementation sits in: its own, or the one holding a `__tests__`/`tests`/`spec` folder. */
const homeOf = (path: string): string => path.slice(0, Math.max(0, path.lastIndexOf('/'))).replace(/(^|\/)(__tests__|tests?|spec|e2e)$/i, '');

/** Whether test file `path` is the colocated test of one of `implementations` (the same name in the same folder, ignoring any absolute prefix a trace adds). */
function pairedWithImplementation(path: string, implementations: readonly string[]): boolean {
  const key = `${homeOf(path)}/${stemOf(path)}`;
  return implementations.some((impl) => {
    const other = `${impl.slice(0, Math.max(0, impl.lastIndexOf('/')))}/${stemOf(impl)}`;
    return key === other || key.endsWith(`/${other}`) || other.endsWith(`/${key}`);
  });
}

/**
 * Rules on a repair's changed paths. A path is related when the build changed it, the plan names it, or the failure
 * does; so is a test file beside a related implementation file (a review's repair updates the tests of what it fixes).
 * A repair blocks when it edits an unrelated test file on a timeout/flaky failure, or on a failed check when no enabled
 * `review` step will audit it (`hasReview` false/omitted). Any other unrelated edit — including 5+ source files and
 * non-timeout test edits on reviewed workflows — is kept with a warning so the reviewer audits it.
 */
export function checkRepairScope(input: ScopeInput): ScopeVerdict {
  const related = [...input.buildFiles, ...input.planPaths, ...input.failurePaths];
  const implementations = related.map((path) => path.replace(/^\.\//, '')).filter((path) => !path.endsWith('/') && !isTestFile(path));
  const unrelated = [...new Set(input.changed)]
    .filter((path) => !relates(path, related) && !(isTestFile(path) && pairedWithImplementation(path, implementations))).sort();
  if (unrelated.length === 0) return { kind: 'ok' };
  const tests = unrelated.filter(isTestFile);
  const flaky = input.failureKind === 'timed_out' || TIMEOUT_OR_FLAKE.test(input.failureText);
  if (tests.length > 0 && flaky) {
    return { kind: 'block', unrelated, reason: `The repair edited unrelated test files on a timeout or flaky failure: ${tests.join(', ')}` };
  }
  if (tests.length > 0 && CHECK_FAILURES.has(input.failureKind) && !input.hasReview) {
    return { kind: 'block', unrelated, reason: `The repair edited test files the failure does not implicate: ${tests.join(', ')}` };
  }
  return { kind: 'warn', unrelated };
}
