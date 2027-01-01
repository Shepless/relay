import { expect, test } from 'vitest';
import { excerptFailures, extractHighlights } from './log-excerpt';

const numbered = (prefix: string, count: number): string[] => Array.from({ length: count }, (_, index) => `${prefix} ${index}`);

test('output within the budget is returned untouched', () => {
  expect(excerptFailures('ok\n\u001b[31mFAIL\u001b[0m x\n', 100)).toBe('ok\n\u001b[31mFAIL\u001b[0m x\n');
});

test('an early failing backend test survives 200+ lines of passing frontend build after it', () => {
  const log = [
    ...numbered('[guards] ok', 20),
    ' FAIL  backend/orders.test.ts > totals > adds tax',
    'AssertionError: expected 12 to be 13',
    '  at orders.test.ts:42:7',
    ...numbered('[backend] pass', 300),
    ...numbered('[frontend] vite built chunk', 250),
    '[frontend] build complete',
    '',
  ].join('\n');
  const excerpt = excerptFailures(log, 2_000);
  expect(excerpt.length).toBeLessThanOrEqual(2_000);
  expect(excerpt).toContain('FAIL  backend/orders.test.ts > totals > adds tax');
  expect(excerpt).toContain('AssertionError: expected 12 to be 13');
  expect(excerpt).toMatch(/… \d+ lines omitted …/);
  expect(excerpt.endsWith('[frontend] build complete\n')).toBe(true);
});

test('overlapping failure contexts merge into one block, with colour codes stripped', () => {
  const log = [...numbered('pass', 400), '\u001b[31mFAIL\u001b[0m a', 'Error: boom', 'TypeError: x is undefined', ...numbered('pass', 400)].join('\n');
  const excerpt = excerptFailures(log, 1_500);
  expect(excerpt).not.toContain('\u001b');
  expect(excerpt.match(/FAIL a/g)).toHaveLength(1);
  expect(excerpt.match(/Error: boom/g)).toHaveLength(1);
  expect(excerpt.match(/lines omitted/g)).toHaveLength(2);
});

test('many failure blocks never push the output past the budget', () => {
  const log = Array.from({ length: 200 }, (_, index) => `FAIL test ${index}: ${'x'.repeat(80)}`).join('\n');
  const excerpt = excerptFailures(log, 3_000);
  expect(excerpt.length).toBeLessThanOrEqual(3_000);
  expect(excerpt).toContain('FAIL test 0:');
  expect(excerpt).toContain('FAIL test 199:');
});

test('a small budget (many failing checks sharing 4 KB) still keeps the failure and the end, and a long line fits', () => {
  const log = [...numbered('pass', 100), `Error: ${'z'.repeat(400)}`, ...numbered('pass', 100), 'done'].join('\n');
  const excerpt = excerptFailures(log, 250);
  expect(excerpt.length).toBeLessThanOrEqual(250);
  expect(excerpt).toContain('Error: zzz');
  expect(excerpt.endsWith('done')).toBe(true);
});

test('output over budget only because of colour codes is returned whole without them', () => {
  expect(excerptFailures('a\n\u001b[31mFAIL\u001b[0m b\nc', 12)).toBe('a\nFAIL b\nc');
});

test('a log with no failure marker keeps its start and its end', () => {
  const excerpt = excerptFailures([...numbered('line', 2_000), 'done'].join('\n'), 1_500);
  expect(excerpt.startsWith('line 0\n')).toBe(true);
  expect(excerpt.endsWith('done')).toBe(true);
  expect(excerpt.length).toBeLessThanOrEqual(1_500);
});

test('passing summaries such as "0 failed" are not mistaken for failures', () => {
  const log = [...numbered('noise', 300), 'Tests  12 passed, 0 failed, 0 errors', ...numbered('noise', 300)].join('\n');
  expect(excerptFailures(log, 1_500)).not.toContain('0 failed');
});

test('a single very long line is cut and still within budget', () => {
  const excerpt = excerptFailures(`Error: ${'y'.repeat(50_000)}\nlast`, 1_000);
  expect(excerpt.length).toBeLessThanOrEqual(1_000);
  expect(excerpt.endsWith('last')).toBe(true);
});

test('one huge line without a newline keeps most of the budget rather than 300 characters', () => {
  const excerpt = excerptFailures('x'.repeat(30_000), 12_000);
  expect(excerpt.length).toBeGreaterThan(11_000);
  expect(excerpt.length).toBeLessThanOrEqual(12_000);
});

test('a runner verdict outranks the bare `Error:` lines a passing test of an error path prints', () => {
  const noisy = Array.from({ length: 20 }, (_, index) => [`Error: expected rejection ${index}`, ...numbered('pass', 10)]).flat();
  const excerpt = excerptFailures([...noisy, '--- FAIL: TestAddsTax (0.00s)', ...numbered('pass', 200)].join('\n'), 1_500);
  expect(excerpt).toContain('--- FAIL: TestAddsTax (0.00s)');
});

test('extractHighlights prefers runner verdicts, strips ANSI, falls back cleanly, and bounds results', () => {
  const vitest = [
    'Error: expected rejection during happy test',
    '\u001b[31mFAIL\u001b[0m src/a.test.ts > adds tax',
    'AssertionError: expected 12 to be 13',
    'FAIL src/a.test.ts > adds tax',
    '✗ src/b.test.ts > subtracts tax',
    'error TS2322: bad type',
    '--- FAIL: TestGo (0.01s)',
    'not ok 4 - extra',
  ].join('\n');
  expect(extractHighlights(vitest, 5)).toEqual([
    'FAIL src/a.test.ts > adds tax',
    'AssertionError: expected 12 to be 13',
    '✗ src/b.test.ts > subtracts tax',
    'error TS2322: bad type',
    '--- FAIL: TestGo (0.01s)',
  ]);
  expect(extractHighlights('noise\nError: missing config\nmore', 5)).toEqual(['Error: missing config']);
  expect(extractHighlights('… 12 lines omitted …\nfetcher broke\nsecond line', 2)).toEqual(['fetcher broke', 'second line']);
});
