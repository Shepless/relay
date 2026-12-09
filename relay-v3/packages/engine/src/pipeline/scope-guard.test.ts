import { expect, test } from 'vitest';
import { checkRepairScope, pathsIn, type ScopeInput } from './scope-guard';

const scope = (patch: Partial<ScopeInput>): ScopeInput => ({
  changed: [], buildFiles: ['src/app.ts', 'src/app.test.ts'], planPaths: ['docs/'], failurePaths: [], failureKind: 'tests_failed', failureText: 'Step test failed', ...patch,
});

test('a repair within the build, the plan or the failure is in scope', () => {
  expect(checkRepairScope(scope({ changed: ['src/app.ts', 'src/app.test.ts', 'docs/guide.md'] }))).toEqual({ kind: 'ok' });
  // a test the failure names is implicated, so a repair may change it
  expect(checkRepairScope(scope({ changed: ['src/other.test.ts'], failurePaths: ['src/other.test.ts'] }))).toEqual({ kind: 'ok' });
  // a trace naming the absolute path still implicates the relative one
  expect(checkRepairScope(scope({ changed: ['src/other.test.ts'], failurePaths: ['home/ci/repo/src/other.test.ts'] }))).toEqual({ kind: 'ok' });
});

test('editing unrelated test files on a timeout or flaky failure blocks the repair', () => {
  expect(checkRepairScope(scope({ changed: ['src/app.ts', 'src/slow.test.ts'], failureText: 'Test timed out in 5000ms' })))
    .toEqual({ kind: 'block', unrelated: ['src/slow.test.ts'], reason: expect.stringContaining('timeout or flaky') });
  expect(checkRepairScope(scope({ changed: ['tests/test_api.py'], failureKind: 'timed_out', failureText: '' })))
    .toMatchObject({ kind: 'block', reason: expect.stringContaining('timeout or flaky') });
  expect(checkRepairScope(scope({ changed: ['src/x.spec.tsx'], failureText: 'a flaky assertion' }))).toMatchObject({ kind: 'block' });
});

test('editing unimplicated unrelated test files blocks the repair on any failure', () => {
  expect(checkRepairScope(scope({ changed: ['pkg/other_test.go'] })))
    .toEqual({ kind: 'block', unrelated: ['pkg/other_test.go'], reason: expect.stringContaining('does not implicate') });
  expect(checkRepairScope(scope({ changed: ['src/__tests__/util.ts'] }))).toMatchObject({ kind: 'block' });
});

test('a test beside an in-scope implementation file is related: a review repair may update it', () => {
  const review = scope({ failureKind: null, failureText: 'the reviewer gave changes_needed', failurePaths: ['src/util.ts'] });
  expect(checkRepairScope({ ...review, changed: ['src/util.ts', 'src/util.test.ts', 'src/__tests__/util.ts'] })).toEqual({ kind: 'ok' });
  expect(checkRepairScope({ ...review, changed: ['pkg/user_test.go'], planPaths: ['pkg/user.go'] })).toEqual({ kind: 'ok' });
  // a trace's absolute prefix still pairs them, and a root file never pairs with another folder's test
  expect(checkRepairScope({ ...review, changed: ['src/util.test.ts'], failurePaths: ['/ci/repo/src/util.ts'] })).toEqual({ kind: 'ok' });
  expect(checkRepairScope({ ...review, changed: ['lib/util.test.ts'] })).toMatchObject({ kind: 'warn' });
});

test('unknown test files after a review only warn, but block on a failed check', () => {
  const unknown = ['lib/other.test.ts'];
  expect(checkRepairScope(scope({ changed: unknown, failureKind: null, failureText: 'the reviewer gave changes_needed' }))).toEqual({ kind: 'warn', unrelated: unknown });
  expect(checkRepairScope(scope({ changed: unknown, failureKind: 'tests_failed' }))).toMatchObject({ kind: 'block' });
  expect(checkRepairScope(scope({ changed: unknown, failureKind: null, failureText: 'flaky on CI' }))).toMatchObject({ kind: 'block' });
});

test('1–4 unrelated source files warn (the slice is reviewed again); 5 or more block', () => {
  const files = (n: number) => Array.from({ length: n }, (_, i) => `lib/f${i}.ts`);
  expect(checkRepairScope(scope({ changed: ['src/app.ts', ...files(1)] }))).toEqual({ kind: 'warn', unrelated: ['lib/f0.ts'] });
  expect(checkRepairScope(scope({ changed: files(4) }))).toEqual({ kind: 'warn', unrelated: files(4) });
  expect(checkRepairScope(scope({ changed: files(5) }))).toEqual({ kind: 'block', unrelated: files(5), reason: 'The repair changed 5 files unrelated to the slice' });
});

test('pathsIn reads the file paths a plan, a trace or a finding names', () => {
  expect(pathsIn('Edit `packages/engine/src/a.ts` and ./docs/b.md; see src/c.test.ts:12:4, v1.2.3 and https://x.io/y.html'))
    .toEqual(['packages/engine/src/a.ts', 'docs/b.md', 'src/c.test.ts']);
});
