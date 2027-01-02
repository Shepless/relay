import { expect, test } from 'vitest';
import {
  ENGINEERING_LIMITS, engineeringStandards, renderEngineeringStandards, SchemaError, subsystemOwners,
  type EngineeringStandard, type SubsystemOwner,
} from './index';

test('standards-meter counts the complete escaped host and project table once', () => {
  const host: EngineeringStandard = { do: 'a\\|b', dont: '<x>' };
  const local = { do: '**one**', dont: '[two] & `three`' };
  const markdown = [
    '| Do | Don’t |', '| --- | --- |',
    String.raw`| a\\\|b | \<x\> |`,
    '| \\*\\*one\\*\\* | \\[two\\] \\& \\`three\\` |',
  ].join('\n');
  expect(renderEngineeringStandards([host], [local])).toEqual({ markdown, tokens: Math.ceil(markdown.length / 4), warning: false });
  expect(renderEngineeringStandards([], [])).toEqual({ markdown: '', tokens: 0, warning: false });

  // Header plus eight 496-character rows is exactly 999 tokens. One escaped pipe crosses the threshold.
  const boundary = { do: 'a'.repeat(244), dont: 'b'.repeat(244) };
  const seven = Array.from({ length: 7 }, () => boundary);
  expect(renderEngineeringStandards(seven, [boundary])).toMatchObject({ tokens: 999, warning: false });
  expect(renderEngineeringStandards(seven, [{ ...boundary, do: '|' + boundary.do.slice(1) }]))
    .toMatchObject({ tokens: 1_000, warning: true });

  const full = { do: 'a'.repeat(ENGINEERING_LIMITS.cell), dont: 'b'.repeat(ENGINEERING_LIMITS.cell) };
  const rows = Array.from({ length: ENGINEERING_LIMITS.standards }, () => full);
  const large = renderEngineeringStandards(rows, [local]);
  expect(large.warning).toBe(true);
  expect(large.markdown.split('\n')).toHaveLength(rows.length + 3);
  expect(large.tokens).toBe(Math.ceil(large.markdown.length / 4));
  expect(() => renderEngineeringStandards([...rows, local], [])).toThrow(SchemaError);
  for (const value of [' ', 'a\nb', 'a\rb', 'a\u2028b', full.do + 'a']) {
    expect(engineeringStandards.safeParse([{ ...host, dont: value }]).ok).toBe(false);
  }
  expect(engineeringStandards.safeParse(rows.map(() => ({ do: '界'.repeat(full.do.length), dont: '界'.repeat(full.dont.length) }))).ok).toBe(false);
});

test('owner-validation accepts literal calls and imports and rejects unsafe or ambiguous definitions', () => {
  const root = { path: 'src/', forbiddenPatterns: ['fetch(', 'Date.now()', 'Math.random()', 'new Date()', 'import node:fs'] };
  const owner: SubsystemOwner = {
    id: 'db', job: 'Database connections', paths: ['src/core/', 'tools/setup.ts'],
    protectedPatterns: ['new DatabaseSync(', 'db.connect('], pureRoots: [root],
  };
  const valid = (changes: Record<string, unknown>) => subsystemOwners.safeParse([{ ...owner, ...changes }]).ok;
  expect(subsystemOwners.parse([owner])).toEqual([owner]);
  for (const path of ['', '/src/', 'C:/src/', 'C:\\src', '../src/', 'a/../b/', 'a//b', '.git/config', './src/', 'a\0b']) {
    expect(valid({ paths: ['src/', path] }), path).toBe(false);
    expect(valid({ pureRoots: [{ ...root, path }] }), path).toBe(false);
  }
  const hyphenated = 'import ' + 'a-'.repeat(75) + 'b';
  expect(valid({ protectedPatterns: [hyphenated] })).toBe(true);
  for (const value of ['', '.*', '/foo/i', 'a..b(', 'fetch(x)', 'import ', 'import fs.*', 'import ---', hyphenated + ';', 'new (']) {
    expect(valid({ protectedPatterns: [value] }), value).toBe(false);
    expect(valid({ pureRoots: [{ ...root, forbiddenPatterns: [value] }] }), value).toBe(false);
  }
  for (const changes of [
    { id: '' }, { job: ' ' }, { paths: [] }, { paths: ['a', 'a'] }, { protectedPatterns: [] },
    { pureRoots: [{ ...root, forbiddenPatterns: [] }] }, { counts: [0] },
  ]) expect(valid(changes)).toBe(false);
  // The database holds 256 bytes of a job, so 120 characters of non-English text do not all fit.
  expect(valid({ job: '界'.repeat(85) })).toBe(true);
  expect(valid({ job: '界'.repeat(86) })).toBe(false);
  expect(valid({ job: 'j'.repeat(120) })).toBe(true);
  expect(valid({ id: '界'.repeat(43) })).toBe(false);
  for (const changes of [{ job: 'Other' }, { id: 'other' }]) {
    expect(subsystemOwners.safeParse([owner, { ...owner, ...changes }]).ok).toBe(false);
  }
});
