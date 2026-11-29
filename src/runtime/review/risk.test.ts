import * as assert from 'node:assert/strict';
import { effortFor, higherTier, riskOf } from './risk';

const files = (...paths: [string, number?][]) => ({ files: paths.map(([path, lines = 10]) => ({ path, added: lines, removed: 0 })) });

suite('How big a check a slice gets (riskOf, one test per row of its table)', () => {
  test('small: at most 3 files and 150 lines, no path rule, no UI file, nothing risky', () => {
    assert.equal(riskOf(files(['notes/tags.js', 60], ['notes/tags.test.js', 40])).tier, 'small');
    assert.equal(riskOf(files(['a.js', 50], ['b.js', 50], ['c.js', 50])).tier, 'small');
    // (before the build only its lanes are known: nothing in them asks for more)
    assert.equal(riskOf({ files: [{ path: 'notes/**' }], planned: true }).tier, 'small');
  });

  test('normal: anything else that is not UI or risky (more files or lines, no tests, or more reviewers named)', () => {
    assert.deepEqual(riskOf(files(['a.js'], ['b.js'], ['c.js'], ['d.js'])), { tier: 'normal', why: '4 files changed' });
    assert.deepEqual(riskOf(files(['a.js', 151])), { tier: 'normal', why: '151 lines changed' });
    assert.deepEqual(riskOf(files(['a.js']), { noTests: true }), { tier: 'normal', why: 'not proven by tests' });
    assert.equal(riskOf(files(['a.js']), { namedReviewers: 2 }).tier, 'normal');
  });

  test('ui: any UI file changed, or a file in the project\'s own UI areas', () => {
    assert.deepEqual(riskOf(files(['notes/app.js'], ['notes/index.html'])), { tier: 'ui', why: 'notes/index.html is seen on screen' });
    assert.equal(riskOf(files(['webview/app/shell/Home.tsx'])).tier, 'ui');
    assert.equal(riskOf(files(['app/look.js']), { uiPaths: ['app'] }).tier, 'ui');
    assert.equal(riskOf({ files: [{ path: 'webview/**' }], planned: true }).tier, 'ui');
  });

  test('risky: a path rule names reviewers, a money, data, settings or security file, or more than 15 files', () => {
    assert.deepEqual(riskOf(files(['src/pay/charge.ts']), { reviewed: ['src/pay'] }), { tier: 'risky', why: 'a path rule names reviewers for src/pay/charge.ts' });
    for (const path of ['src/billing/invoice.ts', 'db/migrations/0001.sql', 'src/settings.ts', 'src/auth/login.ts']) {
      assert.equal(riskOf(files([path])).tier, 'risky', path);
    }
    assert.deepEqual(riskOf({ files: Array.from({ length: 16 }, (_, n) => ({ path: `f${n}.js`, added: 1 })) }), { tier: 'risky', why: '16 files changed' });
    // (a risky file outranks a screen)
    assert.equal(riskOf(files(['src/settings.tsx'])).tier, 'risky');
  });

  test('before and after the build, the higher counts', () => {
    assert.equal(higherTier('ui', 'small'), 'ui');
    assert.equal(higherTier('small', 'risky'), 'risky');
    assert.equal(higherTier(undefined, 'normal'), 'normal');
  });

  test('effort follows the size: the quick evidence check fast and low, a risky check high, building as the agent says', () => {
    assert.deepEqual(effortFor('review', 'small'), { fast: true, effort: 'low' });
    assert.deepEqual(effortFor('review', 'risky'), { effort: 'high' });
    assert.equal(effortFor('review', 'normal'), undefined);
    assert.equal(effortFor('review', 'ui'), undefined);
    assert.equal(effortFor('build', 'small'), undefined);
  });
});
