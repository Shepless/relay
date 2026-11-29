import * as assert from 'node:assert/strict';
import type { Baseline, CoreView } from './contracts/core';
import { filesSaid, notReadyNote, outsideSaid, putRightSaid, readySaid, tookSaid, waitsToBuild } from './core';

suite('The new core, as it is said to the owner (one sentence for each fact)', () => {
  const NOW = Date.UTC(2026, 10, 29, 22, 0);
  const HOUR = 60 * 60_000;
  const baseline = (more: Partial<Baseline>): Baseline => ({ state: 'passed', running: false, recipe: null, at: NOW - 2 * HOUR, tookMs: 23_000, commit: 'b194f10', tail: null, missing: [], hooks: [], ...more });
  const core = (given: Baseline | null, need: CoreView['need'] = null): CoreView => ({ on: true, main: 'main', baseline: given, need, outside: [] });
  const need = (working: boolean, missing: string[] = []): NonNullable<CoreView['need']> => ({ kind: 'set-up', text: 'Nothing is built in this project until it can be installed and tested in a fresh copy of it.', missing, output: null, working });
  const MISSING = 'Its tests do not pass in a fresh copy: `npm test` ended with exit code 1 on the project as it is, before any slice.';

  test('ready to build: when it was checked and how long installing and testing took; a project with no tests says so', () => {
    assert.deepEqual(readySaid(core(baseline({})), NOW), { state: 'ready', text: 'Ready to build · checked 2h ago · installs and its tests pass in 23 s', head: 'Ready to build', rest: 'Checked 2h ago · installs and its tests pass in 23 s', working: false });
    assert.equal(readySaid(core(baseline({ state: 'no_tests', tookMs: 14_000, at: NOW - 5 * 60_000 })), NOW)?.text, 'Ready to build · checked 5m ago · installs in 14 s; it has no tests');
    assert.equal(readySaid(core(baseline({ running: true })), NOW)?.working, true, 'being checked again: it is still ready, and says it is being checked');
  });

  test('being checked for the first time, and not ready with what is missing in plain words', () => {
    assert.deepEqual(readySaid(core(null, need(true)), NOW), { state: 'checking', text: 'Checking it can be built…', head: 'Checking it can be built…', rest: '', working: true });
    assert.equal(readySaid(core(baseline({ state: 'none', at: null, tookMs: null }), need(true)), NOW)?.state, 'checking');
    assert.deepEqual(readySaid(core(baseline({ state: 'failed', missing: [MISSING] }), need(false, [MISSING])), NOW), { state: 'not_ready', text: `Not ready: ${MISSING}`, head: 'Not ready', rest: MISSING, working: false });
    assert.equal(readySaid(core(baseline({ state: 'failed', missing: [MISSING] }), need(true, [MISSING])), NOW)?.working, true);
  });

  test('with the new core off nothing is said', () => {
    assert.equal(readySaid(undefined, NOW), undefined);
    assert.equal(notReadyNote(undefined), undefined);
    assert.equal(waitsToBuild(undefined), undefined);
  });

  test('the note is left only when a check has failed, and a waiting slice says which of the two it waits for', () => {
    const failed = core(baseline({ state: 'failed', missing: [MISSING] }), need(false, [MISSING]));
    assert.equal(notReadyNote(failed), `Relay cannot build in this project yet. ${MISSING} Nothing is built until that is put right; slices you start wait, and start by themselves once it is.`);
    assert.equal(waitsToBuild(failed), 'waiting until the project can be built: see Relay’s note');
    const checking = core(null, need(true));
    assert.equal(notReadyNote(checking), undefined, 'still being checked: there is nothing to say yet');
    assert.equal(waitsToBuild(checking), 'waiting until Relay has checked the project can be built');
    assert.equal(notReadyNote(core(baseline({}))), undefined);
    assert.equal(waitsToBuild(core(baseline({}))), undefined);
  });

  test('what was changed outside Relay: how many files, the commit, the first five, a file beside the one before it by its name alone', () => {
    assert.equal(outsideSaid({ files: ['backend/app/x.py', 'backend/app/y.py'], commit: 'b194f10' }), '2 files were changed outside Relay and committed as b194f10: backend/app/x.py, y.py.');
    assert.equal(outsideSaid({ files: ['README.md'], commit: 'c0ffee1' }), '1 file was changed outside Relay and committed as c0ffee1: README.md.');
    assert.equal(filesSaid(['a/1', 'a/2', 'b/3', '4', 'a/5', 'a/6', 'a/7', 'a/8']), 'a/1, 2, b/3, 4, a/5 and 3 more');
    // (a file in a folder above the one before it is not said as if it were beside it)
    assert.equal(filesSaid(['backend/app/y.py', 'backend/x.py']), 'backend/app/y.py, backend/x.py');
  });

  test('the folder put right: what Relay did, and where what was there is kept', () => {
    assert.equal(
      putRightSaid({ text: 'Gave up a merge that was left half way in the folder. Returned the folder from the branch x to main; x is kept', detail: 'The files as they were found are kept as refs/relay/kept/1-abc1234' }),
      'Relay put the project folder right before merging. Gave up a merge that was left half way in the folder. Returned the folder from the branch x to main; x is kept. The files as they were found are kept as refs/relay/kept/1-abc1234.',
    );
  });

  test('how long something took', () => {
    assert.deepEqual([tookSaid(400), tookSaid(9_000), tookSaid(89_000), tookSaid(140_000), tookSaid(65 * 60_000)], ['1 s', '9 s', '89 s', '2 min', '1 h 05 min']);
  });
});
