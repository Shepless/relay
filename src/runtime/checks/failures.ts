/**
 * What failed in a test run, found in its whole output (tiktok, 2026-11-30: `make test` runs the backend tests, then
 * the frontend's, then a build; the one failing test was 40,000 characters before the end, and its builder, given only
 * the end, could not find it). The common reporters are read: pytest's `FAILED …` lines and `=== FAILURES ===`
 * sections, vitest's and jest's `FAIL` and `×` lines, mocha's numbered failures, node:test's `not ok`, TypeScript's
 * `error TS…`, and the `make: *** [target]` line that says which target stopped. The names and the count of failures
 * come from this one reading.
 */
export interface TestFailures {
  /** Each failing test (or error) by its name, as its reporter wrote it, first seen first. */
  names: string[];
  /** The block of output for each, where the reporter wrote one. */
  blocks: string[];
  /** The make target that stopped, when the command was make. */
  target?: string;
  /** The tests that passed, as the reporter last counted them. */
  passed?: number;
  /** The tests that failed: the failures named, else as the reporter last counted them. */
  failed?: number;
}

const strip = (text: string) => text.replace(/\x1b\[[0-9;]*[A-Za-z]/g, '').replace(/\r/g, '');
const unique = (list: string[]) => [...new Set(list.map((name) => name.trim()).filter(Boolean))];
const BLOCK_LINES = 40;

export function testFailures(raw: string): TestFailures {
  const output = strip(raw);
  const lines = output.split('\n');
  const names: string[] = [];
  const blocks: string[] = [];
  // pytest: "FAILED tests/unit/test_x.py::test_y - AssertionError: …"
  for (const match of output.matchAll(/^FAILED (\S+)(?: - (.*))?$/gm)) {
    names.push(match[1]);
  }
  // pytest's sections: "____ test_y ____" under "=== FAILURES ===", up to the next section
  const failuresAt = lines.findIndex((line) => /^=+ (FAILURES|ERRORS) =+$/.test(line));
  if (failuresAt >= 0) {
    let current: string[] = [];
    for (const line of lines.slice(failuresAt + 1)) {
      if (/^=+ .* =+$/.test(line)) {
        break;
      }
      if (/^_{3,} .+ _{3,}$/.test(line) && current.length) {
        blocks.push(current.slice(0, BLOCK_LINES).join('\n'));
        current = [];
      }
      current.push(line);
    }
    if (current.length) {
      blocks.push(current.slice(0, BLOCK_LINES).join('\n'));
    }
  }
  // vitest and jest: " FAIL  src/x.test.ts > suite > test" and " × test name" (or "✕")
  for (const match of output.matchAll(/^\s*FAIL\s+(.+)$/gm)) {
    names.push(match[1]);
  }
  for (const match of output.matchAll(/^\s*[×✕]\s+(.+?)(?:\s+\d+ms)?$/gm)) {
    names.push(match[1]);
  }
  // mocha: "  1) suite\n       test:" with its error under it
  for (const [at, line] of lines.entries()) {
    const numbered = /^\s{2}(\d+)\) (.+)$/.exec(line);
    if (numbered && lines[at + 1] && /^\s{5,}\S/.test(lines[at + 1])) {
      names.push(`${numbered[2].trim()} ${lines[at + 1].trim().replace(/:$/, '')}`);
      blocks.push(lines.slice(at, at + BLOCK_LINES).join('\n'));
    }
  }
  // node:test and TAP: "not ok 3 - name"
  for (const match of output.matchAll(/^\s*not ok \d+ - (.+)$/gm)) {
    names.push(match[1]);
  }
  // TypeScript: "src/x.ts(3,5): error TS2322: …" or "src/x.ts:3:5 - error TS2322: …"
  for (const match of output.matchAll(/^(\S+?(?:\(\d+,\d+\)|:\d+:\d+)):? -? ?error (TS\d+: .+)$/gm)) {
    names.push(`${match[1]} ${match[2]}`);
  }
  const target = [...output.matchAll(/^make(?:\[\d+\])?: \*\*\* \[([^\]]+)\] Error \d+/gm)].at(0)?.[1];
  const last = (pattern: RegExp): number | undefined => {
    const found = [...output.matchAll(pattern)].at(-1);
    return found ? Number(found[1]) : undefined;
  };
  const passed = last(/(\d+)\s+passing\b/g) ?? last(/(\d+)\s+passed\b/g) ?? last(/^#\s*pass\s+(\d+)/gm);
  const counted = last(/(\d+)\s+failing\b/g) ?? last(/(\d+)\s+failed\b/g) ?? last(/^#\s*fail\s+(\d+)/gm);
  const named = unique(names);
  // (the failures named are the count when there are any: the names and the number come from the same reading)
  const failed = named.length ? named.length : counted ?? (passed !== undefined ? 0 : undefined);
  return { names: named, blocks: blocks.filter((block) => block.trim()), ...(target ? { target } : {}), ...(passed !== undefined ? { passed } : {}), ...(failed !== undefined ? { failed } : {}) };
}

/**
 * What a builder is given of a failing run, in this order: the failing tests by name with their blocks; then, as a
 * fallback, the start and the end of the output; and the file that holds all of it. Kept under `max` characters.
 */
export function failureReport(raw: string, file: string | undefined, max = 6000): string {
  const output = strip(raw);
  const found = testFailures(output);
  const parts: string[] = [];
  if (found.names.length) {
    parts.push(`What failed (${found.names.length}):\n${found.names.slice(0, 20).map((name) => `- ${name}`).join('\n')}`);
  }
  if (found.target) {
    parts.push(`make stopped at its target \`${found.target}\`.`);
  }
  if (found.blocks.length) {
    parts.push(`Where each failed:\n\n${found.blocks.join('\n\n').slice(0, Math.floor(max / 2))}`);
  }
  const used = parts.join('\n\n').length;
  const room = Math.max(800, max - used - 400);
  const head = output.slice(0, Math.floor(room / 3)).trimEnd();
  const tail = output.slice(-Math.floor((room * 2) / 3)).trimStart();
  parts.push(output.length <= room ? `The output:\n\n${output.trim()}` : `The start of the output:\n\n${head}\n\n…\n\nThe end of the output:\n\n${tail}`);
  if (file) {
    parts.push(`The whole output is in ${file}: read it there when what failed is not above.`);
  }
  return parts.join('\n\n');
}
