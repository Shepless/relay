import * as assert from 'node:assert/strict';
import { effortFor, higherTier, ownAgentChoice, riskOf } from './risk';
import { reviewersFor } from './verdict';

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

  test('ui: any UI file changed, or a file in the project\'s own UI areas (including UIDesigner-only required rules)', () => {
    assert.deepEqual(riskOf(files(['notes/app.js'], ['notes/index.html'])), { tier: 'ui', why: 'notes/index.html is seen on screen' });
    assert.equal(riskOf(files(['webview/app/shell/Home.tsx'])).tier, 'ui');
    assert.equal(riskOf(files(['webview/app/shell/Home.test.tsx'])).tier, 'ui');
    assert.equal(riskOf(files(['app/look.js']), { uiPaths: ['app'] }).tier, 'ui');
    assert.equal(riskOf({ files: [{ path: 'webview/**' }], planned: true }).tier, 'ui');
    // Paths whose only required reviewer is UIDesigner stay in `ui` (2 seats), never escalating to `risky`
    const uiOnly = riskOf(files(['src/theme.ts'], ['webview/app/Button.test.tsx']), { required: [{ path: 'src/theme.ts', agents: ['UIDesigner'] }, { path: 'webview/app', agents: ['UIDesigner'] }] });
    assert.equal(uiOnly.tier, 'ui');
    assert.deepEqual(
      reviewersFor(uiOnly.tier, [{ agent: 'Reviewer', shard: '', reason: 'named' }], [], (agent) => agent === 'Reviewer' || agent === 'UIDesigner').map((seat) => seat.agent),
      ['Reviewer', 'UIDesigner'],
    );
  });

  test('risky: non-UI specialist path rules, money/data/settings/security files, or more than 15 files', () => {
    assert.deepEqual(riskOf(files(['src/pay/charge.ts']), { reviewed: ['src/pay'] }), { tier: 'risky', why: 'a path rule names reviewers for src/pay/charge.ts' });
    assert.equal(riskOf(files(['src/auth/login.ts']), { required: [{ path: 'src/auth', agents: ['Security'] }] }).tier, 'risky');
    assert.equal(riskOf(files(['webview/auth/Login.tsx']), { required: [{ path: 'webview/auth', agents: ['UIDesigner', 'Security'] }] }).tier, 'risky');
    for (const path of ['src/billing/invoice.ts', 'db/migrations/0001.sql', 'src/schema/users.ts', 'src/settings.ts', 'src/auth/login.ts']) {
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

  test('effort follows the size: quick evidence check fast/low, risky high unless configured medium/low, Round 2 lean', () => {
    assert.deepEqual(effortFor('review', 'small'), { fast: true, effort: 'low' });
    assert.deepEqual(effortFor('review', 'risky'), { effort: 'high' });
    assert.deepEqual(effortFor('review', 'risky', { effort: 'high' }), { effort: 'high' });
    assert.equal(effortFor('review', 'normal'), undefined);
    assert.equal(effortFor('review', 'ui'), undefined);
    assert.equal(effortFor('build', 'small'), undefined);
    // Explicit medium or low effort is never overwritten to high
    assert.equal(effortFor('review', 'risky', { effort: 'medium' }), undefined);
    assert.equal(effortFor('review', 'risky', { effort: 'low' }), undefined);
    // Round 2+ finding verification defaults to low/medium effort on a fast model
    assert.deepEqual(effortFor('review', 'normal', { round: 2 }), { fast: true, effort: 'low' });
    assert.deepEqual(effortFor('review', 'ui', { round: 2 }), { fast: true, effort: 'low' });
    assert.deepEqual(effortFor('review', 'small', { round: 2 }), { fast: true, effort: 'low' });
    assert.deepEqual(effortFor('review', 'risky', { round: 2 }), { fast: true, effort: 'medium' });
    assert.deepEqual(effortFor('review', 'risky', { round: 2, effort: 'low' }), { fast: true, effort: 'low' });
    assert.equal(effortFor('build', 'risky', { round: 2 }), undefined);
  });

  test('ownAgentChoice treats edited effort or model (and custom agents) as user-chosen', () => {
    const shipped = { model: 'gemini-4-carbon', effort: 'high' };
    assert.equal(ownAgentChoice(shipped, { model: 'gemini-4-carbon', effort: 'high' }), false);
    assert.equal(ownAgentChoice(shipped, { model: 'gemini-4-carbon', effort: 'medium' }), true);
    assert.equal(ownAgentChoice(shipped, { model: 'gemini-4-carbon', effort: 'low' }), true);
    assert.equal(ownAgentChoice(shipped, { model: 'opus', effort: 'high' }), true);
    assert.equal(ownAgentChoice(undefined, { model: 'sonnet', effort: 'medium' }), true);
  });
});
