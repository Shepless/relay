import type { DatabaseSync, StatementSync } from 'node:sqlite';

/** What a piece of database work may cost. Every statement it runs is also checked for table scans. */
interface Budget {
  /** Most statements the work may execute (each call of `run`/`get`/`all`/`iterate`/`exec` counts once). */
  maxQueries: number;
  /** Most the event loop may lag at the 99th percentile of the work's elapsed time, in milliseconds. */
  maxLagP99Ms?: number;
  /**
   * Scans the work may make, each with a non-empty reason the scan is acceptable. Keyed by the name the query plan
   * gives: the alias when the query writes one (`FROM slices AS s` is `s`), otherwise the table.
   */
  allowScans?: Readonly<Record<string, string>>;
}

/**
 * Runs `work` on a counting view of `db`, then throws one error naming every way it broke `budget`:
 * more statements than `maxQueries`, an event-loop lag p99 over `maxLagP99Ms`, a full `SCAN` (or an automatic
 * index, which reads the whole table too) that `allowScans` does not name, or a statement whose plan could not
 * be checked. Returns what `work` returned.
 *
 * Only statements prepared or executed through the handle `work` receives are counted and checked: build any
 * store under test from that handle inside `work`, never from `db` beforehand.
 */
export async function withinBudget<T>(
  db: DatabaseSync,
  budget: Budget,
  work: (db: DatabaseSync) => T | Promise<T>,
): Promise<T> {
  const log: Executed = { calls: [], statements: new Set() };
  const run = (): T | Promise<T> => work(countingDatabase(db, log));
  const { result, lagP99 } =
    budget.maxLagP99Ms === undefined ? { result: await run(), lagP99: 0 } : await measureLag(run);
  const problems = [
    ...queryProblems(log.calls, budget.maxQueries),
    ...lagProblems(lagP99, budget.maxLagP99Ms),
    ...scanProblems(db, log.statements, budget.allowScans ?? {}),
  ];
  if (problems.length > 0) throw new Error(`Budget broken:\n- ${problems.join('\n- ')}`);
  return result;
}

/** `calls`: the SQL of each execution, for the count. `statements`: each distinct statement run, for the plan check. */
interface Executed {
  calls: string[];
  statements: Set<string>;
}

const EXECUTING = new Set<PropertyKey>(['run', 'get', 'all', 'iterate']);

/** `db` as it is, except every statement it executes is recorded in `log`. */
function countingDatabase(db: DatabaseSync, log: Executed): DatabaseSync {
  return new Proxy(db, {
    get(target, key) {
      if (key === 'prepare') return (sql: string) => countingStatement(target.prepare(sql), sql, log);
      if (key === 'exec') {
        return (sql: string) => {
          log.calls.push(sql);
          for (const statement of splitStatements(sql)) log.statements.add(statement);
          target.exec(sql);
        };
      }
      return bound(target, key);
    },
  });
}

/** `statement` as it is, except each call of an executing method (even one read off it first) is recorded. */
function countingStatement(statement: StatementSync, sql: string, log: Executed): StatementSync {
  return new Proxy(statement, {
    get(target, key) {
      const value = bound(target, key);
      if (!EXECUTING.has(key) || typeof value !== 'function') return value;
      return (...args: unknown[]): unknown => {
        log.calls.push(sql);
        log.statements.add(sql);
        return (value as (...a: unknown[]) => unknown)(...args);
      };
    },
  });
}

/** A property of a native `node:sqlite` object, with methods bound so they still see their own receiver. */
function bound(target: object, key: PropertyKey): unknown {
  const value: unknown = Reflect.get(target, key, target);
  return typeof value === 'function' ? value.bind(target) : value;
}

function queryProblems(calls: readonly string[], ceiling: number): string[] {
  if (calls.length <= ceiling) return [];
  const sample = calls.slice(0, 5).map((sql) => `  ${sql.trim()}`).join('\n');
  return [`ran ${calls.length} queries, ceiling is ${ceiling}; first ones:\n${sample}`];
}

function lagProblems(lagP99: number, limit: number | undefined): string[] {
  if (limit === undefined || lagP99 <= limit) return [];
  return [`event-loop lag p99 was ${lagP99.toFixed(1)} ms, limit is ${limit} ms`];
}

/** One problem per statement whose plan scans something `allowed` does not name with a reason, or cannot be read. */
function scanProblems(db: DatabaseSync, statements: ReadonlySet<string>, allowed: Readonly<Record<string, string>>): string[] {
  const isAllowed = (name: string): boolean => Object.hasOwn(allowed, name) && (allowed[name] ?? '').trim() !== '';
  const problems: string[] = [];
  for (const sql of statements) {
    let scans: Scan[];
    try {
      scans = planScans(db, sql);
    } catch (error) {
      problems.push(`could not check the plan of: ${sql.trim()} (${error instanceof Error ? error.message : String(error)})`);
      continue;
    }
    for (const { name, how } of scans) {
      if (!isAllowed(name)) problems.push(`full SCAN of ${name}${how} in: ${sql.trim()}`);
    }
  }
  return problems;
}

interface Scan {
  /** The table, or its alias when the query gives one. */
  name: string;
  how: string;
}

/**
 * Whole-table reads in the plan of one statement; statements with no plan (DDL, pragmas, transaction control) have none.
 * An FTS5 table read by `MATCH` (`INDEX 0:M2`) or by rowid (`INDEX 0:=`) is an index lookup; one read by neither
 * (`INDEX 0:`) is a scan.
 */
function planScans(db: DatabaseSync, sql: string): Scan[] {
  if (!/^(WITH|SELECT|INSERT|UPDATE|DELETE|REPLACE)\b/i.test(withoutLeadingComments(sql))) return [];
  const plan = db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all() as { detail: string }[];
  return plan.flatMap(({ detail }): Scan[] => {
    const automatic = /^SEARCH (\w+) USING AUTOMATIC/.exec(detail);
    if (automatic?.[1]) return [{ name: automatic[1], how: ' (to build an automatic index)' }];
    if (/^SCAN \w+ VIRTUAL TABLE INDEX \d+:\S*[M=]/.test(detail)) return []; // an FTS5 MATCH or rowid lookup: by its index
    const scan = /^SCAN (\w+)/.exec(detail);
    return scan?.[1] && scan[1] !== 'CONSTANT' ? [{ name: scan[1], how: '' }] : [];
  });
}

function withoutLeadingComments(sql: string): string {
  return sql.replace(/^(?:\s+|--[^\n]*(?:\n|$)|\/\*[\s\S]*?(?:\*\/|$))*/, '');
}

/**
 * The statements of `sql`, split at the semicolons outside quotes, identifiers and comments. A `CREATE TRIGGER`
 * body is split too; its inner statements then fail to explain and are reported, never passed unchecked.
 */
function splitStatements(sql: string): string[] {
  const statements: string[] = [];
  let start = 0;
  for (let i = 0; i < sql.length; i = afterToken(sql, i)) {
    if (sql[i] === ';') {
      statements.push(sql.slice(start, i));
      start = i + 1;
    }
  }
  statements.push(sql.slice(start));
  return statements.filter((statement) => withoutLeadingComments(statement) !== '');
}

const CLOSING: Readonly<Record<string, string>> = { "'": "'", '"': '"', '`': '`', '[': ']', '--': '\n', '/*': '*/' };

/** Where the token at `i` ends: past a whole quoted run or comment, else the next character. */
function afterToken(sql: string, i: number): number {
  const opener = [sql.slice(i, i + 2), sql.charAt(i)].find((candidate) => Object.hasOwn(CLOSING, candidate));
  if (opener === undefined) return i + 1;
  const closer = CLOSING[opener] ?? '';
  const end = sql.indexOf(closer, i + opener.length); // a doubled quote is two quoted runs back to back
  return end === -1 ? sql.length : end + closer.length;
}

/**
 * Runs `work` while measuring how long it holds up the event loop. A 1 ms interval timer records the gap between
 * its firings, and the time from its last firing to the end of the work closes the record, so a synchronous block
 * is measured without waiting on any timer. The p99 is weighted by time, not by turns: it is the gap length below
 * which 99% of the elapsed time was spent, so a block hidden among many short gaps still shows.
 */
async function measureLag<T>(work: () => T | Promise<T>): Promise<{ result: T; lagP99: number }> {
  const gaps: number[] = [];
  let last = performance.now();
  const probe = setInterval(() => {
    const now = performance.now();
    gaps.push(now - last);
    last = now;
  }, 1);
  try {
    const result = await work();
    gaps.push(performance.now() - last);
    return { result, lagP99: timeWeightedP99(gaps) };
  } finally {
    clearInterval(probe); // also when work throws, so the probe never outlives the test
  }
}

/** The gap length below which 99% of the summed time of `gaps` lies. */
function timeWeightedP99(gaps: readonly number[]): number {
  const sorted = [...gaps].sort((a, b) => a - b);
  const total = sorted.reduce((sum, gap) => sum + gap, 0);
  let covered = 0;
  for (const gap of sorted) {
    covered += gap;
    if (covered >= total * 0.99) return gap;
  }
  return 0;
}
