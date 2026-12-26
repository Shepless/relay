// Reads a check's output line by line as it arrives, so the failing test names and every runner's pass/fail summary are
// known however much of the middle of the log is later dropped. Counts cover vitest, jest, pytest, Go, Cargo and TAP.
import { stripAnsi, VERDICT } from './log-excerpt';

export interface TestCounts {
  readonly passed: number;
  readonly failed: number;
}

const MAX_VERDICTS = 100;
const MAX_VERDICT_CHARS = 6_000;
const MAX_VERDICT_LINE = 300;
/** A line with no newline yet is cut here, so a stream of one huge line holds no more. */
const MAX_PARTIAL = 4_000;

const JS_SUMMARY = /^\s*Tests:?\s+(.*)$/;
/** pytest's closing line, with or without its `=====` rule: `1 failed, 2 passed, 1 error in 0.12s`. */
const PYTEST_SUMMARY = /^(?:=+ )?(\d+ [a-z]+(?:, \d+ [a-z]+)*) in [\d.]+s\b/;
const CARGO_SUMMARY = /^test result: \w+\. (\d+) passed; (\d+) failed;/;
/** The totals TAP producers print (`node --test`: `# pass 2`, or `ℹ pass 2` from its spec reporter). */
const TAP_SUMMARY = /^(?:#|ℹ) (pass|fail) (\d+)\s*$/;
const TAP_PLAN = /^(?:TAP version \d+|1\.\.\d+)\s*$/;
const TAP_POINT = /^(not )?ok \d+/;
const GO_RESULT = /^\s*--- (PASS|FAIL): /;

export class OutputTap {
  private readonly found = new Set<string>();
  private foundChars = 0;
  private readonly partial: string[] = [];
  private summarised = false;
  private passed = 0;
  private failed = 0;
  /** pytest's `errors` (a collection or fixture that broke): counted as failures, but no test ran and failed. */
  private errors = 0;
  private tapSummary = false;
  private tapPlan = false;
  private readonly tapPoints = { passed: 0, failed: 0 };

  /** A consumer for one stream: stdout and stderr each keep their own unfinished line. */
  stream(): (chunk: string) => void {
    const at = this.partial.push('') - 1;
    return (chunk) => {
      const lines = `${this.partial[at] ?? ''}${chunk}`.split(/\r?\n|\r/);
      this.partial[at] = (lines.pop() ?? '').slice(0, MAX_PARTIAL);
      for (const line of lines) this.read(line);
    };
  }

  /** Reads what the streams left unfinished. */
  end(): void {
    for (const line of this.partial.splice(0)) this.read(line);
  }

  /** The lines naming what failed, in the order they appeared. */
  verdicts(): string[] {
    return [...this.found];
  }

  /** How many tests ran and failed, as far as the runners said. */
  failures(): number {
    return this.failed + (this.tapSummary || !this.tapPlan ? 0 : this.tapPoints.failed);
  }

  /** Every summary summed, or null when there is none, or a failed run names no failure: never a made-up `0 failed`. */
  counts(exitCode: number | null): TestCounts | null {
    const points = !this.tapSummary && this.tapPlan && this.tapPoints.passed + this.tapPoints.failed > 0;
    if (!this.summarised && !points) return null;
    const passed = this.passed + (points ? this.tapPoints.passed : 0);
    const failed = this.failures() + this.errors;
    return exitCode !== 0 && failed === 0 ? null : { passed, failed };
  }

  private read(raw: string): void {
    const line = stripAnsi(raw);
    if (VERDICT.test(line)) this.keep(line.slice(0, MAX_VERDICT_LINE));
    if (!this.readSummary(line)) this.readPoint(line);
  }

  private keep(line: string): void {
    if (this.found.size >= MAX_VERDICTS || this.found.has(line) || this.foundChars + line.length > MAX_VERDICT_CHARS) return;
    this.found.add(line);
    this.foundChars += line.length;
  }

  /** Adds a runner's summary line to the totals; false when `line` is none. */
  private readSummary(line: string): boolean {
    const words = JS_SUMMARY.exec(line)?.[1] ?? PYTEST_SUMMARY.exec(line)?.[1];
    if (words !== undefined && /\d+ (?:passed|failed|errors?)\b/.test(words)) {
      const count = (word: string): number => Number(new RegExp(`(\\d+) ${word}\\b`).exec(words)?.[1] ?? 0);
      this.add(count('passed'), count('failed'));
      this.errors += count('errors?');
      return true;
    }
    const cargo = CARGO_SUMMARY.exec(line);
    if (cargo) return this.add(Number(cargo[1]), Number(cargo[2]));
    const tap = TAP_SUMMARY.exec(line);
    if (!tap) return false;
    this.tapSummary = true;
    const n = Number(tap[2]);
    return tap[1] === 'pass' ? this.add(n, 0) : this.add(0, n);
  }

  /** One test's own result line: Go prints no totals, and a bare TAP stream only its points. */
  private readPoint(line: string): void {
    const go = GO_RESULT.exec(line);
    if (go) {
      this.add(go[1] === 'PASS' ? 1 : 0, go[1] === 'FAIL' ? 1 : 0);
      return;
    }
    if (TAP_PLAN.test(line)) this.tapPlan = true;
    const point = TAP_POINT.exec(line);
    if (point) this.tapPoints[point[1] === undefined ? 'passed' : 'failed'] += 1;
  }

  private add(passed: number, failed: number): true {
    this.summarised = true;
    this.passed += passed;
    this.failed += failed;
    return true;
  }
}
