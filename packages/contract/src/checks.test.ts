import { describe, expect, test } from 'vitest';
import { formatCheckLabel, MAX_PROJECT_CHECKS, normalizeCheckCwd, normalizeCheckName, normalizeProjectChecks, selectChecksForDiff, selectProjectChecks, type ProjectCheck } from './index';

test.each([
  [undefined, '.'], [null, '.'], ['', '.'], ['.', '.'], ['./game/', 'game'], ['ticket fetcher', 'ticket fetcher'], ['a/./b', 'a/b'],
])('normalizes the check folder %j to %j', (raw, cwd) => {
  expect(normalizeCheckCwd(raw)).toEqual({ ok: true, cwd });
});

test.each(['/abs', '..', 'a/../b', 'a\\b', 'a\0b', 'a//b', '//', './/a'])('refuses the check folder %j', (raw) => {
  expect(normalizeCheckCwd(raw)).toMatchObject({ ok: false });
});
test('normalizes a list of checks in order, folders and commands trimmed', () => {
  expect(normalizeProjectChecks([{ command: ' npm test ' }, { cwd: './ticket fetcher/', command: 'npm run lint' }]))
    .toEqual({ ok: true, checks: [{ cwd: '.', command: 'npm test' }, { cwd: 'ticket fetcher', command: 'npm run lint' }] });
});

test.each([
  ['an empty command', [{ command: '  ' }]],
  ['a folder leaving the repository', [{ cwd: '../x', command: 'true' }]],
  ['a repeated check', [{ command: 'true' }, { cwd: '.', command: 'true' }]],
  ['too many checks', Array.from({ length: MAX_PROJECT_CHECKS + 1 }, (_, i) => ({ command: `c${i}` }))],
])('refuses %s', (_, inputs) => {
  expect(normalizeProjectChecks(inputs)).toMatchObject({ ok: false });
});

test('the same command in two folders is two checks, labelled by folder', () => {
  const result = normalizeProjectChecks([{ cwd: 'game', command: 'npm test' }, { cwd: 'ticket fetcher', command: 'npm test' }]);
  expect(result.ok && result.checks.map(formatCheckLabel)).toEqual(['game: npm test', 'ticket fetcher: npm test']);
  expect(formatCheckLabel({ cwd: '.', command: 'npm run check' })).toBe('npm run check');
});

describe('selectChecksForDiff', () => {
  const root: ProjectCheck = { cwd: '.', command: 'lint root' };
  const game: ProjectCheck = { cwd: 'game', command: 'npm run lint' };
  const fetcher: ProjectCheck = { cwd: 'ticket fetcher', command: 'npm test' };
  const select = (checks: ProjectCheck[], files?: string[]) => selectChecksForDiff(checks, files);

  test('no checks select nothing, and a lone check always runs whatever the diff', () => {
    expect(select([], ['a.ts'])).toEqual({ selected: [], skipped: [], reason: 'none' });
    expect(select([game], ['elsewhere/a.ts'])).toEqual({ selected: [game], skipped: [], reason: 'single' });
  });

  test.each([[undefined], [[]]])('an unknown or empty diff (%j) runs every check', (files) => {
    expect(select([game, fetcher], files)).toEqual({ selected: [game, fetcher], skipped: [], reason: 'unknown_diff' });
  });

  test('a diff inside one folder runs that folder and the root checks, and skips the rest', () => {
    expect(select([root, game, fetcher], ['./ticket fetcher/src/a.test.ts', 'ticket fetcher/b.ts'])).toEqual({ selected: [root, fetcher], skipped: [game], reason: 'scoped' });
  });

  test.each([['package.json'], ['.github/workflows/ci.yml'], ['shared/utils.ts']])('a shared file (%s) beside a folder change runs every check', (shared) => {
    expect(select([game, fetcher], ['game/a.ts', shared])).toMatchObject({ selected: [game, fetcher], skipped: [], reason: 'shared_files' });
  });

  test('a folder never claims a sibling that merely starts with its name', () => {
    expect(select([game, fetcher], ['gameplay/a.ts', 'game-old/b.ts'])).toMatchObject({ reason: 'shared_files' });
    expect(select([game, fetcher], ['game/sub/a.ts'])).toMatchObject({ selected: [game], skipped: [fetcher], reason: 'scoped' });
  });

  test('root checks alone cannot scope a diff: every file is shared', () => {
    expect(select([root, { cwd: '.', command: 'other' }], ['a.ts'])).toMatchObject({ reason: 'shared_files' });
  });
});

test.each([
  [undefined, null], [null, null], ['', null], ['  ', null], [' Unit-1 ', 'unit-1'], ['e2e_web', 'e2e_web'], ['a'.repeat(32), 'a'.repeat(32)],
])('normalizes the check name %j to %j', (raw, name) => {
  expect(normalizeCheckName(raw)).toEqual({ ok: true, name });
});

test.each(['two words', '-lead', '_lead', 'a/b', 'a'.repeat(33)])('refuses the check name %j', (raw) => {
  expect(normalizeCheckName(raw)).toMatchObject({ ok: false });
});

test('a check name is optional, trimmed and lowercased; an unnamed check is kept exactly as before', () => {
  expect(normalizeProjectChecks([{ command: 'a', name: ' Unit-1 ' }, { command: 'b', name: null }, { command: 'c', name: '  ' }, { command: 'd' }])).toStrictEqual({
    ok: true, checks: [{ cwd: '.', command: 'a', name: 'unit-1' }, { cwd: '.', command: 'b' }, { cwd: '.', command: 'c' }, { cwd: '.', command: 'd' }],
  });
  for (const name of ['two words', '-lead', 'a'.repeat(33)]) expect(normalizeProjectChecks([{ command: 'a', name }]).ok, name).toBe(false);
});

test('a step that names checks runs those, in the project\'s order; one that names none runs them all', () => {
  const checks: ProjectCheck[] = [{ cwd: '.', command: 'lint', name: 'lint' }, { cwd: '.', command: 'other' }, { cwd: 'web', command: 'test', name: 'unit' }];
  expect(selectProjectChecks(checks)).toEqual(checks);
  expect(selectProjectChecks(checks, [])).toEqual(checks);
  expect(selectProjectChecks(checks, [' Unit ', 'LINT'])).toEqual([checks[0], checks[2]]);
  expect(selectProjectChecks(checks, ['e2e'])).toEqual([]);
});
