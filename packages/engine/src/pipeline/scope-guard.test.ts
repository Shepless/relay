import { expect, test } from 'vitest';
import { checkRepairScope, pathsIn, type ScopeInput } from './scope-guard';

const scope = (patch: Partial<ScopeInput>): ScopeInput => ({
  changed: [], buildFiles: ['src/app.ts', 'src/app.test.ts'], planPaths: ['docs/'], failurePaths: [], failureKind: 'tests_failed', failureText: 'Step test failed', auditor: 'none', ...patch,
});

test('a repair within the build, the plan or the failure is in scope, including subfolder suffixes and named directories', () => {
  expect(checkRepairScope(scope({ changed: ['src/app.ts', 'src/app.test.ts', 'docs/guide.md'] }))).toEqual({ kind: 'ok' });
  // a test the failure names is implicated, so a repair may change it
  expect(checkRepairScope(scope({ changed: ['src/other.test.ts'], failurePaths: ['src/other.test.ts'] }))).toEqual({ kind: 'ok' });
  // a trace naming the absolute path still implicates the relative one
  expect(checkRepairScope(scope({ changed: ['src/other.test.ts'], failurePaths: ['home/ci/repo/src/other.test.ts'] }))).toEqual({ kind: 'ok' });
  // a trace printed from a subfolder/Makefile matches the repo-relative path it suffixes
  expect(checkRepairScope(scope({ changed: ['backend/tests/unit/foo.py', 'pkg/scripts/x.test.mjs'], failurePaths: ['tests/unit/foo.py', 'scripts/x.test.mjs'] }))).toEqual({ kind: 'ok' });
  // explicit relative directory paths named in plans or findings authorize files inside them (without polluting implementation pairing)
  const dirPaths = pathsIn('Update `packages/web/src/components/` and ./packages/engine/src/pipeline/.');
  expect(checkRepairScope(scope({ changed: ['packages/web/src/components/Button.tsx'], planPaths: dirPaths }))).toEqual({ kind: 'ok' });
  expect(checkRepairScope(scope({ changed: ['packages/web/src/components-extra/Button.tsx'], planPaths: dirPaths, auditor: 'review' }))).toEqual({ kind: 'warn', unrelated: ['packages/web/src/components-extra/Button.tsx'] });
});

test('editing unrelated test files on a timeout or flaky failure blocks the repair under both auditors', () => {
  expect(checkRepairScope(scope({ changed: ['src/app.ts', 'src/slow.test.ts'], failureText: 'Test timed out in 5000ms', auditor: 'review' })))
    .toEqual({ kind: 'block', unrelated: ['src/slow.test.ts'], reason: expect.stringContaining('timeout or flaky') });
  expect(checkRepairScope(scope({ changed: ['tests/test_api.py'], failureKind: 'timed_out', failureText: '', auditor: 'review' })))
    .toMatchObject({ kind: 'block', reason: expect.stringContaining('timeout or flaky') });
  expect(checkRepairScope(scope({ changed: ['src/x.spec.tsx'], failureText: 'a flaky assertion', auditor: 'none' })))
    .toMatchObject({ kind: 'block', reason: expect.stringContaining('timeout or flaky') });
});

test('unrelated test edits block when auditor is none and warn when auditor is review', () => {
  expect(checkRepairScope(scope({ changed: ['pkg/other_test.go'], auditor: 'none' })))
    .toEqual({ kind: 'block', unrelated: ['pkg/other_test.go'], reason: expect.stringContaining('pkg/other_test.go') });
  expect(checkRepairScope(scope({ changed: ['src/__tests__/util.ts'], failureKind: null, failureText: 'no review', auditor: 'none' })))
    .toEqual({ kind: 'block', unrelated: ['src/__tests__/util.ts'], reason: expect.stringContaining('src/__tests__/util.ts') });
  expect(checkRepairScope(scope({ changed: ['pkg/other_test.go'], auditor: 'review' }))).toEqual({ kind: 'warn', unrelated: ['pkg/other_test.go'] });
  expect(checkRepairScope(scope({ changed: ['src/__tests__/util.ts'], auditor: 'review' }))).toEqual({ kind: 'warn', unrelated: ['src/__tests__/util.ts'] });
});

test('a test beside an in-scope implementation file is related: a review repair may update it', () => {
  const review = scope({ failureKind: null, failureText: 'the reviewer gave changes_needed', failurePaths: ['src/util.ts'], auditor: 'review' });
  expect(checkRepairScope({ ...review, changed: ['src/util.ts', 'src/util.test.ts', 'src/__tests__/util.ts'] })).toEqual({ kind: 'ok' });
  expect(checkRepairScope({ ...review, changed: ['pkg/user_test.go'], planPaths: ['pkg/user.go'] })).toEqual({ kind: 'ok' });
  // a trace's absolute prefix still pairs them, and a root file never pairs with another folder's test
  expect(checkRepairScope({ ...review, changed: ['src/util.test.ts'], failurePaths: ['/ci/repo/src/util.ts'] })).toEqual({ kind: 'ok' });
  expect(checkRepairScope({ ...review, changed: ['lib/util.test.ts'] })).toMatchObject({ kind: 'warn' });
});

test('unrelated source files block when auditor is none and warn under review without a file-count cliff', () => {
  const files = (n: number) => Array.from({ length: n }, (_, i) => `lib/f${i}.ts`);
  expect(checkRepairScope(scope({ changed: ['src/app.ts', ...files(1)], auditor: 'none' })))
    .toEqual({ kind: 'block', unrelated: ['lib/f0.ts'], reason: expect.stringContaining('lib/f0.ts') });
  expect(checkRepairScope(scope({ changed: ['lib/a.ts', 'lib/b.ts'], failureKind: null, auditor: 'none' })))
    .toEqual({ kind: 'block', unrelated: ['lib/a.ts', 'lib/b.ts'], reason: expect.stringContaining('lib/a.ts, lib/b.ts') });
  expect(checkRepairScope(scope({ changed: ['src/app.ts', ...files(1)], auditor: 'review' }))).toEqual({ kind: 'warn', unrelated: ['lib/f0.ts'] });
  expect(checkRepairScope(scope({ changed: files(5), auditor: 'review' }))).toEqual({ kind: 'warn', unrelated: files(5) });
  expect(checkRepairScope(scope({ changed: files(12), auditor: 'review' }))).toEqual({ kind: 'warn', unrelated: [...files(12)].sort() });
});

test('pathsIn reads the file and explicit relative directory paths a plan, a trace or a finding names', () => {
  expect(pathsIn('Edit `packages/engine/src/a.ts` and ./docs/b.md; see src/c.test.ts:12:4, v1.2.3 and https://x.io/y.html'))
    .toEqual(['packages/engine/src/a.ts', 'docs/b.md', 'src/c.test.ts']);
  expect(pathsIn('Touch `packages/web/src/components/`, ./src/utils/., and ignore tests/, /abs/dir/sub/, https://x.io/a/b/, 2026/12/20/, and/or, src/env/.env, src/a/../b'))
    .toEqual(['packages/web/src/components/', 'src/utils/']);
});
